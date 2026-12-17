// Store on Cloudflare D1. Writes happen only on registration and when a
// phone's dedupe state changes, so the free plan's 100,000 rows written a
// day covers thousands of phones.
import type { DeviceRow, Store } from './types';

interface Row {
  install_id: string;
  token: string;
  rules: string;
  topics: string;
  state: string | null;
}

const parse = (s: string | null, fallback: unknown) => {
  if (s == null) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
};

const toDevice = (r: Row): DeviceRow => ({
  installId: r.install_id,
  token: r.token,
  rules: parse(r.rules, null),
  topics: parse(r.topics, []) as string[],
  state: parse(r.state, null),
});

const COLS = 'install_id, token, rules, topics, state';

export function d1Store(db: D1Database): Store {
  return {
    async upsertDevice(app, id, token, rules, topics, now) {
      await db.prepare(
        `INSERT INTO devices (app_id, install_id, token, rules, topics, state, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6)
         ON CONFLICT (app_id, install_id) DO UPDATE SET
           token = excluded.token, rules = excluded.rules, topics = excluded.topics, updated_at = excluded.updated_at`,
      ).bind(app, id, token, JSON.stringify(rules ?? null), JSON.stringify(topics), now.toISOString()).run();
    },
    async deleteDevice(app, id) {
      await db.prepare('DELETE FROM devices WHERE app_id = ?1 AND install_id = ?2').bind(app, id).run();
    },
    async listDevices(app) {
      const r = await db.prepare(`SELECT ${COLS} FROM devices WHERE app_id = ?1`).bind(app).all<Row>();
      return r.results.map(toDevice);
    },
    async devicesForTopic(app, topic) {
      const r = await db.prepare(
        `SELECT ${COLS} FROM devices WHERE app_id = ?1
           AND EXISTS (SELECT 1 FROM json_each(devices.topics) WHERE json_each.value = ?2)`,
      ).bind(app, topic).all<Row>();
      return r.results.map(toDevice);
    },
    async devicesById(app, ids) {
      if (!ids.length) return [];
      const r = await db.prepare(
        `SELECT ${COLS} FROM devices WHERE app_id = ?1 AND install_id IN (SELECT value FROM json_each(?2))`,
      ).bind(app, JSON.stringify(ids)).all<Row>();
      return r.results.map(toDevice);
    },
    async setState(app, id, state) {
      await db.prepare('UPDATE devices SET state = ?3 WHERE app_id = ?1 AND install_id = ?2')
        .bind(app, id, JSON.stringify(state)).run();
    },
    async logRun(name, at, summary) {
      await db.prepare(
        `INSERT INTO runs (name, at, summary) VALUES (?1, ?2, ?3)
         ON CONFLICT (name) DO UPDATE SET at = excluded.at, summary = excluded.summary`,
      ).bind(name, at.toISOString(), JSON.stringify(summary)).run();
    },
    async runs() {
      const r = await db.prepare('SELECT name, at, summary FROM runs').all<{ name: string; at: string; summary: string }>();
      return r.results.map(x => ({ name: x.name, at: x.at, summary: parse(x.summary, null) }));
    },
  };
}
