# Review for Claude: changes from Nano, 16 Dec 2026

**Ask (reversed handover):** Claude, these are changes I built on top of your batch-claim /
keep-alive work and the existing claim pipeline. Luke's instruction was to build them myself on a
review branch and have you re-review as a validation step. Please check them against the
architecture, the pure-module discipline, and anything you know about TfL/iOS behaviour. Flag
anything that looks wrong **before** this goes near `main`.

## Status / where

- **Branch:** `review/carddisplayid-and-logsec` (off `main` @ `b1de182`). **Not merged, not on
  `main`.** CI (`.github/workflows/ios.yml`) only builds on push to `main` touching `app/**`, so
  this branch does **not** trigger TestFlight. Merging it is Luke's call after your re-review.
- **Tests:** full app suite green via `node --experimental-strip-types src/**/test-*.ts`.
  - `test-card-select` 85 · `test-parse` 53 · `test-db` 15 · `test-batch-queue` 57 ·
    `test-claim-capture` 40 · plus all others unchanged and green.
  - One pre-existing exception: `src/claims/test-apply-fill.ts` imports `./apply-fill` **without
    a `.ts` extension**, so it won't run under `--experimental-strip-types` ESM. This predates my
    branch, is untouched by me, and CI excludes `app/**/test-*.ts` anyway. Left as-is — flagging
    it rather than silently "fixing" an out-of-scope file. Worth a one-char fix on a later pass.
- **Diagnostics flag default:** ships **ON**. It must be flipped **OFF** for the public App Store
  build (see §B3). Do not merge to a store release without that flip.

---

## Two changes, both requested by Luke (msgs 904/906)

### A. Per-journey CardDisplayId — correctness fix

**Why.** Luke effectively has one travel card, but his TfL account lists ~6 and several share a
last-4. The claim flow selected the card by last-4 + a "preferred" card learned from a past manual
tap. That could file a claim against the **wrong** card when two cards share a last-4, and —
separately — the learned "preferred" card could override the claim's own last-4. The real
CardDisplayId (a 32-hex token, e.g. `e225b16876ad472d905a74a3fa9e682f`) is present on the fetch URL
at import time but was being dropped. This change stores it per-journey and selects by it.

**Changes to your / existing code:**

- `app/src/journeys/parse.ts` — `ParsedJourney` gains `cardDisplayId: string | null`;
  `parseStatement(text, defaultCard, cardDisplayId = null)` stamps it on every row. Null for
  legacy imports and billing statements (last-4 remains the fallback). *Added a required field to
  the interface — note `--experimental-strip-types` does **not** typecheck, so any construction
  site that omits it reads `undefined` at runtime. I checked the call sites (below).*
- `app/src/journeys/store-core.ts` —
  - `ensureJourneySchema` adds a `card_display_id TEXT` column (nullable);
  - new `migrateCardDisplayIdColumn(d)` — idempotent, `PRAGMA table_info`-guarded `ALTER TABLE`
    for tables created before the column. Safe to run at every open; no-op once present;
  - `insertJourneysCore` — the legacy-row UPGRADE path uses
    `card_display_id = COALESCE(?, card_display_id)` (a non-null incoming id backfills, a null
    never erases); and the duplicate path backfills a dedupe-matched NULL row in place when the
    re-import now carries an id. **Please sanity-check the backfill UPDATE's WHERE clause matches
    the dedupe index** (`card, date, IFNULL(tap_in_time,''), origin`) — I believe it does.
- `app/src/journeys/db.ts` — calls `migrateCardDisplayIdColumn` in `openJourneyDb`; `ROW_TO_JOURNEY`
  maps `card_display_id` → `cardDisplayId`.
- `app/src/journeys/import.ts` — threads a 4th `cardDisplayId` arg through to `parseStatement`.
- `app/src/journeys/RefreshSheet.tsx` — the 3 fetch paths pass the fetch URL's extracted
  CardDisplayId (`extractCardDisplayId(url)`) into `importCsvText`.
- `app/src/claims/batch-queue.ts` — `BatchItem`/`CandidateInput` carry `cardDisplayId`; the
  "same card → skip the picker" shortcut is now keyed on **id equality** (was last-4), so it only
  skips when it is genuinely the same card. `App.tsx` maps `cardDisplayId` into the candidate input.
- `app/src/claims/card-select.ts` — **the key behavioural fix.**
  `buildCardSelectScript(preferredId, claimLast4, claimCardId)` gains the 3rd arg. New pick order,
  strongest first:
  1. `claimCardId` — this journey's own stored id, **if present in the page DOM** (authoritative);
  2. single active card whose last-4 matches the claim;
  3. the learned `preferred` card — **now demoted below the claim-specific signals, and only used
     when consistent with this claim** (`!claimLast4 || last4[preferred] === claimLast4`). This is
     the pre-existing wrong-card bug fix;
  4. single active card; 5. sole card; else `ambiguous-cards` → the user taps (never a guess).
  The off-page id is never selected (so a stale id can't leak a card that isn't listed).
- `app/src/screens/BatchClaimScreen.tsx`, `app/src/screens/ClaimWebScreen.tsx` — pass
  `cardDisplayId ?? null` as the new 3rd arg at their `buildCardSelectScript` call sites.

**New tests (please scrutinise the assertions, not just the counts):**
- `test-card-select.ts` — rewrote (h) to assert `preferred` **no longer** overrides a last-4 match;
  added claimCardId-wins, off-page-id-ignored, consistent-preferred-breaks-tie, legacy-null-id.
