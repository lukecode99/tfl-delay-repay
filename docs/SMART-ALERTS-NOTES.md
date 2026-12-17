# Delay alerts v2 (suggested + custom): notes for review

**Branch:** `feature/smart-alerts` (from `cb6464d`, current `main`). Not merged, so nothing has gone to TestFlight; `ios.yml` only runs on `main`.
**Asked for by:** Luke, 17 Dec 2026, after the alerts analysis (Claude Doc: https://claude.ai/artifact/HiLsX7TfiSCPpp8325BWCb).

## What it does

**1. Suggested alerts from journey history.** The Delay alerts screen now opens with up to 4 suggestions, built from the last 90 days of journeys. Each one is a commute the user really makes, with its own days, time and lines, for example *Brixton → Oxford Circus · Mon–Fri · usually 08:12 · Victoria line · 13 trips, 2 hit a disruption*. **Add alert** adds one, **Add all N** adds them all, and **Not now** hides it for good. Commutes that an existing alert already covers are not suggested.

How a suggestion is picked (`disruptions/suggest.ts`, pure):
- Journeys are grouped by direction (origin → destination). Within a pair, tap-ins more than 90 min apart split into separate clusters, so a morning and an evening run stay separate.
- A cluster needs at least 3 trips. Usual time = median tap-in. The alert window = usual time ± 60 min. Days = weekdays travelled at least twice.
- Lines = a line serving both stations (tube graph). If there isn't one (an interchange), the lines the journey planner used on at least half the trips, at most 3.
- Score = trips, + trips in the last 30 days again, + 0.5 per trip that hit a recorded disruption (from the eligibility assessments, which use the collector ledger).

**2. Custom alerts, reworked.** The flow is now: boarding station → destination → lines (multi-select; the lines serving both ends are pre-ticked, and lines at either station are listed first) → usual departure time. Each step shows "Step N of 4", and the time step shows a summary of the alert (route, lines, watched window, Mon–Fri, any delay, no reminder) and highlights the watched half-hours, matching the wireframes. Each alert card can then edit:
- days (chips, as before),
- **Alert me for:** Any delay / Major only (closures, suspensions, severe delays),
- **Daily reminder at departure time** (the old "Time to check for delays" nag): off for new alerts, still on for alerts saved before this change.

**3. Fixes from the analysis**
- **Dedupe per line.** Before, "Minor Delays" on one line silenced "Minor Delays" on every other line for the day. Now state is per line and per status. A line seen back at good service clears, so a second episode the same day alerts again. Getting worse alerts; getting better doesn't.
- **One decision function.** Foreground and background checks both call `evaluateAlerts` (`disruptions/evaluate.ts`, pure). Same window (30 min before the alert window to 2 h ahead), same copy, display names everywhere. One TfL request for all lines instead of one per line.
- **Severity.** Only real disruptions alert. TfL's 18 No Issues, 19 Information, 12–14 (exit only, step-free, frequency change) no longer count; 11 Part Closed, 15 Diverted, 16 Not Running, 20 Service Closed now do (before, anything ≥ 10 was treated as fine).
- **London dates** for the daily reset, not UTC.
- **Tap an alert or reminder → Status Board** (notification data `{ kind: 'disruption', line }`).
- **Reminders kept topped up:** `scheduleNext24h` now also runs every time the app comes to the foreground.
- **Saving an alert runs a check at once**, so a disruption already in progress alerts straight away.
- **Legacy alert system removed:** `notifications/background-task.ts`, `notifications/subscriptions.ts`, `screens/NotificationsScreen.tsx` deleted. `App.tsx` unregisters the old `tfl-delay-check` task once on phones that had it. The old per-day dedupe keys (`tfl-disruption-seen-*`, never pruned) are deleted. The unused `syncSlotReminders` and `inferProfiles` are gone.
- **Tests load again.** `jest.setup.js` mocks AsyncStorage, so `push-slots.test.ts` runs.

## Data model

`PushSlotProfile` (AsyncStorage `push-slots-v1`) gains optional fields; no storage migration is needed:
- `lines?: string[]`. `line` stays and is always `lines[0]` after `loadProfiles()`, so older code and older saved profiles keep working. Use `profileLines(p)` to read.
- `alertOn?: 'any' | 'major'` (default `any`), `remind?: boolean` (undefined = on), `source?: 'custom' | 'suggested'`.

New AsyncStorage keys: `tfl-alert-state-v2` (alert dedupe state, one small object) and `alert-suggestions-dismissed-v1`.

## Files

| File | What |
|---|---|
| `app/src/disruptions/suggest.ts` | **New, pure.** `suggestAlerts()` and `suggestionToProfile()`. |
| `app/src/disruptions/evaluate.ts` | **New, pure.** `evaluateAlerts()`, severity sets, active-window rule, `londonDate()`, alert copy, TfL response parser. |
| `app/src/disruptions/reminders.ts` | **New.** `scheduleNext24h` moved out of the task file; now only for alerts with the reminder on, and the notifications carry tap data. |
| `app/src/disruptions/check.ts` | Rewritten: `runAlertCheck()` (fetch → evaluate → notify → save), `checkDisruptions()` foreground entry. |
| `app/src/disruptions/background-task.ts` | Task now calls `scheduleNext24h` + `runAlertCheck`. |
| `app/src/disruptions/push-slots.ts` | New fields, `profileLines`, `normaliseProfile`, `enabledLineIds`, `daysLabel`. |
| `app/src/screens/PushSlotsScreen.tsx` | Suggestions section, new custom flow, editable cards. |
| `app/App.tsx` | Drops the legacy task import, unregisters it, routes alert taps to the Status Board, uses `enabledLineIds`. |
| `app/src/screens/StatusBoardScreen.tsx` | "Your lines" now includes every line of multi-line alerts. |
| `app/src/notifications/line-inference.ts` | Exports `normalizeStation` and `linesForStation` (no behaviour change). |
| `app/jest.setup.js`, `app/package.json` | AsyncStorage mock for jest. |
| `app/src/__tests__/suggest.test.ts`, `evaluate.test.ts` | **New.** 17 tests. |

## Checks

- `jest`: 14 suites, 217 tests pass (before: `push-slots.test.ts` failed to load).
- `tsc --noEmit`: 13 errors, the same 13 that are on `main`; none in the files above.
- **Not yet run on a device.** Please check on TestFlight or a dev build:
  1. Delay alerts screen shows sensible suggestions from real history (the right lines, times and days), and Add / Add all / Not now behave.
  2. Custom flow: station search covers all stations, the pre-ticked lines are right, the new alert appears with Mon–Fri.
  3. With an alert in its window on a disrupted line, opening the app fires one notification; reopening doesn't repeat it; tapping it opens the Status Board.
  4. An alert saved before this build still works and still gets its daily reminder.

## Server push (added 17 Dec, second commit)

Luke asked for server push so alerts arrive when the app hasn't been opened. It's a shared Cloudflare Worker + D1 service in `notify-service/` (built to serve Gluten Safe too; see its README) whose TfL watcher reuses `evaluate.ts`; the app registers its Expo push token and alerts with it, and the on-device check becomes the fallback. **It needs one-off Apple / Expo / Cloudflare setup before it works, and the Apple step must happen before this branch is merged** (the build now carries the push entitlement). Everything, including cost (£0), is in `docs/PUSH-ALERTS-SETUP.md`.

Extra files: `notify-service/` (Worker, D1 migration, `wrangler.toml`, README), `app/src/disruptions/profile.ts` (pure profile model, split out of `push-slots.ts` so the Worker can bundle it), `app/src/disruptions/push-register.ts`, `app/src/config/push.ts`, `app/src/__tests__/notify-service.test.ts`. `evaluate.ts` now does all clock maths in Europe/London (the Worker runs in UTC). `app.json` gains the `expo-notifications` plugin.

Checks: jest 15 suites, 229 tests pass; `tsc` still only the 13 errors on `main`; `notify-service` type-checks, bundles (18.3 KiB) and ran locally under `wrangler dev` with a local D1; `expo prebuild` produces `aps-environment` in the entitlements.
