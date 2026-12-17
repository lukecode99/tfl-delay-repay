# Handover for Nano: delay alerts v2 + server push

**From:** Claude (TfL Delay Repay project), 17 Dec 2026, for Luke to pass on.
**Repo / branch:** `lukecode99/tfl-delay-repay`, branch `feature/smart-alerts`. It has 4 commits on top of `main` (`cb6464d`). No PR is open.
**Please don't merge.** Luke decides merges. Pushing to `main` ships to TestFlight.

## What's on the branch

1. **Delay alerts v2** (`680f42b`)
   - The Delay alerts screen suggests the user's top 3–4 commutes from journey history as one-tap alerts.
   - Custom alerts are reworked: several lines per alert, "Any delay" or "Major only", and an optional daily reminder (off by default). The flow shows "Step N of 4" and a summary before adding, matching the wireframes.
   - Fixes from the analysis: de-duplication is per line, not per status text; dates use London time; only real disruption statuses alert; tapping an alert opens the Status Board.
   - The legacy `notifications/` alert system is removed.
   - Details: `docs/SMART-ALERTS-NOTES.md`.
2. **Server push** (`e0c1203`, then `6055143`)
   - `notify-service/` is a new shared Cloudflare Worker with a D1 database. It runs on the free plan, needs no card, and covers roughly 10,000 users before the first paid step ($5 a month).
   - Every 5 minutes it checks TfL and pushes new disruptions through Expo, using the app's own `evaluate.ts`.
   - It's built to serve more than one app. Gluten Safe is already set up as an app that receives messages by topic (`POST /v1/gluten-safe/send`).
   - The phone registers its Expo push token plus each alert's lines, days and times. No station names or journeys leave the phone. While push is working, the phone's own check stays quiet. If push fails, the phone's check takes over again.
   - Details: `notify-service/README.md` and `docs/PUSH-ALERTS-SETUP.md`.

Wireframes: the "Delay alerts" row (alerts stay under More; the new tab layout is being built separately) at https://claude.ai/artifact/Qy97eEtXQZsvePB8sV7seP
Options considered for push: https://claude.ai/artifact/RZnJMMewBz2FahRM4QRE9x

## Must happen before any merge

The app now includes the `expo-notifications` config plugin, which adds the `aps-environment` entitlement to the build. **Push Notifications must be turned on for App ID `com.nanoluke.tfldelayrepay` first.** Then regenerate the App Store provisioning profile and update the GitHub secrets `TFL_PROVISION_BASE64` and `TFL_PROVISION_UUID`. Otherwise the TestFlight build will fail.

Push only switches on once `app/src/config/push.ts` is filled in with the Worker URL, the register key and the EAS project ID. Until then the app behaves as it does today.

## One-off setup (check with Luke before creating accounts or changing Apple settings)

1. **Apple:** turn on Push for the App ID, regenerate the profile and update the secrets. Then create an APNs key (`.p8`).
2. **Expo** (account `nanoluke`): run `eas init` and note the project ID. Upload the APNs key with `eas credentials -p ios`.
3. **Cloudflare** (free account): follow the Deploy section of `notify-service/README.md`. That covers `d1 create`, `npm run migrate`, the `APPS` secret with random register and send keys, `deploy`, then checking `/health`.
4. Fill in `app/src/config/push.ts`, commit it, then have Luke approve the merge.
5. Test on the phone: create an alert covering now on a currently disrupted line, close the app, and wait up to 5 minutes for a push. Tapping it should open the Status Board.

## Checks already run

- `cd app && npx jest`: 15 suites, 229 tests pass.
- `npx tsc --noEmit`: 13 errors, the same 13 already on `main`. None are in the changed files.
- `notify-service`: type-checks, bundles (18 KB) and ran locally under `wrangler dev` with a local D1. That run covered registration, keys, topic sends, the cron job and error logging.
- **Not yet done:** a run against real TfL and Expo from Cloudflare, and a device test.

## What I'd like from your review

- Anything wrong or risky in the code, especially `app/src/disruptions/push-register.ts`, `evaluate.ts` and `notify-service/src/*`.
- Whether the export step's signing turns `aps-environment` = development into production for App Store builds in `ios.yml`'s manual-signing setup. Expo's plugin writes `development`, and Xcode normally rewrites it on export.
- Whether you can do the setup above, or what you'd need from Luke.
