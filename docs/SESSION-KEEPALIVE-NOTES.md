# Session keep-alive: notes for review (TfL-45)

Branch: `feature/session-keepalive` (cut from `feature/batch-claim`, so it includes that work too).
Not merged; nothing has gone to TestFlight.

## The problem
TfL's contactless site signs you out after a period of inactivity, so opening a claim or refresh
often means signing in again.

## What this does
While the app is on screen, every **10 minutes** a hidden 1×1 WebView loads
`https://contactless.tfl.gov.uk/Dashboard`. That request carries the session cookie that is
already in the shared WebView cookie store, so TfL sees activity and keeps the session going.
Then the WebView is unmounted.

- **No credentials are stored, read or typed.** No script is injected into the ping page, no
  `onMessage` handler is attached, and navigation outside `*.tfl.gov.uk` is refused.
- If a ping lands on the sign-in page it records "signed out" and stops pinging. It never tries
  to sign in. Pinging resumes when a TfL screen closes (the user may have signed in there) or the
  app comes back to the front.
- If TfL's sign-in host bounces the ping and comes straight back signed in (silent SSO renewal,
  no user input), that is logged as "renewed".
- **Paused while any TfL screen is open** (refresh sheet, single claim, batch claim, overcharge).
  Those screens keep the session busy themselves, and a parallel navigation could disturb
  server-side state such as the selected card.
- **Foreground only.** iOS suspends the app in the background. On returning to the front it
  checks straight away, which tells us whether the session survived the time away.

## Measuring how long we can extend it
Every ping writes a `keepalive` line to the Log tab, for example:

    keepalive  still signed in; session alive 40 min so far (longest 40 min)
    keepalive  signed out; session lasted at least 70 min over 8 ping(s), 1 silent renewal(s);
               last confirmed alive 9 min before this check (longest 70 min)

A small tracker (`sessionKeepAlive` in the meta table) survives restarts, so "longest" builds
up over days. "Alive since" means the first ping that found the session alive, not the actual
sign-in time.

**Device test:** sign in once, then use the app normally for a day (open it every so often,
leave it open on screen for a stretch). Share the Log tab. That answers:
1. Does pinging keep the session past TfL's normal idle timeout? (Session lasts well beyond ~20 min.)
2. Is there a hard maximum regardless of activity? (Sessions end at a similar length each time.)
3. Does it survive time in the background? (The foreground check after a gap.)

Tuning knobs, all in `app/src/session/keepalive.ts`: `KEEPALIVE_ENABLED` (off switch),
`PING_INTERVAL_MS`, `KEEPALIVE_URL`, `PING_SETTLE_MS`.

## Files
- `app/src/session/keepalive.ts`: pure logic (URL classification, schedule, tracker). No runtime imports.
- `app/src/session/KeepAlive.tsx`: the hidden WebView host. Wired in `App.tsx` with `tflScreenOpen`.
- `app/src/session/test-keepalive.ts`: 45 assertions, all pass
  (`node --experimental-strip-types src/session/test-keepalive.ts`).

## Checks run
- tsc: same 13 pre-existing errors as `main`, none in new code.
- jest: 172 pass; the same pre-existing `push-slots` suite load failure.
- Not run: anything on a device or against the real TfL site.

## Things to look at in review
- Load on TfL: about 6 requests an hour while the app is on screen, none in the background.
- `onHttpError` / `onError` count as "inconclusive", which doesn't stop pinging.
- Whether Dashboard is the right ping page; MyCards was avoided because the claim flow keys off it.
- If TfL turns out to have a hard session cap, the keep-alive can't beat it. Then the fix is
  making sign-in quicker (e.g. letting iOS Keychain autofill the TfL login form), not longer sessions.
