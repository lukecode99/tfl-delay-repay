// Journey store core (TfL-8) — schema, insert and legacy-import migration as
// pure functions over a minimal db handle, so the SQL is testable under plain
// node (node:sqlite adapter in test-db.ts) while db.ts binds it to expo-sqlite.
import type { ParsedJourney, ParsedRefund } from './parse';

/** The subset of expo-sqlite's SQLiteDatabase this module needs. */
export interface DbLike {
  execSync(sql: string): void;
  runSync(sql: string, ...params: any[]): { changes: number };
  getAllSync<T>(sql: string, ...params: any[]): T[];
  getFirstSync<T>(sql: string, ...params: any[]): T | null;
  withTransactionSync(fn: () => void): void;
}

export interface ImportSummary {
  inserted: number;
  duplicates: number;
  incomplete: number; // incomplete journeys among the inserted rows
  upgraded: number; // broken pre-hotfix rows fixed in place by this import
}

export function ensureJourneySchema(d: DbLike): void {
  d.execSync(`
    CREATE TABLE IF NOT EXISTS journeys (
      id INTEGER PRIMARY KEY,
      card TEXT NOT NULL,
      date TEXT NOT NULL,
      tap_in_time TEXT,
      tap_out_time TEXT,
      origin TEXT NOT NULL,
      destination TEXT,
      charge REAL,
      incomplete INTEGER NOT NULL DEFAULT 0,
      raw_action TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      card_display_id TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_journeys_dedupe
      ON journeys (card, date, IFNULL(tap_in_time, ''), origin);
    CREATE INDEX IF NOT EXISTS idx_journeys_date ON journeys (date);
  `);
}

/**
 * TfL-CARDID migration: add the nullable `card_display_id` column to journey
 * tables created before the column existed. Idempotent — guarded by a
 * PRAGMA table_info check so it is a no-op once the column is present, and so
 * it runs at every db open without erroring on the second pass. Legacy rows
 * keep a NULL id and fall back to card last-4 + a manual card tap at claim
 * time; a later re-import of the same statement backfills the id in place
 * (see insertJourneysCore).
 */
export function migrateCardDisplayIdColumn(d: DbLike): { added: boolean } {
  const cols = d.getAllSync<{ name: string }>('PRAGMA table_info(journeys)');
  if (cols.some(c => c.name === 'card_display_id')) return { added: false };
  d.execSync('ALTER TABLE journeys ADD COLUMN card_display_id TEXT');
  return { added: true };
}

/**
 * One-shot cleanup for statements imported before the parse hotfix (0d8f45e),
 * which stored contactless web-export journeys with null tap times and the
 * export's negative charge sign. Idempotent — runs at every db open.
 *
 * 1. Flip negative stored charges positive (the hotfix made this parse-time only).
 * 2. If a broken row (null tap-in) already has a timed sibling from a re-import,
 *    keep the timed row, remap any claim onto it, and drop the broken row.
 *    Claims reference journeys by row id, so the remap preserves the linkage;
 *    if BOTH rows were somehow claimed, the timed row's claim wins.
 */
export function migrateLegacyImportRows(d: DbLike): { chargesFixed: number; duplicatesRemoved: number } {
  const result = { chargesFixed: 0, duplicatesRemoved: 0 };
  d.withTransactionSync(() => {
    result.chargesFixed = d.runSync('UPDATE journeys SET charge = ABS(charge) WHERE charge < 0').changes;

    // Claims may not exist yet (claims/db.ts creates the table lazily) — create
    // the TfL-6 base shape so the remap below always has a table to work on.
    d.execSync(`CREATE TABLE IF NOT EXISTS claims (
      journey_id INTEGER PRIMARY KEY,
      claimed_at TEXT NOT NULL
    );`);

    const broken = d.getAllSync<{ id: number; card: string; date: string; origin: string; destination: string | null }>(
      'SELECT id, card, date, origin, destination FROM journeys WHERE tap_in_time IS NULL',
    );
    for (const b of broken) {
      const sibling = d.getFirstSync<{ id: number }>(
        `SELECT id FROM journeys
         WHERE card = ? AND date = ? AND origin = ? AND IFNULL(destination, '') = IFNULL(?, '')
           AND tap_in_time IS NOT NULL
         ORDER BY id LIMIT 1`,
        b.card, b.date, b.origin, b.destination,
      );
      if (!sibling) continue;
      d.runSync('UPDATE OR IGNORE claims SET journey_id = ? WHERE journey_id = ?', sibling.id, b.id);
      d.runSync('DELETE FROM claims WHERE journey_id = ?', b.id);
      d.runSync('DELETE FROM journeys WHERE id = ?', b.id);
      result.duplicatesRemoved++;
    }
  });
  return result;
}

