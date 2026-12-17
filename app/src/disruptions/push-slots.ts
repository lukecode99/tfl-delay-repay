// PUSH-SLOTS profile model: per-line commute windows with slot-based scheduling.
// Each PushSlotProfile represents one line the user wants alerts for, with the
// days-of-week and 30-minute departure-slot indices when they usually travel.
// Slot index math: slot 0 = 00:00–00:30, slot N = N*30min–(N+1)*30min, max 47.
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { JourneyCluster } from '../notifications/cluster';

const STORAGE_KEY = 'push-slots-v1';
const PHASE1_KEY = 'tfl-push-subscriptions-v1'; // cleared on first load

export {
  ALL_LINES,
  enabledLineIds,
  lineDisplayName,
  normaliseProfile,
  profileLines,
  type AlertLevel,
  type PushSlotProfile,
} from './profile';
import { normaliseProfile, type PushSlotProfile } from './profile';

export const DOW_LABELS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];


// --- Slot math ---

/** Minutes-since-midnight → 30-min slot index (0–47). */
export function minsToSlot(mins: number): number {
  return Math.min(47, Math.max(0, Math.floor(mins / 30)));
}

/** Current local time → slot index. */
export function nowSlot(): number {
  const d = new Date();
  return minsToSlot(d.getHours() * 60 + d.getMinutes());
}

/** Current ISO day of week (1=Mon … 7=Sun). */
export function todayDow(): number {
  const d = new Date().getDay(); // 0=Sun…6=Sat
  return d === 0 ? 7 : d;
}

/** "HH:MM" string → HH:MM string representation of a slot label. */
export function slotLabel(slot: number): string {
  const h = Math.floor((slot * 30) / 60);
  const m = (slot * 30) % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Given a sorted array of slot indices, returns a range string like
 * "08:00 – 09:30" covering the first and last+1 slot.
 */
export function slotRangeLabel(slots: number[]): string {
  if (slots.length === 0) return '';
  const first = slots[0];
  const last = slots[slots.length - 1];
  return `${slotLabel(first)} – ${slotLabel(last + 1)}`;
}

/**
 * From a "HH:MM" usual-departure time, return the ±1 hour set of slot indices
 * (i.e. the 4 slots spanning usualTime−60min … usualTime+60min).
 */
export function slotsFromUsualTime(hhmm: string, rangeMins = 60): number[] {
  const [h, m] = hhmm.split(':').map(Number);
  const center = (h || 0) * 60 + (m || 0);
  const start = minsToSlot(Math.max(0, center - rangeMins));
  const end = minsToSlot(Math.min(23 * 60 + 30, center + rangeMins));
  const slots: number[] = [];
  for (let s = start; s <= end; s++) slots.push(s);
  return slots;
}

// --- Storage ---

let migrationDone = false;

export async function loadProfiles(): Promise<PushSlotProfile[]> {
  if (!migrationDone) {
    try { await AsyncStorage.removeItem(PHASE1_KEY); } catch { /* best-effort */ }
    migrationDone = true;
  }
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as PushSlotProfile[]).map(normaliseProfile) : [];
  } catch {
    return [];
  }
}

export async function saveProfiles(profiles: PushSlotProfile[]): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(profiles));
}

export async function updateProfile(profile: PushSlotProfile): Promise<void> {
  const profiles = await loadProfiles();
  const idx = profiles.findIndex(p => p.id === profile.id);
  if (idx >= 0) profiles[idx] = profile;
  else profiles.push(profile);
  await saveProfiles(profiles);
}

export async function removeProfile(id: string): Promise<void> {
  const profiles = await loadProfiles();
  await saveProfiles(profiles.filter(p => p.id !== id));
}

// --- Cluster → profile ---

/** Build a PushSlotProfile pre-filled from a JourneyCluster (for ALERT-SUGGEST one-tap add). */
export function clusterToProfile(cluster: JourneyCluster): PushSlotProfile {
  return {
    id: `profile-${Date.now()}-${cluster.dayOfWeek}`,
    line: cluster.lines[0] ?? '',
    lines: [...cluster.lines],
    origin: cluster.origin,
    destination: cluster.destination ?? '',
    slots: slotsFromUsualTime(cluster.avgTapIn),
    days: [cluster.dayOfWeek],
    enabled: true,
    alertOn: 'any',
    remind: false,
    source: 'suggested',
  };
}

/** [1,2,3,4,5] → "Mon–Fri"; [6,7] → "Sat–Sun"; [1,3] → "Mon, Wed". */
export function daysLabel(days: number[]): string {
  const d = [...new Set(days)].sort((a, b) => a - b);
  if (!d.length) return 'No days';
  if (d.length === 7) return 'Every day';
  const contiguous = d.every((x, i) => i === 0 || x === d[i - 1] + 1);
  if (contiguous && d.length >= 3) return `${DOW_LABELS[d[0]]}–${DOW_LABELS[d[d.length - 1]]}`;
  return d.map(x => DOW_LABELS[x]).join(', ');
}
