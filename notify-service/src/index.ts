// Shared notification service (Cloudflare Worker + D1). Serves several apps;
// each has an id, a register key (ships in the app, stops casual misuse) and
// a send key (server-side secret).
//
//   PUT    /v1/<app>/devices/<installId>  {token, topics?, ...app rules}   x-app-key: <registerKey>
//   DELETE /v1/<app>/devices/<installId>                                    x-app-key: <registerKey>
//   POST   /v1/<app>/send                 {topic | to[], title, body, data?}  authorization: Bearer <sendKey>
//   GET    /health                        last cron run per app
//   cron   */5 * * * *                    each app's watcher (TfL: delay alerts)
//
// Secrets: APPS = {"tfl":{"registerKey":"…","sendKey":"…","expoAccessToken":"…"?}, …}
//          TFL_APP_KEY (optional)
import { APPS } from './apps';
import { isInstallId, register, runWatchers, sendFromApi } from './core';
import { d1Store } from './d1-store';
import { expoSend } from './expo';

interface Env {
  DB: D1Database;
  APPS?: string;
  TFL_APP_KEY?: string;
}

interface AppKeys {
  registerKey?: string;
  sendKey?: string;
  expoAccessToken?: string;
}

const MAX_BODY = 16 * 1024;

function keysFor(env: Env, app: string): AppKeys | null {
  try {
    const all = JSON.parse(env.APPS ?? '{}') as Record<string, AppKeys>;
    return all[app] ?? null;
  } catch {
    return null;
  }
}

/** Constant-time-ish comparison for keys. */
function same(a: string | null | undefined, b: string | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

async function readJson(req: Request): Promise<unknown | Response> {
  const text = await req.text();
  if (text.length > MAX_BODY) return new Response('too large', { status: 413 });
  try { return JSON.parse(text); } catch { return new Response('bad json', { status: 400 }); }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const store = d1Store(env.DB);

    if (req.method === 'GET' && url.pathname === '/health') return json(await store.runs());

    const m = url.pathname.match(/^\/v1\/([a-z0-9-]{1,40})\/(devices\/([^/]+)|send)$/);
    const app = m ? APPS[m[1]] : undefined;
    const keys = m ? keysFor(env, m[1]) : null;
    if (!m || !app || !keys) return new Response('not found', { status: 404 });

    if (m[2] === 'send') {
      if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
      const auth = req.headers.get('authorization')?.replace(/^Bearer /, '');
      if (!keys.sendKey || !same(auth, keys.sendKey)) return new Response('forbidden', { status: 403 });
      const body = await readJson(req);
      if (body instanceof Response) return body;
      const r = await sendFromApi(store, app.id, msgs => expoSend(msgs, keys.expoAccessToken), body);
      return r.error ? json({ error: r.error }, r.status) : json(r.result, r.status);
    }

    if (keys.registerKey && !same(req.headers.get('x-app-key'), keys.registerKey)) {
      return new Response('forbidden', { status: 403 });
    }
    const installId = m[3];
    if (!isInstallId(installId)) return new Response('not found', { status: 404 });
    if (req.method === 'DELETE') {
      await store.deleteDevice(app.id, installId);
      return new Response(null, { status: 204 });
    }
    if (req.method === 'PUT') {
      const body = await readJson(req);
      if (body instanceof Response) return body;
      const r = await register(store, app, installId, body, new Date());
      return r.error ? json({ error: r.error }, r.status) : new Response(null, { status: r.status });
    }
    return new Response('method not allowed', { status: 405 });
  },

  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    await runWatchers({
      store: d1Store(env.DB),
      apps: APPS,
      now: new Date(),
      sendPushFor: app => msgs => expoSend(msgs, keysFor(env, app)?.expoAccessToken),
      async fetchJson(url) {
        const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'notify-service/1.0' } });
        if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}`);
        return r.json();
      },
      env: { TFL_APP_KEY: env.TFL_APP_KEY },
    });
  },
};