// App-level key/value scraps (TfL-10: last auto-fetch stamp). Kept in the
// journeys db so there's one store to open, not a second persistence layer.
export function ensureMetaSchema(d: DbLike): void {
  d.execSync('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
}

export function getMetaCore(d: DbLike, key: string): string | null {
  return d.getFirstSync<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)?.value ?? null;
}

export function setMetaCore(d: DbLike, key: string, value: string): void {
  d.runSync(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key, value,
  );
}

// --- Refund persistence (TfL-RECEIVED-FIX) ---

export interface RefundInsertSummary {
  inserted: number;
  duplicates: number;
}

export function ensureRefundSchema(d: DbLike): void {
  d.execSync(`
    CREATE TABLE IF NOT EXISTS refunds (
      id INTEGER PRIMARY KEY,
      date TEXT NOT NULL,
      amount REAL NOT NULL,
      raw_action TEXT NOT NULL,
      card TEXT NOT NULL,
      period TEXT NOT NULL DEFAULT '',
      imported_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_refunds_dedupe
      ON refunds (date, card, raw_action, CAST(ROUND(amount * 100) AS INTEGER));
  `);
}

export function insertRefundsCore(
  d: DbLike,
  refunds: ParsedRefund[],
  card: string,
  period: string,
  now: string,
): RefundInsertSummary {
  const summary: RefundInsertSummary = { inserted: 0, duplicates: 0 };
  if (!refunds.length) return summary;
  d.withTransactionSync(() => {
    for (const r of refunds) {
      const res = d.runSync(
        `INSERT OR IGNORE INTO refunds (date, amount, raw_action, card, period, imported_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        r.date, r.credit, r.rawAction, card, period, now,
      );
      if (res.changes > 0) summary.inserted++;
      else summary.duplicates++;
    }
  });
  return summary;
}

export function totalRefundsCore(d: DbLike): number {
  return d.getFirstSync<{ total: number }>('SELECT COALESCE(SUM(amount), 0) AS total FROM refunds')?.total ?? 0;
}

/** A stored refund row, pared to the fields the journey matcher needs
 *  (TfL-RECEIVED-FIX follow-up: surface refunds in the Received filter). */
export interface StoredRefund {
  date: string;
  amount: number;
  card: string;
}

export function listRefundsCore(d: DbLike): StoredRefund[] {
  return d.getAllSync<StoredRefund>('SELECT date, amount, card FROM refunds ORDER BY date') ?? [];
}

/** A refund row with display fields for the Refunds screen — every credit TfL
 *  paid back, newest first, independent of whether it matched a journey. */
export interface StoredRefundRow {
  id: number;
  date: string;
  amount: number;
  rawAction: string;
  card: string;
}

export function listRefundRowsCore(d: DbLike): StoredRefundRow[] {
  return d.getAllSync<{ id: number; date: string; amount: number; raw_action: string; card: string }>(
    'SELECT id, date, amount, raw_action, card FROM refunds ORDER BY date DESC, id DESC',
  ).map(r => ({ id: r.id, date: r.date, amount: r.amount, rawAction: r.raw_action, card: r.card })) ?? [];
}

// --- Refund-application persistence (TfL-36) ---
// Delay Repay applications scraped from the refund-history page. Distinct from
// the `refunds` table (which holds amount-bearing credit rows from billing
// CSVs): these carry date + route + application status but NO amount, so they
// match journeys by route rather than by fare.

export interface RefundApplicationRow {
  date: string; // YYYY-MM-DD — the delayed journey's date
  origin: string;
  destination: string;
  status: string; // submitted | approved | paid | rejected | unknown
  rawStatus: string;
  card?: string | null;
}

export interface StoredRefundApplication {
  id: number;
  date: string;
  origin: string;
  destination: string;
  status: string;
  card: string | null;
  /** ISO time the app FIRST saw this application on TfL's refund-history page.
   * The page shows no submission date, so this is our best upper bound on
   * when it was filed (it was filed on or before this). Never overwritten by
   * later refreshes, unlike imported_at. Null only if the column is missing. */
  firstSeenAt: string | null;
}

export function ensureRefundApplicationSchema(d: DbLike): void {
  d.execSync(`
    CREATE TABLE IF NOT EXISTS refund_applications (
      id INTEGER PRIMARY KEY,
      date TEXT NOT NULL,
      origin TEXT NOT NULL,
      destination TEXT NOT NULL,
      status TEXT NOT NULL,
      raw_status TEXT NOT NULL,
      card TEXT,
      imported_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_refund_apps_dedupe
      ON refund_applications (date, IFNULL(card, ''), origin, destination);
  `);
  migrateRefundAppFirstSeenColumn(d);
}

/**
 * Stale-refund flags: add `first_seen_at` to refund_applications created
 * before it existed. Idempotent (PRAGMA-guarded). Legacy rows are backfilled
 * from imported_at — that is the LAST refresh, so it understates how long the
 * claim has been waiting; the staleness rule also counts from the journey
 * date, so legacy rows are still flagged once they are clearly overdue.
 */
export function migrateRefundAppFirstSeenColumn(d: DbLike): { added: boolean } {
  const cols = d.getAllSync<{ name: string }>('PRAGMA table_info(refund_applications)');
  if (cols.some(c => c.name === 'first_seen_at')) return { added: false };
  d.execSync('ALTER TABLE refund_applications ADD COLUMN first_seen_at TEXT');
  d.execSync('UPDATE refund_applications SET first_seen_at = imported_at WHERE first_seen_at IS NULL');
  return { added: true };
}

export function insertRefundApplicationsCore(
  d: DbLike,
  apps: RefundApplicationRow[],
  now: string,
): RefundInsertSummary {
  const summary: RefundInsertSummary = { inserted: 0, duplicates: 0 };
  if (!apps.length) return summary;
  d.withTransactionSync(() => {
    for (const a of apps) {
      // Re-applied status is the live truth — refresh an existing row's status
      // in place (submitted → approved → paid) while the dedupe key holds.
      const res = d.runSync(
        // first_seen_at is set on insert only: the conflict branch leaves it alone.
        `INSERT INTO refund_applications (date, origin, destination, status, raw_status, card, imported_at, first_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(date, IFNULL(card, ''), origin, destination)
         DO UPDATE SET status = excluded.status, raw_status = excluded.raw_status, imported_at = excluded.imported_at`,
        a.date, a.origin, a.destination, a.status, a.rawStatus, a.card ?? null, now, now,
      );
      if (res.changes > 0) summary.inserted++;
      else summary.duplicates++;
    }
  });
  return summary;
}

export function listRefundApplicationsCore(d: DbLike): StoredRefundApplication[] {
  return d.getAllSync<StoredRefundApplication>(
    'SELECT id, date, origin, destination, status, card, first_seen_at AS firstSeenAt FROM refund_applications ORDER BY date',
  ) ?? [];
}

export function insertJourneysCore(d: DbLike, journeys: ParsedJourney[], now: string): ImportSummary {
  const summary: ImportSummary = { inserted: 0, duplicates: 0, incomplete: 0, upgraded: 0 };
  d.withTransactionSync(() => {
    for (const j of journeys) {
      if (j.tapInTime) {
        // Upgrade path (TfL-8): a row imported by the pre-hotfix parser carries
        // null tap times; the re-imported statement has the same journey with
        // times. UPDATE in place so the row id — and any claim referencing it —
        // survives. The dedupe index allows at most one such row per
        // card+date+origin. OR IGNORE: if the timed row also already exists,
        // the update would collide with it and is skipped; the insert below
        // then counts the incoming row as a duplicate, and the stale broken
        // row is swept by migrateLegacyImportRows at next open.
        // COALESCE on card_display_id: a non-null incoming id backfills a
        // legacy row, but a null incoming id never erases an id we already hold.
        const up = d.runSync(
          `UPDATE OR IGNORE journeys
           SET tap_in_time = ?, tap_out_time = ?, destination = ?, charge = ?, incomplete = ?, raw_action = ?, imported_at = ?,
               card_display_id = COALESCE(?, card_display_id)
           WHERE card = ? AND date = ? AND origin = ? AND IFNULL(destination, '') = IFNULL(?, '')
             AND tap_in_time IS NULL`,
          j.tapInTime, j.tapOutTime, j.destination, j.charge, j.incomplete ? 1 : 0, j.rawAction, now,
          j.cardDisplayId ?? null,
          j.card, j.date, j.origin, j.destination,
        );
        if (up.changes > 0) { summary.upgraded++; continue; }
      }
      const res = d.runSync(
        `INSERT OR IGNORE INTO journeys
           (card, date, tap_in_time, tap_out_time, origin, destination, charge, incomplete, raw_action, imported_at, card_display_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        j.card, j.date, j.tapInTime, j.tapOutTime, j.origin, j.destination,
        j.charge, j.incomplete ? 1 : 0, j.rawAction, now, j.cardDisplayId ?? null,
      );
      if (res.changes > 0) {
        summary.inserted++;
        if (j.incomplete) summary.incomplete++;
      } else {
        summary.duplicates++;
        // Backfill: an existing dedupe-matched row with no id gets this
        // import's id (legacy row re-seen via a fetch that now carries one).
        if (j.cardDisplayId) {
          d.runSync(
            `UPDATE journeys SET card_display_id = ?
             WHERE card = ? AND date = ? AND IFNULL(tap_in_time, '') = IFNULL(?, '') AND origin = ?
               AND card_display_id IS NULL`,
            j.cardDisplayId, j.card, j.date, j.tapInTime, j.origin,
          );
        }
      }
    }
  });
  return summary;
}
