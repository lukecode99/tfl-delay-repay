# Server push for delay alerts: what it is and how to switch it on

**Branch:** `feature/smart-alerts`. **Asked for by:** Luke, 17 Dec 2026 ("build the server push thing").
**Cost:** £0. Expo's push service is free (600 notifications/s limit). Cloudflare Workers free plan: 100,000 requests/day and 5 cron triggers; this uses ~300 requests/day. Workers KV free: 1,000 writes/day; this uses ~290 + 1 per phone per day + 1 per alert change.

## Why

On-device checks only run when the app is opened or when iOS grants a background fetch (hours apart, never after the app is swiped away). A server push arrives within ~5 minutes of TfL reporting a problem, whether or not the app has been opened.

## How it works

```
phone ──PUT /v1/devices/<installId> {expo token, alerts}──▶ Worker (KV: dev:<installId>)
                                                              │ cron */5
                                     TfL Line Status ◀────────┤ only if someone is in a travel window
                                                              │ evaluateAlerts() (the app's own code)
phone ◀── APNs ◀── Expo push service ◀── new disruptions ─────┘
```

- `push-worker/` is a Cloudflare Worker. It bundles the app's `app/src/disruptions/evaluate.ts` and `profile.ts`, so the server and the phone make the same decision (same window, severities, per-line dedupe, London time).
- **Data held per phone:** Expo push token; for each enabled alert its line ids, days, 30-min slots, alert level; dedupe state. **No** station names, journeys, card numbers or names. A phone that deletes the app is removed automatically (Expo `DeviceNotRegistered`).
- **App side** (`app/src/disruptions/push-register.ts`): registers on alert save, on every app foreground (throttled to changes or every 12 h) and on background wakes. While registered, the phone's own check stays quiet to avoid duplicates; if registration fails the phone check takes over again. Until `app/src/config/push.ts` is filled in, everything behaves exactly as without push.
- `GET /health` returns the last cron run (`{at, ok, devices, checked, sent, removed}`), handy for a freshness alarm.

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

### 3. Cloudflare (free account)
```bash
cd push-worker && npm install
npx wrangler login
npx wrangler kv namespace create ALERTS      # paste the id into wrangler.toml
npx wrangler secret put APP_KEY              # optional: any random string; put the same in app/src/config/push.ts
npx wrangler secret put TFL_APP_KEY          # optional: same key the collector uses
npx wrangler deploy                          # prints https://tfl-delay-repay-push.<account>.workers.dev
curl https://tfl-delay-repay-push.<account>.workers.dev/health   # {} until the first cron run, then a run summary
```
Local test of the cron: `npx wrangler dev --test-scheduled`, then `curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"`.

### 4. App config
Fill in `app/src/config/push.ts`: `PUSH_API_URL` (step 3), `PUSH_APP_KEY` (if set), `EAS_PROJECT_ID` (step 2). Commit, merge, TestFlight.

### 5. Check on the phone
1. Open Delay alerts: the footnote should say alerts are sent from the server.
2. `/health` shows `devices: 1`.
3. Make a test alert for a line that is disrupted right now, covering the current time; within 5 minutes a push arrives with the app closed. Tapping it opens the Status Board.

## Not done / later
- The collector is unchanged. The Worker polls TfL itself (1 request per 5 min, only when someone is in a window), so the VM needs no public endpoint.
- `APP_KEY` only stops casual misuse (it ships in the app). Fine for personal use; a public launch needs App Attest or similar, and the GDPR work (the Worker holds commute times against a push token).
- No freshness alarm on `/health` yet.
