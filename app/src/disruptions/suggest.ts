// ALERT-SUGGEST v2: pick the user's top commutes from their own journey history
// and turn each into a ready-made alert (times + days + lines). Pure — no React
// Native imports — so it is node/jest-testable. 100% on-device.
//
// How a suggestion is built:
//   1. Journeys from the last `lookbackDays` with a tap-in and a destination are
//      grouped by direction (origin → destination, station names normalised).
//   2. Within each pair, tap-in times are split into time-of-day clusters
//      wherever two consecutive times are more than 90 min apart, so a
//      morning and an evening run on the same pair stay separate.
//   3. A cluster with ≥ `minTrips` trips becomes a candidate: usual time =
//      median tap-in, days = weekdays travelled at least twice (or every day
//      seen, for a small cluster), lines = lines serving both stations, else the
//      lines the journey planner used for most of the trips.
//   4. Candidates are scored by trips (the last 30 days count double), plus a
//      bonus for trips that hit a recorded disruption, and the top `max` that
//      no existing alert already covers are returned.
import type { StoredJourney } from '../journeys/db';
import { linesForStation, normalizeStation } from '../notifications/line-inference';
import {
  ALL_LINES,
  minsToSlot,
  profileLines,
  slotsFromUsualTime,
  type PushSlotProfile,
} from './push-slots';

/** The slice of an eligibility Assessment this module reads. */
export interface SuggestAssessment {
  disruption?: { line: string } | null;
  plausibleLines?: string[];
}

export interface AlertSuggestion {
  /** Stable id: origin|destination|usual slot. Used for dismissals. */
  key: string;
  origin: string;
  destination: string;
  lines: string[];
  /** ISO days of week, 1 = Mon … 7 = Sun, ascending. */
  days: number[];
  /** Median tap-in, HH:MM. */
  usualTime: string;
  slots: number[];
  /** Trips in the lookback window. */
  trips: number;
  /** Trips that overlapped a disruption recorded by the collector. */
  disruptedTrips: number;
  lastTravelled: string; // YYYY-MM-DD
}

export interface SuggestOptions {
  now?: Date;
  lookbackDays?: number;
  minTrips?: number;
  max?: number;
  existing?: PushSlotProfile[];
  assessments?: Map<number, SuggestAssessment>;
  dismissed?: string[];
}

const KNOWN_LINES = new Set(ALL_LINES.map(l => l.id));
const SPLIT_GAP_MINS = 90;

