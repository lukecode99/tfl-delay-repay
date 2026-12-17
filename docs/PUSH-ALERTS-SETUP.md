# Server push for delay alerts: what it is and how to switch it on

**Branch:** `feature/smart-alerts`. **Asked for by:** Luke, 17 Dec 2026 ("build the server push thing").
**Cost:** £0, no card. Runs on the shared `notify-service/` (Cloudflare Workers + D1, free plan good for roughly 10,000 TfL users) and Expo's free push service. Options compared: https://claude.ai/artifact/RZnJMMewBz2FahRM4QRE9x

## Why

On-device checks only run when the app is opened or when iOS grants a background fetch (hours apart, never after the app is swiped away). A server push arrives within ~5 minutes of TfL reporting a problem, whether or not the app has been opened.

## How it works

```
phone ──PUT /v1/tfl/devices/<installId> {expo token, alerts}──▶ notify-service (D1: devices)
                                                              │ cron */5
                                     TfL Line Status ◀────────┤ only if someone is in a travel window
                                                              │ evaluateAlerts() (the app's own code)
phone ◀── APNs ◀── Expo push service ◀── new disruptions ─────┘
```

- `notify-service/` is a shared Cloudflare Worker + D1 service for all of Luke's apps (see its README; Gluten Safe can use it via topics and `POST /v1/gluten-safe/send`). Its TfL watcher bundles the app's `app/src/disruptions/evaluate.ts` and `profile.ts`, so the server and the phone make the same decision (same window, severities, per-line dedupe, London time).
- **Data held per phone:** Expo push token; for each enabled alert its line ids, days, 30-min slots, alert level; dedupe state. **No** station names, journeys, card numbers or names. A phone that deletes the app is removed automatically (Expo `DeviceNotRegistered`).
- **App side** (`app/src/disruptions/push-register.ts`): registers on alert save, on every app foreground (throttled to changes or every 12 h) and on background wakes. While registered, the phone's own check stays quiet to avoid duplicates; if registration fails the phone check takes over again. Until `app/src/config/push.ts` is filled in, everything behaves exactly as without push.
- `GET /health` returns the last cron run per app (`{ok, devices, checked, sent, removed}`), handy for a freshness alarm.

## Setup (one-off, in this order)

### 1. Apple (Luke, or anyone with the Apple Developer account) — do this BEFORE merging
The branch adds the `expo-notifications` config plugin, which puts the `aps-environment` entitlement in the build. **A provisioning profile without Push Notifications will fail the TestFlight build**, so:
1. developer.apple.com › Identifiers › `com.nanoluke.tfldelayrepay` › tick **Push Notifications** › Save.
2. Profiles › the App Store profile used by `ios.yml` › Edit › Save (regenerates it with push) › Download.
3. Update GitHub secrets `TFL_PROVISION_BASE64` (`base64 -i profile.mobileprovision`) and `TFL_PROVISION_UUID` (the new profile's UUID).
4. Keys › **+** › Apple Push Notifications service (APNs) › download the `.p8` (once only), note the Key ID and the Team ID.

### 2. Expo (account `nanoluke`)
1. `cd app && npx eas init` (or find the existing project on expo.dev) and copy the **project ID**.
2. `npx eas credentials -p ios` › Push Notifications › add the `.p8` from step 1.4 (Key ID, Team ID). Or expo.dev › project › Credentials › iOS.

### 3. Cloudflare (free account, no card)
Follow `notify-service/README.md` › Deploy: create the D1 database, run the migration, set the `APPS` secret (random `registerKey` and `sendKey` for `tfl`), deploy, check `/health`.

### 4. App config
Fill in `app/src/config/push.ts`: `PUSH_API_URL` (the Worker address from step 3), `PUSH_APP_KEY` (= `APPS.tfl.registerKey`), `EAS_PROJECT_ID` (step 2). Commit, merge, TestFlight.

### 5. Check on the phone
1. Open Delay alerts: the footnote should say alerts are sent from the server.
2. `/health` shows `tfl` with `devices: 1`.
3. Make a test alert for a line that is disrupted right now, covering the current time; within 5 minutes a push arrives with the app closed. Tapping it opens the Status Board.

## Not done / later
- The collector is unchanged. The Worker polls TfL itself (1 request per 5 min, only when someone is in a window), so the VM needs no public endpoint.
- The register key only stops casual misuse (it ships in the app). Fine for personal use; a public launch needs App Attest or similar, and the GDPR work (the Worker holds commute times against a push token).
- No freshness alarm on `/health` yet.
- Tested: unit tests (in-memory store) and a local `wrangler dev` run with a local D1 (registration, keys, topic send, cron, failure logging). Not yet run against real TfL/Expo from Cloudflare, or on a phone.
