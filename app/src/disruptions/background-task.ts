// PUSH-SLOTS background fetch task.
// IMPORTANT: TaskManager.defineTask() must run at module evaluation time —
// before any component mounts. This file is imported as a side-effect near
// the top of App.tsx.
//
// Strategy: iOS background-fetch fires opportunistically (typically 1–4h
// intervals). At each wake we:
//   1. Schedule DATE-based local notifications for every upcoming slot in
//      the next 24h — these fire accurately at departure time regardless of
//      when the next background wake is.
//      Only profiles with the daily reminder switched on get these.
//   2. Run the shared alert check (check.ts → evaluate.ts) for profiles in
//      their travel window, firing an immediate alert for anything new.
import * as BackgroundFetch from 'expo-background-fetch';
import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { runAlertCheck } from './check';
import { syncPushRegistration } from './push-register';
import { loadProfiles, profileLines } from './push-slots';
import { ONESHOT_PREFIX, scheduleNext24h } from './reminders';

export { scheduleNext24h } from './reminders';

export const PUSH_SLOTS_TASK_ID = 'push-slots-check';

// --- Task definition ---

TaskManager.defineTask(PUSH_SLOTS_TASK_ID, async () => {
  try {
    const profiles = await loadProfiles();
    const enabled = profiles.filter(p => p.enabled && profileLines(p).length);
    if (!enabled.length) return BackgroundFetch.BackgroundFetchResult.NoData;

    await scheduleNext24h(profiles);
    await syncPushRegistration(profiles).catch(() => {});
    const fired = await runAlertCheck(profiles);

    return fired > 0
      ? BackgroundFetch.BackgroundFetchResult.NewData
      : BackgroundFetch.BackgroundFetchResult.NoData;
  } catch {
    return BackgroundFetch.BackgroundFetchResult.Failed;
  }
});

// --- Registration ---

export async function registerPushSlotsTask(): Promise<void> {
  const status = await BackgroundFetch.getStatusAsync();
  if (
    status === BackgroundFetch.BackgroundFetchStatus.Restricted ||
    status === BackgroundFetch.BackgroundFetchStatus.Denied
  ) {
    return;
  }
  const isRegistered = await TaskManager.isTaskRegisteredAsync(PUSH_SLOTS_TASK_ID);
  if (!isRegistered) {
    await BackgroundFetch.registerTaskAsync(PUSH_SLOTS_TASK_ID, {
      minimumInterval: 60 * 60, // 1 hour minimum; iOS may space further
      stopOnTerminate: false,
      startOnBoot: true,
    });
  }
}

export async function unregisterPushSlotsTask(): Promise<void> {
  const isRegistered = await TaskManager.isTaskRegisteredAsync(PUSH_SLOTS_TASK_ID);
  if (isRegistered) {
    await BackgroundFetch.unregisterTaskAsync(PUSH_SLOTS_TASK_ID);
  }
  // Also cancel any one-shot reminders so the user doesn't get stale alerts
  const scheduled = await Notifications.getAllScheduledNotificationsAsync();
  await Promise.all(
    scheduled
      .filter(n => n.identifier.startsWith(ONESHOT_PREFIX))
      .map(n => Notifications.cancelScheduledNotificationAsync(n.identifier)),
  );
}