function toMins(hhmm: string | null): number | null {
  if (!hhmm) return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

function hhmm(mins: number): string {
  const m = Math.round(mins);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function isoDow(date: string): number {
  const d = new Date(date + 'T12:00:00Z').getUTCDay();
  return d === 0 ? 7 : d;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function daysAgo(date: string, now: Date): number {
  return (now.getTime() - new Date(date + 'T12:00:00Z').getTime()) / 86_400_000;
}

/** Lines for a pair: a line serving both ends wins; else what the planner used. */
function pickLines(
  origin: string,
  destination: string,
  trips: StoredJourney[],
  assessments?: Map<number, SuggestAssessment>,
): string[] {
  const o = linesForStation(origin);
  const d = linesForStation(destination);
  const direct = o.filter(l => d.includes(l) && KNOWN_LINES.has(l));
  if (direct.length) return direct;

  if (!assessments) return [];
  const counts = new Map<string, number>();
  let assessed = 0;
  for (const t of trips) {
    const a = assessments.get(t.id);
    if (!a?.plausibleLines?.length) continue;
    assessed++;
    for (const l of new Set(a.plausibleLines)) {
      if (KNOWN_LINES.has(l)) counts.set(l, (counts.get(l) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, c]) => c * 2 >= assessed) // on at least half the assessed trips
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([l]) => l);
}

/** True if an existing profile already watches this commute at this time. */
function covered(s: AlertSuggestion, existing: PushSlotProfile[]): boolean {
  return existing.some(p => {
    const samePair =
      normalizeStation(p.origin) === normalizeStation(s.origin) &&
      normalizeStation(p.destination) === normalizeStation(s.destination);
    const sameLines = profileLines(p).some(l => s.lines.includes(l));
    const timeOverlap = p.slots.some(x => s.slots.includes(x));
    const dayOverlap = p.days.some(x => s.days.includes(x));
    return timeOverlap && dayOverlap && (samePair || sameLines);
  });
}

export function suggestAlerts(journeys: StoredJourney[], opts: SuggestOptions = {}): AlertSuggestion[] {
  const now = opts.now ?? new Date();
  const lookback = opts.lookbackDays ?? 90;
  const minTrips = opts.minTrips ?? 3;
  const max = opts.max ?? 4;
  const dismissed = new Set(opts.dismissed ?? []);

  // 1. Group by direction.
  const pairs = new Map<string, StoredJourney[]>();
  for (const j of journeys) {
    if (!j.destination || toMins(j.tapInTime) == null) continue;
    if (j.incomplete) continue;
    const age = daysAgo(j.date, now);
    if (age < 0 || age > lookback) continue;
    const key = `${normalizeStation(j.origin)}|${normalizeStation(j.destination)}`;
    if (key.split('|')[0] === key.split('|')[1]) continue;
    if (!pairs.has(key)) pairs.set(key, []);
    pairs.get(key)!.push(j);
  }

  const scored: { s: AlertSuggestion; score: number }[] = [];
  for (const [pairKey, trips] of pairs) {
    // 2. Split by time of day.
    const sorted = [...trips].sort((a, b) => toMins(a.tapInTime)! - toMins(b.tapInTime)!);
    const clusters: StoredJourney[][] = [];
    let cur: StoredJourney[] = [];
    for (const t of sorted) {
      const prev = cur[cur.length - 1];
      if (prev && toMins(t.tapInTime)! - toMins(prev.tapInTime)! > SPLIT_GAP_MINS) {
        clusters.push(cur);
        cur = [];
      }
      cur.push(t);
    }
    if (cur.length) clusters.push(cur);

    for (const c of clusters) {
      if (c.length < minTrips) continue;
      // 3. Shape the candidate.
      const usual = median(c.map(t => toMins(t.tapInTime)!));
      const dowCounts = new Map<number, number>();
      for (const t of c) dowCounts.set(isoDow(t.date), (dowCounts.get(isoDow(t.date)) ?? 0) + 1);
      let days = [...dowCounts.entries()].filter(([, n]) => n >= 2).map(([d]) => d);
      if (!days.length) days = [...dowCounts.keys()];
      days.sort((a, b) => a - b);

      const origin = c[0].origin;
      const destination = c[0].destination!;
      const lines = pickLines(origin, destination, c, opts.assessments);
      if (!lines.length) continue; // nothing we could watch

      const usualTime = hhmm(usual);
      const key = `${pairKey}|${minsToSlot(usual)}`;
      if (dismissed.has(key)) continue;

      const disruptedTrips = c.filter(t => opts.assessments?.get(t.id)?.disruption).length;
      const lastTravelled = c.reduce((m, t) => (t.date > m ? t.date : m), c[0].date);
      const s: AlertSuggestion = {
        key,
        origin,
        destination,
        lines,
        days,
        usualTime,
        slots: slotsFromUsualTime(usualTime),
        trips: c.length,
        disruptedTrips,
        lastTravelled,
      };
      if (opts.existing && covered(s, opts.existing)) continue;

      // 4. Score.
      const recent = c.filter(t => daysAgo(t.date, now) <= 30).length;
      scored.push({ s, score: c.length + recent + disruptedTrips * 0.5 });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || b.s.lastTravelled.localeCompare(a.s.lastTravelled))
    .slice(0, max)
    .map(x => x.s);
}

/** Turn a suggestion into a saved alert profile. */
export function suggestionToProfile(s: AlertSuggestion, nowMs = Date.now()): PushSlotProfile {
  return {
    id: `suggested-${nowMs}-${s.key.replace(/[^a-z0-9]+/gi, '-')}`.slice(0, 80),
    line: s.lines[0],
    lines: [...s.lines],
    origin: s.origin,
    destination: s.destination,
    slots: [...s.slots],
    days: [...s.days],
    enabled: true,
    alertOn: 'any',
    remind: false,
    source: 'suggested',
  };
}
