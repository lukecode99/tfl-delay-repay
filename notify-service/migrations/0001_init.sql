-- Shared notification service schema (Cloudflare D1 / SQLite).
-- One row per (app, phone). `rules` is the app's own JSON (TfL: alert
-- profiles); `topics` a JSON array for generic topic sends; `state` the
-- app's dedupe state. Apply: npx wrangler d1 migrations apply notify --remote
CREATE TABLE IF NOT EXISTS devices (
  app_id     TEXT NOT NULL,
  install_id TEXT NOT NULL,
  token      TEXT NOT NULL,
  rules      TEXT NOT NULL DEFAULT 'null',
  topics     TEXT NOT NULL DEFAULT '[]',
  state      TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (app_id, install_id)
);

-- Last run per watcher, for /health.
CREATE TABLE IF NOT EXISTS runs (
  name    TEXT PRIMARY KEY,
  at      TEXT NOT NULL,
  summary TEXT NOT NULL
);
