// TfL Delay Repay: delay alerts. Rules = the phone's alert profiles (lines,
// days, 30-min slots, level; no station names). Every 5 min: if anyone is in
// a travel window, one TfL Line Status call, then the app's own
// evaluateAlerts() per phone, so server and phone always agree.
import {
  evaluateAlerts,
  linesToCheck,
  parseLineStatusResponse,
  type AlertState,
} from '../../../app/src/disruptions/evaluate';
import type { PushSlotProfile } from '../../../app/src/disruptions/profile';
import type { AppModule } from '../types';

export const MAX_PROFILES = 20;
const TFL_URL = 'https://api.tfl.gov.uk/Line/Mode/tube,dlr,overground,elizabeth-line/Status';

export function parseProfiles(raw: unknown): PushSlotProfile[] | string {
  if (!Array.isArray(raw)) return 'profiles must be an array';
  if (raw.length > MAX_PROFILES) return `at most ${MAX_PROFILES} profiles`;
  const ints = (v: unknown, lo: number, hi: number) =>
    Array.isArray(v) ? [...new Set(v.filter((x): x is number => Number.isInteger(x) && x >= lo && x <= hi))] : [];
  const out: PushSlotProfile[] = [];
  for (const p of raw as Record<string, unknown>[]) {
    if (!p || typeof p !== 'object') return 'bad profile';
    const lines = Array.isArray(p.lines)
      ? p.lines.filter((l): l is string => typeof l === 'string' && /^[a-z0-9-]{2,40}$/.test(l)).slice(0, 6)
      : [];
    if (!lines.length) continue;
    out.push({
      id: typeof p.id === 'string' ? p.id.slice(0, 80) : `p${out.length}`,
      line: lines[0],
      lines,
      origin: '',
      destination: '',
      slots: ints(p.slots, 0, 47),
      days: ints(p.days, 1, 7),
      enabled: p.enabled !== false,
      alertOn: p.alertOn === 'major' ? 'major' : 'any',
    });
  }
  return out;
}

export const tflApp: AppModule = {
  id: 'tfl',

  parseRules(body) {
    const profiles = parseProfiles(body.profiles);
    return typeof profiles === 'string' ? profiles : { profiles };
  },

  async watch({ app, store, now, deliver, fetchJson, env }) {
    const devices = await store.listDevices(app);
    const profilesOf = (r: unknown) => ((r as { profiles?: PushSlotProfile[] } | null)?.profiles ?? []);
    const summary = { devices: devices.length, checked: false, sent: 0, removed: 0 };

    // Nobody in a travel window: don't call TfL.
    if (!devices.some(d => linesToCheck(profilesOf(d.rules), now).length)) return summary;
    const url = env.TFL_APP_KEY ? `${TFL_URL}?app_key=${encodeURIComponent(env.TFL_APP_KEY)}` : TFL_URL;
    const statuses = parseLineStatusResponse((await fetchJson(url)) as Parameters<typeof parseLineStatusResponse>[0]);
    summary.checked = true;

    const outbox: Parameters<typeof deliver>[0] = [];
    for (const d of devices) {
      const prev = (d.state as AlertState | null) ?? null;
      const { alerts, state } = evaluateAlerts(profilesOf(d.rules), statuses, now, prev);
      for (const a of alerts) {
        outbox.push({ installId: d.installId, msg: { to: d.token, title: a.title, body: a.body, data: a.data, sound: 'default' } });
      }
      if (JSON.stringify(state) !== JSON.stringify(prev)) await store.setState(app, d.installId, state);
    }
    if (outbox.length) Object.assign(summary, await deliver(outbox));
    return summary;
  },
};