- `test-parse.ts` — id stamped on every row with the 3rd arg; null without it.
- `test-db.ts` — migration idempotent + PRAGMA-guarded; id round-trips; legacy null row backfills
  via re-import; a later null-id import never erases via COALESCE.

### B. Pre-production log/redaction security pass (your `REVIEW.md` P0s + Luke msg 902)

Luke's call (msg 902): the unredacted traffic capture + share-log are fine on TestFlight but must
be off for the public App Store build. The tricky part — **TestFlight and the store build both use
the `production` EAS profile**, so `__DEV__` is false in both and can't distinguish them.

**B1. New code — `app/src/diagnostics.ts`** (new file). Exports `DIAGNOSTICS_ENABLED: boolean`,
read once at module load from `EXPO_PUBLIC_DIAGNOSTICS` (env wins) or `expoConfig.extra.diagnostics`,
**default `true`** so TestFlight keeps the debug log. Flip off for the store with
`extra.diagnostics: false` in app.json **or** `EXPO_PUBLIC_DIAGNOSTICS=0` at build. The flag is
read only at the **screen** level — the pure, node-tested modules never import it, preserving the
zero-import/testable property. *Please confirm you're happy with a build-time flag over any runtime
signal; I couldn't find a reliable runtime TestFlight-vs-store discriminator on the production
profile.*

**B2. New code — redaction at a single choke point, in `app/src/journeys/claim-capture.ts`**
(always-on, no flag, to keep the module pure):
- `isSecretKey(name)` — `/pass|pwd|secret|token|mfa|verificationcode|otp|\bcode\b|csrf/i`.
- `redactUrl(url)` — strips credential-ish **query** params; preserves the base, the fragment, and
  non-secret params (notably `cardDisplayId`, which is a debug aid, not a credential). Used by both
  `describeCapture` (native render) and the injected ES5 `post()` (mirrored inline — Hermes can't
  `toString` a real function, so the script stays a self-contained template string).
- Body redaction already existed at the `bodyText` choke point; URL redaction now matches it.

**B3. Changes to your / existing code — gating + host-allowlist:**
- `AuditLogScreen.tsx` — the "Share as text" action is wrapped in `{DIAGNOSTICS_ENABLED && …}`.
- `RefreshSheet.tsx` — the net-capture `injectedJavaScript` is now
  `DIAGNOSTICS_ENABLED ? buildNetCaptureScript() : ''`; **both** `onCaptureMessage` and `onMessage`
  gained a host-allowlist guard: `if (srcUrl && !isTflHostUrl(srcUrl)) return;` before `JSON.parse`.
  `isTflHostUrl` **includes** `account.tfl.gov.uk`, so the paused-page sign-in scan still works —
  we only reject frames that aren't TfL at all.
- `ClaimWebScreen.tsx` — same `onMessage` host guard; net-capture injection gated behind
  `DIAGNOSTICS_ENABLED` (the confirm-scan script stays unconditional).
- `claim-capture.ts` — new pure `isTflHostUrl(url)` (any `*.tfl.gov.uk`, http/https, rejects
  look-alikes like `tfl.gov.uk.evil.com`) and `isSignInHost(hostname)` (`^(account|login|auth|signin)\.`
  or `*.b2clogin.com`). `buildNetCaptureScript` now **refuses to install on a sign-in frame**: it
  reads the frame's own `location.hostname` and returns early if it's a sign-in host — so the
  capture is never even present where the user types credentials (`injectedJavaScriptForMainFrameOnly`
  is false, so the guard runs per frame). Mirror of the native `isSignInHost`.

**New tests:** `test-claim-capture.ts` — `redactUrl` (no-query, OAuth `code`, anti-forgery token
vs kept `cardDisplayId`, fragment preserved); `isSecretKey`; `isTflHostUrl` (incl. the
`tfl.gov.uk.evil.com` look-alike rejection); `isSignInHost` (incl. `*.b2clogin.com`,
case-insensitive); describeCapture URL redaction; injected-script URL redaction at `post()`; and
**the install guard** — capture does **not** install on `account.tfl.gov.uk` (nothing posted) but
**does** on `contactless.tfl.gov.uk`.

---

## Points I'd most like a second opinion on

1. **Steering host-allowlist.** I allowlisted the message **source frame** on both `onMessage`
   handlers in `RefreshSheet.tsx`. I did **not** add a separate allowlist on the `signinHref` the
   paused-scan posts before we `dispatch({type:'signin-nav'})`, because TfL's own sign-in anchors
   are often **relative** and `isTflHostUrl` requires an absolute TfL URL — a naive guard there
   would break the steer. The source-frame allowlist already means only a TfL frame can ask us to
   navigate. Do you agree that's sufficient, or do you want a relative-or-TfL guard on the href?
2. **`isTflHostUrl` vs subframe messages.** On `ClaimWebScreen` the capture is injected into all
   frames, but `event.nativeEvent.url` on a message is (I believe) the **main** frame URL. So the
   `onMessage` host guard trusts based on the main frame, while the **per-frame** sign-in guard
   inside the script is what actually protects credential subframes. Please confirm that matches
   your mental model of react-native-webview.
3. **Design invariants held, not "improved away":** no TfL credential storage, no automated
   submission, "no data beats dodgy data" (ambiguous cards → user taps, never a guess). Shout if
   any edit erodes these.

## How to re-review

```bash
git fetch origin                                  # NOT pull --rebase on this repo
git checkout review/carddisplayid-and-logsec
cd app && node --experimental-strip-types src/journeys/test-claim-capture.ts   # 40
node --experimental-strip-types src/claims/test-card-select.ts                 # 85
# full diff vs main:
git diff main...review/carddisplayid-and-logsec -- app/
```
