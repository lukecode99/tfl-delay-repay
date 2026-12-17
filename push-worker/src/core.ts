// Push service core: pure functions with injected I/O, so they can be tested
// without Cloudflare. index.ts wires them to the Worker runtime.
//
// The alert decision itself is the app's own evaluate.ts, imported directly,
// so a phone check and a server push always agree on what is worth sending.
import {
  evaluateAlerts,
  linesToCheck,
  parseLineStatusResponse,
  type AlertState,
  type LiveLineStatus,
} from '../../app/src/disruptions/evaluate';
import type { PushSlotProfile } from '../../app/src/disruptions/profile';

export const MAX_PROFILES = 20;
const INSTALL_ID = /^[A-Za-z0-9_-]{16,64}$/;
const EXPO_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_\-]{10,200}\]$/;

/** What we keep per phone. No station names, journeys or card numbers. */
export interface Device {
  token: string;
  profiles: PushSlotProfile[];
  state: AlertState | null;
  updatedAt: string;
}

export interface Kv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  sound: 'default' | null;
}

/** Expo push ticket per message, in order. */
export type PushTicket = { status: 'ok' } | { status: 'error'; details?: { error?: string } };

export function isInstallId(id: string): boolean {
  return INSTALL_ID.test(id);
}

/** Validate a registration body and strip it to what alerting needs. */
export function parseRegistration(body: unknown): { token: string; profiles: PushSlotProfile[] } | string {
  if (!body || typeof body !== 'object') return 'body must be an object';
  const b = body as { token?: unknown; profiles?: unknown };
  if (typeof b.token !== 'string' || !EXPO_TOKEN.test(b.token)) return 'bad token';
  if (!Array.isArray(b.profiles)) return 'profiles must be an array';
  if (b.profiles.length > MAX_PROFILES) return `at most ${MAX_PROFILES} profiles`;
  const ints = (v: unknown, lo: number, hi: number) =>
    Array.isArray(v) ? [...new Set(v.filter((x): x is number => Number.isInteger(x) && x >= lo && x <= hi))] : [];
  const profiles: PushSlotProfile[] = [];
  for (const raw of b.profiles as Record<string, unknown>[]) {
    if (!raw || typeof raw !== 'object') return 'bad profile';
    const lines = Array.isArray(raw.lines)
      ? raw.lines.filter((l): l is string => typeof l === 'string' && /^[a-z0-9-]{2,40}$/.test(l)).slice(0, 6)
      : [];
    if (!lines.length) continue;
    profiles.push({
      id: typeof raw.id === 'string' ? raw.id.slice(0, 80) : `p${profiles.length}`,
      line: lines[0],
      lines,
      origin: '',
      destination: '',
      slots: ints(raw.slots, 0, 47),
      days: ints(raw.days, 1, 7),
      enabled: raw.enabled !== false,
      alertOn: raw.alertOn === 'major' ? 'major' : 'any',
    });
  }
  return { token: b.token, profiles };
}

export async function register(kv: Kv, installId: string, body: unknown, now: Date): Promise<number> {
  if (!isInstallId(installId)) return 400;
  const reg = parseRegistration(body);
  if (typeof reg === 'string') return 400;
  const prevRaw = await kv.get(`dev:${installId}`);
  const prev = prevRaw ? (JSON.parse(prevRaw) as Device) : null;
  const device: Device = {
    token: reg.token,
    profiles: reg.profiles,
    state: prev?.state ?? null, // keep dedupe state across re-registrations
    updatedAt: now.toISOString(),
  };
  await kv.put(`dev:${installId}`, JSON.stringify(device));
  return 204;
}

export interface RunDeps {
  kv: Kv;
  now: Date;
  fetchStatuses: () => Promise<LiveLineStatus[]>;
  sendPush: (messages: PushMessage[]) => Promise<PushTicket[]>;
}

export interface RunResult {
  devices: number;
  checked: boolean;
  sent: number;
  removed: number;
}

/** One 5-minute run: fetch TfL once, evaluate each phone, push what's new. */
export async function runOnce({ kv, now, fetchStatuses, sendPush }: RunDeps): Promise<RunResult> {
  const keys = await kv.list('dev:');
  const devices: { key: string; d: Device }[] = [];
  for (const key of keys) {
    const raw = await kv.get(key);
    if (raw) devices.push({ key, d: JSON.parse(raw) as Device });
  }
  const result: RunResult = { devices: devices.length, checked: false, sent: 0, removed: 0 };

  // Nobody in a travel window: don't even call TfL.
  if (!devices.some(({ d }) => linesToCheck(d.profiles, now).length)) return result;
  const statuses = await fetchStatuses();
  result.checked = true;

  const outbox: { key: string; msg: PushMessage }[] = [];
  for (const { key, d } of devices) {
    const { alerts, state } = evaluateAlerts(d.profiles, statuses, now, d.state);
    for (const a of alerts) {
      outbox.push({ key, msg: { to: d.token, title: a.title, body: a.body, data: a.data, sound: 'default' } });
    }
    // Write only on change: KV's free tier allows 1,000 writes a day.
    if (JSON.stringify(state) !== JSON.stringify(d.state)) {
      await kv.put(key, JSON.stringify({ ...d, state }));
    }
  }
  if (!outbox.length) return result;

  const tickets = await sendPush(outbox.map(o => o.msg));
  const dead = new Set<string>();
  tickets.forEach((t, i) => {
    if (t.status === 'ok') result.sent++;
    else if (t.details?.error === 'DeviceNotRegistered') dead.add(outbox[i].key);
  });
  for (const key of dead) {
    await kv.delete(key); // app was deleted or notifications turned off
    result.removed++;
  }
  return result;
}

export { parseLineStatusResponse };
