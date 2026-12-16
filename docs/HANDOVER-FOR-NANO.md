# Handover for Nano: changes from Claude, 16 Dec 2026

**Ask:** Nano, please review these changes against the app's architecture and any TfL or iOS
limitations you know of. If you're happy, merge to `main`. That push triggers the TestFlight build.
If anything conflicts with how things really behave on device or at TfL, say so before merging.

## At a glance

| Area | Status | Where |
|---|---|---|
| Batch claiming ("Claim all due") | **Code, ready to review** | branch `feature/batch-claim` |
| TfL session keep-alive | **Code, ready to review** | branch `feature/session-keepalive` (built on top of batch-claim) |
| Code & design review | Findings only, nothing fixed yet | `REVIEW.md` (project files) |
| UX redesign (Home / Journeys / Money / More) | Wireframes only, not built | [Design canvas](https://claude.ai/artifact/Qy97eEtXQZsvePB8sV7seP) |
| Delay alerts | Analysis and proposed fixes only, **no alerts code changed** | [Alerts doc](https://claude.ai/artifact/HiLsX7TfiSCPpp8325BWCb) |

**Merging:** `feature/session-keepalive` contains both code changes and this file (on top of
`7dd5fed`). Merging it alone ships both. Merge `feature/batch-claim` alone if you want batch
claiming without the keep-alive.
Compare: https://github.com/lukecode99/tfl-delay-repay/compare/main...feature/session-keepalive

**Nothing has been run on a device.** Both features drive TfL's signed-in pages, which I can't
reach. Please do the device checks below before or right after the TestFlight build.

---

## 1. Batch claiming (`d613a40`)

**Why:** Luke usually has several delay claims due at once. Each one starts from scratch: card
picker, Apply page, form. Batch claiming queues them and walks through them back to back in one
WebView, using the same TfL session.

**What changed**
- `app/src/claims/batch-queue.ts` (new): a pure state machine for the queue. It handles
  picking, card selection, filling, confirmation, skip, retry, undo, stop and sign-in pause.
  It has no runtime imports and is fully unit-tested.
- `app/src/screens/BatchClaimScreen.tsx` (new). Pick journeys, then claim them one by one, then
  a summary. It reuses the existing `buildCardSelectScript`, `buildApplyPlan` and
  `buildDirectFillScript`.
- `App.tsx`, `HomeScreen.tsx`: a "Claim all due (N)" button next to NEEDS ATTENTION when 2 or
  more claims are due.
- At most 10 per batch, grouped by card, most urgent first. When the next claim is on the same
  card, it goes straight to `Apply?cardDisplayId=` and skips the card picker.

**Design rules kept (brief §8):** the user still solves each captcha and taps Submit. Nothing is
auto-submitted and no credentials are touched. A claim is only recorded after TfL's confirmation
page. The batch screen injects **no network capture**, and its `onMessage` only accepts
`*.tfl.gov.uk` (see review §1.2 and §1.4).

**Tests:** `src/claims/test-batch-queue.ts` has 52 assertions, all passing.

**Please check:**
- `card-select.ts`: a learned or preferred card id **outranks** the last-4 match. On a
  multi-card account the existing **single-claim** screen can therefore pick the wrong card. The
  batch screen avoids this by passing the preferred id only when every chosen claim is on one
  card. The single-claim screen still needs its own fix.
- On device: run 2 or 3 claims. Check the card is right each time, the second claim skips the
  picker, a mid-batch sign-in pauses and resumes, "It didn't go through" doesn't record a claim,
  and Undo removes one.
- Full notes: `docs/BATCH-CLAIM-NOTES.md`.

## 2. TfL session keep-alive (`5855ed0`)

**Why:** Luke's biggest frustration is TfL signing him out quickly, so most claims and refreshes
start with a sign-in.

**What changed**
- `app/src/session/keepalive.ts` (new, pure) and `KeepAlive.tsx` (new). While the app is on
  screen, every 10 minutes a hidden 1×1 WebView loads `contactless.tfl.gov.uk/Dashboard`. That
  carries the existing session cookie, so TfL sees activity. The WebView then unmounts.
- Wired in `App.tsx`. It **pauses while any TfL screen is open** (refresh, claim, batch,
  overcharge), so it can't disturb server-side state such as the selected card.
- No credentials are stored, read or typed. No scripts are injected and no `onMessage` handler is
  attached. Navigation is limited to `*.tfl.gov.uk`. If a check finds the user signed out, it
  logs that and stops checking until they sign in again. It never tries to sign in.
- **Measurement:** each check writes a `keepalive` line to the Log tab ("session alive 70 min so
  far", "signed out; lasted at least 90 min…"). A small tracker keeps the longest session across
  restarts. The goal is to learn TfL's idle timeout and whether there's a hard cap.

**Tests:** `src/session/test-keepalive.ts` has 45 assertions, all passing.

**Please check:** that the Dashboard is a safe page to load repeatedly. The load is about 6
requests an hour, and only while the app is on screen. Check whether TfL is known to cap session
length. `KEEPALIVE_ENABLED` in `keepalive.ts` switches it off. Full notes:
`docs/SESSION-KEEPALIVE-NOTES.md`.

## 3. Code & design review (findings, not fixed)

Done against `7dd5fed` and the design brief. Full detail and the suggested order are in
`REVIEW.md`. The headlines:

- **P0 security, still on `main` and so in current builds:**
  - The Share log action isn't really behind the `__DEV__` gate.
  - Network capture runs in production on screens that include sign-in.
  - Redaction isn't done in one place, so URLs and JSON bodies are left unredacted.
  - `onMessage` trusts any frame, and steering has no host allowlist.
- **P1:**
  - `engine.ts` treats "no disruption recorded" as not eligible. Luke confirmed these journeys
    should be claimable at **low confidence**.
  - Expected journey time is a live "now" query cached for 90 days.
  - `markClaimed` uses INSERT OR REPLACE.
  - The watchdog timer leaks on Continue.
  - **CI runs no tests or tsc before TestFlight.**
- **P2:**
  - Refund rows carry the **payment date** (Luke confirmed), so store `journey_date` too.
  - One source of truth for scheme rules.
  - Validate the ledger before replacing the cache.
  - Collector coverage is global, not per line.
  - Dependency hygiene (no lockfile).

## 4. UX redesign (wireframes only)

**Why:** the review found Home mixed status, stats and actions, and claim deadlines were easy to
miss. The [Design canvas](https://claude.ai/artifact/Qy97eEtXQZsvePB8sV7seP) shows current vs
proposed screens.

- Four tabs: **Home, Journeys, Money, More**. Luke chose "Home" over "Today". Stats, Alerts,
  About and Diagnostics sit under More; Luke wants Stats kept there.
- Home leads with money owed and deadlines ("Needs attention", sorted by days left), with
  "Claim all due" as the main action.
- Clearer claim detail: overage minutes shown ("22 min over a 15 min threshold") and honest
  wording for low confidence.
- Five batch-claim screens. The batch-claim code follows these.

Only the "Claim all due" button is built. The tab and Home redesign is **not** in either branch.

## 5. Delay alerts (proposed, no code changed)

From the [alerts analysis](https://claude.ai/artifact/HiLsX7TfiSCPpp8325BWCb). The live path is
`disruptions/` (PushSlots: on-device Line Status checks on foreground and iOS background fetch).
`notifications/` is an older system that is still registered but unused.

Proposed fixes, in order:
1. De-duplicate per line, not by status text alone. Today two lines with the same status text
   can suppress each other.
2. Share one checking routine between the foreground and background paths.
3. Get the `push-slots` jest suite loading again (it currently fails to load).
4. Make tapping an alert open the Status Board.
5. Skip the reminder when the line has a good service.
6. Remove the old `notifications/` system.
7. Later: move to server push from the collector, so alerts arrive on time rather than whenever
   iOS runs a background fetch. This depends on the GDPR work.

## Checks run on both branches

- `tsc --noEmit`: the same 13 errors as `main`, none in new code.
- jest: 172 pass. The `push-slots` suite still fails to load, as on `main`.
- The node test scripts all pass except `test-apply-fill.ts`, which fails to load on `main` too.
- Not run: device, Metro bundle, signed-in TfL flows.
