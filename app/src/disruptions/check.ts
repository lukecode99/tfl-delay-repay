// On-device fallback for delay alerts. When the push service is set up and
// this phone is registered (push-register.ts), alerts come from the server
// and this check does nothing. Otherwise it runs the delay-alert check: fetch live status for the lines of every alert
// profile that is in its travel window, decide what is new (evaluate.ts), fire
// local notifications. Called from App.tsx when the app becomes active and
// from the background-fetch task (background-task.ts). Both share one state
// key, so a disruption alerts once whichever path sees it first.
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import {
  evaluateAlerts,
  linesToCheck,
  parseLineStatusResponse,
  type AlertState,
} from './evaluate';
import { loadProfiles, type PushSlotProfile } from './push-slots';
import { serverPushActive, syncPushRegistration } from './push-register';
import { scheduleNext24h } from './reminders';

const STATE_KEY = 'tfl-alert-state-v2';
const LEGACY_DEDUPE_PREFIX = 'tfl-disruption-seen-'; // v1: one key per day, never pruned

async function loadState(): Promise<AlertState | null> {
  try {
    const raw = await AsyncStorage.getItem(STATE_KEY);
    return raw ? (JSON.parse(raw) as AlertState) : null;
  } catch {
    return null;
  }
}

async function pruneLegacyKeys(): Promise<void> {
  try {
    const keys = await AsyncStorage.getAllKeys();
    const stale = keys.filter(k => k.startsWith(LEGACY_DEDUPE_PREFIX));
    if (stale.length) await AsyncStorage.multiRemove(stale);
  } catch {
    // best-effort
  }
}

/** Returns the number of notifications fired. Never throws. */
export async function runAlertCheck(
  profiles?: PushSlotProfile[],
  now: Date = new Date(),
): Promise<number> {
  try {
    // The push service is alerting for us: stay quiet to avoid doubles.
    if (await serverPushActive()) return 0;
    const all = profiles ?? (await loadProfiles());
    const lines = linesToCheck(all, now);
    if (!lines.length) return 0;

    const resp = await fetch(`https://api.tfl.gov.uk/Line/${lines.join(',')}/Status`);
    if (!resp.ok) return 0;
    const statuses = parseLineStatusResponse(await resp.json());

    const prev = await loadState();
    const { alerts, state } = evaluateAlerts(all, statuses, now, prev);
    for (const a of alerts) {
      await Notifications.scheduleNotificationAsync({
        content: { title: a.title, body: a.body, data: a.data, sound: false },
        trigger: null,
      });
    }
    await AsyncStorage.setItem(STATE_KEY, JSON.stringify(state));
    if (!prev || prev.date !== state.date) await pruneLegacyKeys();
    return alerts.length;
  } catch {
    return 0; // best-effort — a network failure just means no alert this time
  }
}

/** Foreground entry point (App.tsx, AppState 'active'). */
export async function checkDisruptions(): Promise<void> {
  const profiles = await loadProfiles();
  await scheduleNext24h(profiles).catch(() => {}); // keep reminders topped up
  await syncPushRegistration(profiles).catch(() => {}); // throttled; no-op until set up
  await runAlertCheck(profiles); // no-op while server push is active
}
