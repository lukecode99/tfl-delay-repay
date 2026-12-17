# notify-service: shared push notifications for Luke's apps

One Cloudflare Worker + one D1 database that sends push notifications for several apps (TfL Delay Repay now, Gluten Safe next). **£0 until there are thousands of users, and no card is needed** (Workers free plan: 100,000 requests/day; D1 free: 5M rows read, 100,000 rows written a day; Expo push: free). The first paid step is Workers Paid at $5/month. Options considered: https://claude.ai/artifact/RZnJMMewBz2FahRM4QRE9x

It lives in the TfL repo for now because the TfL watcher reuses the app's own alert code (`app/src/disruptions/evaluate.ts`). It can move to its own repo later; the TfL watcher would then import a copied or packaged `evaluate.ts`.

## API

| Call | Who | Auth |
|---|---|---|
| `PUT /v1/<app>/devices/<installId>` `{token, topics?, …app rules}` | the phone | `x-app-key: <registerKey>` (ships in the app; stops casual misuse only) |
| `DELETE /v1/<app>/devices/<installId>` | the phone | same |
| `POST /v1/<app>/send` `{topic \| to: [installId…], title, body, data?}` | another backend | `authorization: Bearer <sendKey>` (server secret) |
| `GET /health` | you, a monitor | none; last cron run per app |
| cron `*/5 * * * *` | Cloudflare | each app's watcher |

- `token` is an Expo push token. `installId` is a random id the app makes once (16–64 of `A-Za-z0-9_-`).
- Phones that Expo reports as `DeviceNotRegistered` are deleted automatically.
- Each app's data is separate. TfL rules hold line ids, days, 30-min slots and alert level only: no stations or journeys.

## Adding an app (e.g. Gluten Safe)

1. `src/apps/index.ts`: add `'gluten-safe': topicsOnlyApp('gluten-safe')` (already there), or a full module with `parseRules` and a `watch` job if the service should check something on a schedule.
2. Add its keys to the `APPS` secret (below).
3. In the app: get an Expo push token for **that app's** Expo project, `PUT /v1/gluten-safe/devices/<installId>` with `{token, topics: ["recalls"]}`.
4. To notify: `POST /v1/gluten-safe/send` with `{topic: "recalls", title, body}` and the send key, from wherever the event happens (a script, another Worker, an admin page).

## Deploy

```bash
cd notify-service && npm install
npx wrangler login
npx wrangler d1 create notify                 # paste database_id into wrangler.toml
npm run migrate                               # creates the tables
npx wrangler secret put APPS                  # paste one line of JSON, e.g.
#   {"tfl":{"registerKey":"<random>","sendKey":"<random>"},"gluten-safe":{"sendKey":"<random>"}}
#   optional per app: "expoAccessToken" if Expo "enhanced push security" is on
npx wrangler secret put TFL_APP_KEY           # optional: same TfL key the collector uses
npx wrangler deploy                           # prints https://notify-service.<account>.workers.dev
curl https://notify-service.<account>.workers.dev/health
```
Make random keys with `openssl rand -hex 24`.

Local run: put the `APPS` JSON in `.dev.vars` (`APPS={...}`), `npx wrangler d1 migrations apply notify --local`, `npm run dev`, then `curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"`.

## Limits worth knowing

- Free-plan ceilings, roughly: ~10,000 TfL users (writes: ~8 a user a day) before $5/month. Going over a free daily limit makes D1 refuse queries until 00:00 UTC; it does not bill you. `/health` would show failing runs.
- Expo: 600 notifications/s per project; up to 100 per request (batched here).
- `registerKey` is in the app binary, so anyone determined can register junk devices. Fine at this scale; before a public launch add App Attest/DeviceCheck.
