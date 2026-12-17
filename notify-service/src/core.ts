// Request and cron logic, with storage and network injected so it is
// testable without Cloudflare. index.ts wires it to the Worker runtime.
import type { AppModule, PushMessage, SendPush, Store } from './types';

const INSTALL_ID = /^[A-Za-z0-9_-]{16,64}$/;
const EXPO_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_\-]{10,200}\]$/;
const TOPIC = /^[a-z0-9][a-z0-9:._-]{0,63}$/;
export const MAX_TOPICS = 50;

export function isInstallId(id: string): boolean {
  return INSTALL_ID.test(id);
}

/** Store a phone's token, topics and app rules. Keeps its dedupe state. */
export async function register(
  store: Store, app: AppModule, installId: string, body: unknown, now: Date,
): Promise<{ status: number; error?: string }> {
  if (!isInstallId(installId)) return { status: 400, error: 'bad install id' };
  if (!body || typeof body !== 'object') return { status: 400, error: 'body must be an object' };
  const b = body as Record<string, unknown>;
  if (typeof b.token !== 'string' || !EXPO_TOKEN.test(b.token)) return { status: 400, error: 'bad token' };
  const topicsRaw = b.topics ?? [];
  if (!Array.isArray(topicsRaw) || topicsRaw.length > MAX_TOPICS) return { status: 400, error: 'bad topics' };
  const topics = [...new Set(topicsRaw.filter((t): t is string => typeof t === 'string' && TOPIC.test(t)))];
  const rules = app.parseRules(b);
  if (typeof rules === 'string') return { status: 400, error: rules };
  await store.upsertDevice(app.id, installId, b.token, rules, topics, now);
  return { status: 204 };
}

/** Send messages, forget phones Expo says are gone. */
export async function deliver(
  store: Store, app: string, sendPush: SendPush, pairs: { installId: string; msg: PushMessage }[],
): Promise<{ sent: number; removed: number }> {
  if (!pairs.length) return { sent: 0, removed: 0 };
  const tickets = await sendPush(pairs.map(p => p.msg));
  let sent = 0;
  const dead = new Set<string>();
  tickets.forEach((t, i) => {
    if (t.status === 'ok') sent++;
    else if (t.details?.error === 'DeviceNotRegistered') dead.add(pairs[i].installId);
  });
  for (const id of dead) await store.deleteDevice(app, id);
  return { sent, removed: dead.size };
}

/** POST /v1/<app>/send — for another backend (e.g. Gluten Safe) to notify phones. */
export async function sendFromApi(
  store: Store, app: string, sendPush: SendPush, body: unknown,
): Promise<{ status: number; result?: { sent: number; removed: number; targeted: number }; error?: string }> {
  if (!body || typeof body !== 'object') return { status: 400, error: 'body must be an object' };
  const b = body as Record<string, unknown>;
  if (typeof b.title !== 'string' || !b.title.trim() || b.title.length > 200) return { status: 400, error: 'bad title' };
  if (typeof b.body !== 'string' || b.body.length > 2000) return { status: 400, error: 'bad body' };
  const data = b.data && typeof b.data === 'object' ? (b.data as Record<string, unknown>) : undefined;

  let targets;
  if (typeof b.topic === 'string' && TOPIC.test(b.topic)) {
    targets = await store.devicesForTopic(app, b.topic);
  } else if (Array.isArray(b.to) && b.to.length && b.to.length <= 500 && b.to.every(x => typeof x === 'string' && isInstallId(x))) {
    targets = await store.devicesById(app, b.to as string[]);
  } else {
    return { status: 400, error: 'give topic or to (install ids)' };
  }
  const pairs = targets.map(d => ({
    installId: d.installId,
    msg: { to: d.token, title: b.title as string, body: b.body as string, data, sound: 'default' as const },
  }));
  const r = await deliver(store, app, sendPush, pairs);
  return { status: 200, result: { ...r, targeted: targets.length } };
}

/** The 5-minute cron: run each app's watcher, record a summary per app. */
export async function runWatchers(deps: {
  store: Store;
  apps: Record<string, AppModule>;
  now: Date;
  sendPushFor: (app: string) => SendPush;
  fetchJson: (url: string) => Promise<unknown>;
  env: Record<string, string | undefined>;
}): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const app of Object.values(deps.apps)) {
    if (!app.watch) continue;
    let summary: Record<string, unknown>;
    try {
      summary = {
        ok: true,
        ...(await app.watch({
          app: app.id,
          store: deps.store,
          now: deps.now,
          deliver: pairs => deliver(deps.store, app.id, deps.sendPushFor(app.id), pairs),
          fetchJson: deps.fetchJson,
          env: deps.env,
        })),
      };
    } catch (e) {
      summary = { ok: false, error: String(e).slice(0, 300) };
    }
    out[app.id] = summary;
    await deps.store.logRun(app.id, deps.now, summary);
  }
  return out;
}
