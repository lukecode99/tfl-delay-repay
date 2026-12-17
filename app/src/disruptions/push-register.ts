// Registers this phone with the push service (notify-service/) so delay alerts
// arrive within ~5 minutes even when the app hasn't been opened.
//
// Sent: an Expo push token and, per enabled alert, its lines, days, 30-min
// slots and alert level. Not sent: station names, journeys, card numbers.
// While registered, the phone's own disruption check stays quiet so the user
// doesn't get the same alert twice; if registration fails it takes over again.
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { EAS_PROJECT_ID, PUSH_API_URL, PUSH_APP_KEY } from '../config/push';
import { profileLines, type PushSlotProfile } from './profile';

const INSTALL_KEY = 'push-install-id-v1';
const SYNC_KEY = 'push-sync-v1';
const RESYNC_MS = 12 * 60 * 60 * 1000;

export type PushStatus = 'not-set-up' | 'no-permission' | 'on' | 'failed' | 'off';

interface SyncRecord {
  hash: string;
  at: number;
  ok: boolean;
}

export function pushConfigured(): boolean {
  return Boolean(PUSH_API_URL && EAS_PROJECT_ID);
}

async function installId(): Promise<string> {
  const existing = await AsyncStorage.getItem(INSTALL_KEY);
  if (existing) return existing;
  let id = '';
  while (id.length < 32) id += Math.random().toString(36).slice(2);
  id = `i${id.slice(0, 31)}`;
  await AsyncStorage.setItem(INSTALL_KEY, id);
  return id;
}

async function readSync(): Promise<SyncRecord | null> {
  try {
    const raw = await AsyncStorage.getItem(SYNC_KEY);
    return raw ? (JSON.parse(raw) as SyncRecord) : null;
  } catch {
    return null;
  }
}

/** True while the push service holds a current registration for this phone. */
export async function serverPushActive(): Promise<boolean> {
  if (!pushConfigured()) return false;
  const s = await readSync();
  return Boolean(s?.ok && s.hash !== 'deleted');
}

/** What the push service needs, and nothing more. */
export function registrationProfiles(profiles: PushSlotProfile[]) {
  return profiles
    .filter(p => p.enabled && profileLines(p).length && p.days.length && p.slots.length)
    .map(p => ({ id: p.id, lines: profileLines(p), days: p.days, slots: p.slots, alertOn: p.alertOn ?? 'any', enabled: true }));
}

function endpoint(id: string): string {
  return `${PUSH_API_URL.replace(/\/+$/, '')}/v1/tfl/devices/${encodeURIComponent(id)}`;
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (PUSH_APP_KEY) h['x-app-key'] = PUSH_APP_KEY;
  return h;
}

/**
 * Bring the push service up to date with these profiles. Cheap to call often:
 * it only talks to the server when the alerts changed or every 12 h.
 */
export async function syncPushRegistration(profiles: PushSlotProfile[], force = false): Promise<PushStatus> {
  if (!pushConfigured()) return 'not-set-up';
  try {
    const regs = registrationProfiles(profiles);
    const id = await installId();
    const prev = await readSync();

    if (!regs.length) {
      if (prev && prev.hash !== 'deleted') {
        await fetch(endpoint(id), { method: 'DELETE', headers: headers() }).catch(() => {});
        await AsyncStorage.setItem(SYNC_KEY, JSON.stringify({ hash: 'deleted', at: Date.now(), ok: true }));
      }
      return 'off';
    }

    const perm = await Notifications.getPermissionsAsync();
    if (!perm.granted) return 'no-permission';
    const token = (await Notifications.getExpoPushTokenAsync({ projectId: EAS_PROJECT_ID })).data;

    const body = JSON.stringify({ token, profiles: regs });
    if (!force && prev?.ok && prev.hash === body && Date.now() - prev.at < RESYNC_MS) return 'on';

    const r = await fetch(endpoint(id), { method: 'PUT', headers: headers(), body });
    const ok = r.status >= 200 && r.status < 300;
    await AsyncStorage.setItem(SYNC_KEY, JSON.stringify({ hash: body, at: Date.now(), ok }));
    return ok ? 'on' : 'failed';
  } catch {
    try {
      const prev = await readSync();
      await AsyncStorage.setItem(SYNC_KEY, JSON.stringify({ hash: prev?.hash ?? '', at: Date.now(), ok: false }));
    } catch {}
    return 'failed';
  }
}
