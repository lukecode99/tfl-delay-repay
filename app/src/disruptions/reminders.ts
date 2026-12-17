// Daily "check before you leave" reminders for alert profiles that ask for
// them (profile.remind). Kept apart from background-task.ts so the foreground
// check can call it without importing the task definition.
import * as Notifications from 'expo-notifications';
import { lineDisplayName, profileLines, type PushSlotProfile } from './push-slots';

export const ONESHOT_PREFIX = 'push-slot-1shot-';


/**
 * Schedule one DATE-based notification per (profile, upcoming day in next 24h),
 * firing at the earliest slot that hasn't already passed. Cancels stale
 * one-shots before rescheduling so the set stays current.
 *
 * Exported so PushSlotsScreen can call it immediately when profiles are saved,
 * giving accurate reminders from the first setup without waiting for a
 * background-fetch wake.
 */
export async function scheduleNext24h(profiles: PushSlotProfile[]): Promise<void> {
  const scheduled = await Notifications.getAllScheduledNotificationsAsync();
  const stale = scheduled.filter(n => n.identifier.startsWith(ONESHOT_PREFIX));
  await Promise.all(stale.map(n => Notifications.cancelScheduledNotificationAsync(n.identifier)));

  const now = new Date();
  const enabled = profiles.filter(
    p => p.enabled && p.remind !== false && profileLines(p).length && p.slots.length && p.days.length,
  );
  if (!enabled.length) return;

  const nowMins = now.getHours() * 60 + now.getMinutes();

  // Check today (dayOffset=0) and tomorrow (dayOffset=1)
  for (let dayOffset = 0; dayOffset <= 1; dayOffset++) {
    const target = new Date(now);
    target.setDate(target.getDate() + dayOffset);
    const dow = target.getDay() === 0 ? 7 : target.getDay(); // ISO 1=Mon…7=Sun
    const dateStr = `${target.getFullYear()}-${target.getMonth() + 1}-${target.getDate()}`;
    // For today: skip slots that have already started
    const cutoffMins = dayOffset === 0 ? nowMins : -1;

    for (const p of enabled) {
      if (!p.days.includes(dow)) continue;
      const firstSlot = p.slots.find(s => s * 30 > cutoffMins);
      if (firstSlot == null) continue;

      const hour = Math.floor((firstSlot * 30) / 60);
      const minute = (firstSlot * 30) % 60;
      const fireAt = new Date(target);
      fireAt.setHours(hour, minute, 0, 0);
      if (fireAt <= now) continue;

      const id = `${ONESHOT_PREFIX}${p.id}-${dateStr}-s${firstSlot}`;
      await Notifications.scheduleNotificationAsync({
        identifier: id,
        content: {
          title: 'Time to check for delays',
          body: `${profileLines(p).map(lineDisplayName).join(' / ')} from ${p.origin}. Tap before you leave.`,
          sound: false,
          data: { kind: 'disruption', line: profileLines(p)[0] },
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: fireAt,
        },
      });
    }
  }
}
