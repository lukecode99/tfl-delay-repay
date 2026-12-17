// TfL Delay Repay push service (Cloudflare Worker).
//
//   PUT    /v1/devices/:installId   { token, profiles }  register / update a phone
//   DELETE /v1/devices/:installId                        forget a phone
//   GET    /health                                       last run summary
//   cron   every 5 min                                   TfL check → Expo push
//
// Bindings (wrangler.toml): ALERTS (KV). Secrets (optional): APP_KEY — if set,
// requests must send it as `x-app-key`; TFL_APP_KEY; EXPO_ACCESS_TOKEN — only
// if "enhanced push security" is turned on for the Expo project.
import { isInstallId, parseLineStatusResponse, register, runOnce, type Kv, type PushMessage, type PushTicket } from './core';

interface Env {
  ALERTS: KVNamespace;
  APP_KEY?: string;
  TFL_APP_KEY?: string;
  EXPO_ACCESS_TOKEN?: string;
}

const TFL_URL = 'https://api.tfl.gov.uk/Line/Mode/tube,dlr,overground,elizabeth-line/Status';
const EXPO_URL = 'https://exp.host/--/api/v2/push/send';
const MAX_BODY = 16 * 1024;

function kvOf(ns: KVNamespace): Kv {
  return {
    get: k => ns.get(k),
    put: (k, v) => ns.put(k, v),
    delete: k => ns.delete(k),
    async list(prefix) {
      const out: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await ns.list({ prefix, cursor });
        out.push(...page.keys.map(k => k.name));
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return out;
    },
  };
}

async function fetchStatuses(env: Env) {
  const url = env.TFL_APP_KEY ? `${TFL_URL}?app_key=${encodeURIComponent(env.TFL_APP_KEY)}` : TFL_URL;
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'tfl-delay-repay-push/1.0' } });
  if (!r.ok) throw new Error(`TfL HTTP ${r.status}`);
  return parseLineStatusResponse(await r.json());
}

async function sendPush(env: Env, messages: PushMessage[]): Promise<PushTicket[]> {
  const tickets: PushTicket[] = [];
  for (let i = 0; i < messages.length; i += 100) { // Expo takes up to 100 per request
    const r = await fetch(EXPO_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(env.EXPO_ACCESS_TOKEN ? { authorization: `Bearer ${env.EXPO_ACCESS_TOKEN}` } : {}),
      },
      body: JSON.stringify(messages.slice(i, i + 100)),
    });
    const json = (await r.json().catch(() => ({}))) as { data?: PushTicket[] };
    const batch = messages.slice(i, i + 100);
    batch.forEach((_, j) => tickets.push(json.data?.[j] ?? { status: 'error' }));
  }
  return tickets;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/health') {
      return new Response((await env.ALERTS.get('meta:lastRun')) ?? '{}', {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (env.APP_KEY && req.headers.get('x-app-key') !== env.APP_KEY) {
      return new Response('forbidden', { status: 403 });
    }
    const m = url.pathname.match(/^\/v1\/devices\/([^/]+)$/);
    if (!m || !isInstallId(m[1])) return new Response('not found', { status: 404 });
    const kv = kvOf(env.ALERTS);

    if (req.method === 'DELETE') {
      await kv.delete(`dev:${m[1]}`);
      return new Response(null, { status: 204 });
    }
    if (req.method === 'PUT') {
      const text = await req.text();
      if (text.length > MAX_BODY) return new Response('too large', { status: 413 });
      let body: unknown;
      try { body = JSON.parse(text); } catch { return new Response('bad json', { status: 400 }); }
      const status = await register(kv, m[1], body, new Date());
      return new Response(null, { status });
    }
    return new Response('method not allowed', { status: 405 });
  },

  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const now = new Date();
    let summary: Record<string, unknown>;
    try {
      const r = await runOnce({
        kv: kvOf(env.ALERTS),
        now,
        fetchStatuses: () => fetchStatuses(env),
        sendPush: msgs => sendPush(env, msgs),
      });
      summary = { at: now.toISOString(), ok: true, ...r };
    } catch (e) {
      summary = { at: now.toISOString(), ok: false, error: String(e).slice(0, 300) };
    }
    await env.ALERTS.put('meta:lastRun', JSON.stringify(summary));
  },
};
