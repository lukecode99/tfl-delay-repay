// ALERT-EVAL: the one place that decides whether a live line status should
// become a notification. Used by both the foreground check (check.ts) and the
// background-fetch task (background-task.ts). Pure — no React Native imports.
//
// Dedupe is per line and per status: "Minor Delays" on the Jubilee no longer
// silences "Minor Delays" on the Central. A line seen back at good service
// clears its state, so a second episode later the same day alerts again.
// Moving from a major status to a minor one (an improvement) does not alert.
// All clock maths is in Europe/London, so the push service (notify-service/,
// running in UTC) and the phone reach the same answer.
import { lineDisplayName, profileLines, type PushSlotProfile } from './profile';

export interface LiveLineStatus {
  line: string;
  severity: number;
  description: string;
  reason?: string | null;
}

/**
 * TfL statusSeverity values that mean the service is worse than normal.
 * 10 Good Service, 18 No Issues, 19 Information, 12 Exit Only, 13 No Step Free
 * Access and 14 Change of frequency are not disruptions for a passenger alert.
 */
export const DISRUPTED_SEVERITIES = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 15, 16, 17, 20]);
/** The subset a "major only" alert fires for: closures, suspensions, severe delays. */
export const MAJOR_SEVERITIES = new Set([1, 2, 3, 4, 5, 6, 11, 16, 20]);

export function isDisrupted(severity: number): boolean {
  return DISRUPTED_SEVERITIES.has(severity);
}

export interface AlertState {
  /** Europe/London calendar date the state belongs to. */
  date: string;
  /** line id → status keys (`severity:description`) already alerted. */
  lines: Record<string, string[]>;
}

export interface PlannedAlert {
  line: string;
  key: string;
  title: string;
  body: string;
  data: { kind: 'disruption'; line: string };
}

const LONDON_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const DOW: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** Europe/London calendar date, ISO day of week and minutes since midnight. */
export function londonParts(d: Date): { date: string; dow: number; mins: number } {
  try {
    const p: Record<string, string> = {};
    for (const part of LONDON_PARTS.formatToParts(d)) p[part.type] = part.value;
    const mins = (Number(p.hour) % 24) * 60 + Number(p.minute);
    if (DOW[p.weekday] && Number.isFinite(mins) && p.year) {
      return { date: `${p.year}-${p.month}-${p.day}`, dow: DOW[p.weekday], mins };
    }
  } catch {
    // fall through
  }
  // No usable Intl time zone support: the phone's own clock is London's.
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    dow: d.getDay() === 0 ? 7 : d.getDay(),
    mins: d.getHours() * 60 + d.getMinutes(),
  };
}

/** YYYY-MM-DD in Europe/London (not UTC — matters between 00:00 and 01:00 BST). */
export function londonDate(d: Date): string {
  return londonParts(d).date;
}

/**
 * A profile is "active" from 30 min before its window until 2 h ahead of now,
 * i.e. some slot in [nowSlot − 1, nowSlot + 4], London time. Same rule
 * everywhere: phone foreground, phone background, push service.
 */
export function isProfileActive(p: PushSlotProfile, now: Date): boolean {
  const { dow, mins } = londonParts(now);
  if (!p.enabled || !p.days.includes(dow)) return false;
  const nowSlot = Math.floor(mins / 30);
  return p.slots.some(s => s >= nowSlot - 1 && s <= nowSlot + 4);
}

/** Lines worth fetching right now (any enabled profile, any line). */
export function linesToCheck(profiles: PushSlotProfile[], now: Date): string[] {
  return [...new Set(profiles.filter(p => isProfileActive(p, now)).flatMap(profileLines))];
}

export function alertCopy(s: LiveLineStatus): { title: string; body: string } {
  const title = `${lineDisplayName(s.line)} line: ${s.description}`;
  const reason = s.reason?.trim();
  const body = reason
    ? `${reason} If you travel now, note the time: a delay of 15 min or more may qualify for a refund.`
    : `Disruption on your line. If you travel now, note the time: a delay of 15 min or more may qualify for a refund.`;
  return { title, body };
}

export function evaluateAlerts(
  profiles: PushSlotProfile[],
  statuses: LiveLineStatus[],
  now: Date,
  prev: AlertState | null,
): { alerts: PlannedAlert[]; state: AlertState } {
  const date = londonDate(now);
  const lines: Record<string, string[]> =
    prev && prev.date === date ? { ...prev.lines } : {};

  const active = profiles.filter(p => isProfileActive(p, now));
  const alerts: PlannedAlert[] = [];

  // Group statuses per line (a line can report several at once).
  const byLine = new Map<string, LiveLineStatus[]>();
  for (const s of statuses) {
    if (!byLine.has(s.line)) byLine.set(s.line, []);
    byLine.get(s.line)!.push(s);
  }

  for (const [line, list] of byLine) {
    const bad = list.filter(s => isDisrupted(s.severity));
    if (!bad.length) {
      delete lines[line]; // back to good: the next episode alerts again
      continue;
    }
    const watchers = active.filter(p => profileLines(p).includes(line));
    if (!watchers.length) continue; // not in anyone's window yet; alert later
    const wantsAny = watchers.some(p => (p.alertOn ?? 'any') === 'any');

    const seen = new Set(lines[line] ?? []);
    const hadMajor = [...seen].some(k => MAJOR_SEVERITIES.has(Number(k.split(':')[0])));
    for (const s of [...bad].sort((a, b) => a.severity - b.severity)) {
      const key = `${s.severity}:${s.description}`;
      if (seen.has(key)) continue;
      const major = MAJOR_SEVERITIES.has(s.severity);
      if (!major && !wantsAny) continue; // below every watcher's threshold
      seen.add(key);
      if (!major && hadMajor) continue; // an improvement, not news
      const { title, body } = alertCopy(s);
      alerts.push({ line, key, title, body, data: { kind: 'disruption', line } });
    }
    lines[line] = [...seen];
  }

  return { alerts, state: { date, lines } };
}

/** Map TfL's /Line/{ids}/Status response into LiveLineStatus rows. */
export function parseLineStatusResponse(
  data: { id: string; lineStatuses?: { statusSeverity: number; statusSeverityDescription: string; reason?: string }[] }[],
): LiveLineStatus[] {
  const out: LiveLineStatus[] = [];
  for (const l of data ?? []) {
    for (const s of l.lineStatuses ?? []) {
      out.push({ line: l.id, severity: s.statusSeverity, description: s.statusSeverityDescription, reason: s.reason ?? null });
    }
  }
  return out;
}
