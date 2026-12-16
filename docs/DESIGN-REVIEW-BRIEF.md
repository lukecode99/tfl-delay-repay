# TfL Delay Repay — Design & Implementation Review Brief

> **For the reviewer (Claude):** This document is the context pack for a full design + code
> review of the `lukecode99/tfl-delay-repay` repository. Please review **the design, the code,
> and the implementation**, and call out **opportunities to improve** — architecture,
> correctness, robustness, security, testing, maintainability, and product. Nothing here is
> off-limits to challenge *except* the explicit design principles in §8 (those are deliberate
> ToS/App-Store constraints — if you think one is wrong, say so, but understand the reason first).
>
> This is a personal-use app, built by an AI agent ("Nano") on behalf of the owner (Luke),
> with an implementer agent ("worker") doing much of the RN work. It has been in device-testing
> and iterative bug-fixing for ~5 months. It is **not** yet a public product.

---

## 1. What the app is (objectives)

**One line:** an iOS app that looks at the owner's *real* TfL journeys, flags the ones that are
owed money (delay refunds and max-fare overcharges), and walks the user through claiming them —
without ever holding TfL credentials or auto-submitting a claim.

**Concrete objectives, in priority order:**

1. **Delay Repay detection.** For each journey, decide whether it qualifies for a TfL Service
   Delay Refund (TfL's scheme: a journey delayed ≥15 min on Tube/DLR or ≥30 min on
   Overground/Elizabeth line is refundable, claimable within **28 days**).
2. **Incomplete-journey / max-fare overcharge detection.** When you don't tap out, TfL charges a
   maximum fare. If that max fare is higher than your usual fare on a route you travel regularly,
   it's a disputable overcharge (claim window **8 weeks** — a *different* rule from Delay Repay).
   This is often higher-value than a delay claim (£2–8 vs ~£1.80).
3. **Guided claim filing.** Pre-fill TfL's own claim form inside an in-app WebView; the **user**
   solves the captcha and taps submit. We never submit for them.
4. **Claim lifecycle tracking.** Track each claim through filed → paid/rejected, match refund
   credits that land on later statements back to the originating journey, and surface
   deadlines, totals, and "needs attention" items.
5. **Proactive delay alerts** (later addition): notify the user when a line they regularly use at
   a given time is disrupted *right now*, so they know to note it for a claim.
6. **National Rail Delay Repay** (secondary module, monetisation play): same shape for Avanti West
   Coast + Southern/GTR, since a TfL-only app is commercially marginal (main competitor Reeclaim
   charges £3.99–7.99/mo for the TfL niche).

**Status:** MVP shipped to TestFlight 2026-07-04; continuously iterated since. Latest TestFlight
build is from HEAD `c8712198` (2026-12-15). Still personal-use; public launch is deferred pending
email-OAuth ingest, GDPR work, and the rail module maturing.

---

## 2. The TfL domain context (why the design looks the way it does)

The architecture is shaped almost entirely by hard external constraints. These are the load-bearing facts:

- **TfL has no historical delay API.** There is a live line-status API
  (`api.tfl.gov.uk/Line/Mode/.../Status`) that tells you the state *now*, but nothing that tells
  you whether the Victoria line was delayed at 08:15 last Tuesday. **Consequence:** to have
  *evidence* that a past journey was delayed, we must have been recording line status continuously
  since before that journey. Hence the **collector** (§3.1). The ledger only accrues from the day
  the collector started running — there is no backfill.

- **TfL has no public journey-history API either.** The only machine-readable source of a user's
  own journeys is the **CSV billing/journey statement** you can download from
  `contactless.tfl.gov.uk`. So journeys enter the app as **CSV imports** (share-sheet import, or an
  in-app WebView that signs the user in and fetches the CSV with their own session).

- **TfL's account login is WAF-blocked for all datacentre/cloud IPs.**
  `account.tfl.gov.uk` (Azure AD B2C) returns a 403 "automated security systems" block page to any
  Linode/datacentre IP *before* the login form even renders. **Consequence:** none of the
  signed-in flows can be automated or tested server-side — they can only run **on the user's
  device** (residential IP) inside a WebView, and can only be verified by the user physically
  testing on the phone. The agent cannot reach the authenticated TfL surface at all.

- **The claim form is a classic ASP.NET portal with reCAPTCHA + per-step CSRF.** Submitting a
  Delay Repay claim is: `POST /Card/SelectedCard` (select card, CSRF) → `POST
  /ServiceDelayRefunds/Apply` (form fields: `ModeId`, `StartNlcId`/`FinishNlcId` **as integer NLC
  codes, not names**, `JourneyDate`, time, `DelayLengthString`, CSRF) → `/Captcha` → `POST
  /ValidateCaptcha` (`g-recaptcha-response` + a *second* CSRF). Two per-session CSRF tokens and a
  Google reCAPTCHA mean **a headless POST is impossible** — a WebView where the user taps the
  captcha is structurally required. This is *also* why not auto-submitting isn't just a ToS choice;
  it falls out of the captcha.

- **The overcharge/correction form is a different endpoint** (`/Refunds/ConfirmRefund`, reached via
  `/MyCards` → `/Refunds/CorrectableJourneys` → `/Refunds/ApplyForRefund`) with its own fields, and
  the exit station there is also an **integer NLC code**, not a name.

- **Contactless vs Oyster are different worlds.** Auto-emailed statements exist for **Oyster only**;
  contactless must be CSV-downloaded or pulled via the session. The two have different history
  pages and the flow has to steer to the right one.

- **Statement quirks that bite:** refunds appear in the **Payments** export as a **positive** line,
  **dated to the journey date, not the processing date** (so refund↔journey matching is
  *same-date*, not "N days later"). A user can have the **same card PAN listed multiple times**
  (expired duplicates), and only one of the links carries journeys. CSV date/charge formats differ
  between contactless-web and Oyster-email exports.

---

## 3. Architecture

Two deployable pieces: a **VM-side collector** (evidence) and an **Expo iOS app** (everything the
user sees). They are decoupled; the only contract between them is the ledger JSON shape.

### 3.1 Disruption collector (`collector/`, Node + `node:sqlite`, zero npm deps)

- Polls the TfL line-status API every **5 minutes** and appends one row per line per status to
  `disruptions.db` (SQLite, WAL). **Good-Service rows are stored too**, so "line was fine" is
  distinguishable from "collector wasn't running" (coverage = polls in the window; 0 = no evidence
  either way — we never infer a verdict from absence of data).
- `db.mjs` exposes `wasDisrupted(line, fromISO, toISO) → { disrupted, coverage, statuses }`.
- `export-ledger.mjs` compacts polls into disruption *spans* + coverage *ranges*.
- **Deployment:** currently a NanoClaw scheduled task (`*/5 min`, wakes the agent only after 3
  consecutive failures), DB on the VM, collecting since 2026-07-04. systemd units are also provided.
- **Live feed:** a publisher pushes a rolling-60-day `ledger.json` to a **separate public repo**
  (`lukecode99/tfl-ledger`); the app fetches it live from the raw GitHub URL (~5-min freshness,
  ~13KB gzipped). This replaced an older "bundle the ledger into each build" approach. 60 days =
  2× the 28-day claim window; the collector DB keeps 2 years raw for future trend analysis.

### 3.2 App (`app/`, Expo SDK 54, React 19.1, RN 0.81, react-native-webview 13.15)

Bundle `com.nanoluke.tfldelayrepay`, owner `nanoluke`. Built to TestFlight by
`.github/workflows/ios.yml` (manual signing) on push to `main` touching `app/**`. All state is
local (`expo-sqlite` + AsyncStorage); there is no app backend. Module map:

- **`src/data/`** — bundled datasets + live ledger loader. `stations.json` (470 stations / 19
  lines, zone + coords + serving lines), `fares.json` (Adult PAYG single-fare matrix keyed by zone
  range, sampled from the Single Fare Finder), `ledger-store.ts` (hot-swaps bundled ledger for the
  live GitHub one, client-side 30-min rate-limit).
- **`src/journeys/`** — the CSV/history pipeline and the WebView harvest engine. `parse.ts` (CSV →
  journey rows + refund credits + diagnostic skips), `import.ts` (share-sheet path), `refresh-flow.ts`
  (**the WebView finite-state machine** — see §5), `RefreshSheet.tsx` (the visible harvest sheet),
  `direct-csv.ts` (direct `DownloadBillingCsv` fetch using the on-device session),
  `claim-capture.ts` + `audit-log.ts` (on-device network-capture diagnostics),
  `refund-match.ts`/`refund-history.ts` (match statement refunds back to journeys/claims),
  `incomplete-fare.ts` (overcharge detection), `status-tags.ts` (multi-status tagging + RAG colour),
  `stats.ts`/`home-stats.ts`.
- **`src/eligibility/`** — the verdict engine. `engine.ts`/`assess.ts`/`resolve.ts` combine
  actual-vs-expected journey duration (`planner.ts`, Journey Planner API) with the disruption
  ledger (`ledger.ts`/`ledger-json.ts`) to produce an eligibility verdict + **confidence tier**.
  `deadline.ts` holds `CLAIM_WINDOW_DAYS = 28` (Delay Repay only).
- **`src/claims/`** — claim filing + tracking. `apply-fill.ts`/`prefill.ts` (WebView form
  pre-fill, provably skips submit/button inputs), `card-select.ts`, `nlc-map.ts` (station→NLC),
  `auto-match.ts` (match refunds to filed claims), `db.ts`, `stats.ts`, `reminders.ts`.
- **`src/disruptions/` + `src/notifications/`** — proactive alerts. Background task
  (`expo-task-manager`/`expo-background-fetch`), journey clustering (`cluster.ts` learns the user's
  top journeys by day/time), line inference from the tube graph, local notifications, status board.
- **`src/rail/`** — National Rail module: DR15 eligibility bands, HSP API client, Avanti + Southern
  WebView prefill adapters, ~70 CRS stations, separate `rail_journeys` table.
- **`src/screens/`** — Home (overview + "needs attention"), Journeys (filter chips + RAG stripes),
  ClaimDetail, ClaimWeb / OverchargeWeb / RailClaimWeb (the WebViews), Refunds, Stats, StatusBoard,
  PushSlots/Notifications, Audit log, About, Welcome.

### 3.3 Data model note (important)

A journey can hold **multiple statuses simultaneously** — eligible AND claimed AND rejected are
lifecycle tags, not one exclusive enum. Status is modelled as a set / per-stage timestamps
(`eligible_at`, `claimed_at`, `received_at`, `rejected_at`; `missed` = eligible && >2mo &&
!claimed). Filters match on "has status X"; a journey can appear under several filter chips.

### 3.4 CI / signing

`ios.yml` builds on push to `main` under `app/**`, manual signing, warm-cache ~6 min. A
`concurrency` group (`ios-testflight`, `cancel-in-progress: false`) serialises overlapping runs.
**Known sharp edge:** the workflow run number is **not** the TestFlight build number — Xcode's
export step reads the next free build number off ASC, so they diverge. Build numbers must be read
from the ASC API, never inferred from the run number.

---

## 4. The eligibility model (how a verdict is formed)

- **Delay Repay:** eligible if actual journey duration exceeds expected (Journey Planner) by the
  mode threshold (15 min Tube/DLR, 30 min Overground/Elizabeth), within the 28-day window.
- **Disruption is a *confidence tier*, not a hard veto.** Early designs let "no disruption recorded
  in the ledger" block a claim. That was wrong on two counts: TfL's own status data both *includes*
  non-refundable planned/uncontrollable disruption and *under-declares* real ones. So tap-time
  overage is the only gate; a ledger cross-check raises or lowers **confidence** (high / medium /
  low), and "no disruption recorded" = low-confidence-but-submittable, never blocked.
- **RAG surfacing:** red = med/high-confidence eligible, amber = low-confidence eligible, green =
  no delay, dim = window closed (verdict moot).
- **Overcharge** is a separate verdict path (`incomplete-fare.ts`): no tap-out + a higher-than-usual
  charge against a learned regular route → candidate, 8-week window.

---

## 5. The hardest part: the WebView harvest FSM (`refresh-flow.ts`)

This is where most of the bugs have lived and the area most worth a careful review. Because the
signed-in TfL surface can only be driven on-device and can't be tested by the agent, this is a
**reducer-based finite-state machine** fed `nav`/`loaded` events from the WebView, classifying each
landed page (`isLoginUrl` → `isChallenge` → `isConsentUrl` → `isCaptchaUrl` → `isUnregisteredUrl`
→ Dashboard → journey history) and deciding whether to steer, pause, harvest, or hand control back
to the user.

Design decisions learned the hard way (all now in the code, with tests):

- **Manual-until-handover.** The app injects *nothing* during login/challenge/consent. These are
  **paused states**; the user signs in and solves the captcha themselves, then taps **Continue** to
  hand control back. A cold WebView session has no TfL cookies, so TfL serves the
  unregistered-customer captcha even though the user's own browser (warm cookies) skips it — this is
  expected, not a bug.
- **Bounce detection over more URL patterns.** The original default branch classified anything
  unrecognised as `wrong-page` and answered with a `window.location` steer (capped at
  `MAX_STEERS = 4`). That single decision caused the cookie-wall bug, the captcha bug, and the
  Oyster signed-out bug — steering away from pages the user needed. The fix was *bounce detection*
  (steer once; if still unrecognised, classify `signed-out` and pause), which is URL-independent and
  survives TfL renaming paths.
- **Sign-in-gate un-pause.** A later bug: once latched into `challenge`, the FSM ignored *every*
  subsequent load including the successful post-login Dashboard redirect, freezing the stepper on
  "Sign in". Fix: a sign-in gate un-pauses the instant it lands specifically on the signed-in
  *contactless* Dashboard (scoped tightly so it doesn't false-escape during the B2C OAuth hop).
- **Direct-CSV fetch** (`direct-csv.ts`) runs in-place on the Dashboard: card-id sources tried in
  order (page anchors/options → known ids from the capture log → same-origin fetch of the
  NewStatements HTML mined for `CardDisplayId`), one-shot per refresh, then parks for the user rather
  than steering back into a redirect bounce.

**A recurring lesson that's worth the reviewer internalising:** the tests here are **reducer-level**,
and reducer tests cannot see **wiring** (which component effect triggers an injection, from which
transitions). Several "done" features were dead on the one device path that mattered while 140+
assertions stayed green, because the gap was between the reducer and the component. If you spot a
collected-but-never-read field or a single injection site for something that must fire on several
transitions, that's the smell.

---

## 6. On-device diagnostics (how we debug a surface we can't reach)

Because the agent cannot reach the authenticated TfL surface, almost every fix has come from an
**on-device audit log** (`audit-log.ts` + `claim-capture.ts`): it captures the real network
requests/responses and page markup during a flow, and the user exports it ("Share log") for the
agent to read. This is the single most valuable debugging tool in the project — it ended ~8 days of
selector guesswork on the overcharge form in one paste.

**Security note for review:** there was a ship-blocker here — the capture's body redactor redacted
only the `FormData` branch, so Azure B2C's *string*-body sign-in POST logged `password=` /
`mfaVerificationCode=` in plaintext, despite a file comment claiming passwords were redacted. The
general rule adopted: **redact at one choke point on the serialised output, never per-branch.**
"Share log" is now gated behind `__DEV__` + a wipe. (Owner declined a password rotation — log is
on-device, export is an explicit tap.) **Please audit the redaction path and the capture surface
specifically** — confirm no credential/PII leaves the device anywhere.

---

## 7. Known challenges / open items (candidate review targets)

- **`auto-match.ts` filters `expectedValue != null`** in both loops. Existing rows and overcharge
  claims store `expected_value = NULL` *by design*, so those claims are structurally invisible to
  the matcher. Mitigated by a manual "Record amount received" action, but it recurs. Is the matcher
  the right place to gate on that, or is the data model wrong?
- **Refund↔journey matching** (`refund-match.ts`) ties a refund to a journey by card + amount (full
  or half fare, ±£0.50) in a 21-day window, requiring a **unique** candidate (ambiguous same-fare
  commutes deliberately colour nothing — "no data beats dodgy data"). Is there a better signal?
- **Label-matching fragility:** `parse.ts` recognises refund credits only via
  `/delay.?repay|service.?delay.?refund/i`; TfL's incomplete-journey max-fare refund uses a
  *different* label and lands in the unrecognised-credit bucket. We deliberately do **not** widen the
  regex on a hunch — we read the real string off the device first. Is there a more robust parse
  strategy than label regexes?
- **Claim-window rule applied to the wrong journey type** was a live bug: the 28-day Delay Repay
  window was rendered on overcharge journeys (which are 8 weeks). Are there other places where the
  two schemes' rules are conflated?
- **`markClaimed` is `INSERT OR REPLACE`** — calling it on an already-paid claim resets status and
  wipes `paid_amount`/`resolved_at`. Still open.
- **NLC codes:** prefer reading NLC values off the form's own `<select>` options at fill time over
  shipping a static ~700-row station→NLC table. Is the current approach consistent?
- **Fares dataset** is *sampled* from the Single Fare Finder along radial corridors, not exhaustive
  — overcharge detection leans on it. How much does accuracy matter here and is sampling sound?
- **Metro won't catch a missing hook import** (`useMemo` crash shipped clean, surfaced only as a
  runtime crash on device). Is there lint/CI that should catch this class?
- **Build-number ambiguity** when a card batch lands as N commits (each push builds); the ASC
  baseline moves mid-review.
- **Two agents push to this repo** (Nano's `github-deploy` identity + worker), plus a stale local
  mirror (`tfl-app-work`) that must never be edited — the live deploy repo is always
  `lukecode99/tfl-delay-repay`. Any coordination hardening worth suggesting?
- **Testing seam:** reducer tests pass while wiring is dead (§5). What would a lightweight
  integration/wiring test look like for an un-automatable WebView flow?

---

## 8. Design principles — deliberate, please don't "improve away"

1. **No TfL credential storage, ever.** The app never stores the user's TfL password. Sign-in happens
   in the WebView against TfL directly.
2. **No automated claim submission.** The app pre-fills and the **user** solves the captcha and taps
   submit. This keeps it inside TfL's ToS and App Store §5.2.2 (and the per-step CSRF + reCAPTCHA make
   headless submission impossible anyway).
3. **"No data beats dodgy data."** Never infer a verdict from absent evidence; never mislabel on an
   ambiguous match; keep stale-but-real over invented. Collector stores Good-Service rows so absence
   is visible.
4. **Evidence is first-party.** Delay verdicts come from our own continuously-collected ledger +
   TfL's own Journey Planner, not a third party.
5. **Personal-use scope today.** Public launch (email-OAuth ingest, GDPR, rail breadth) is explicitly
   deferred; don't assume multi-tenant/backend requirements.

---

## 9. What we'd like from the review

1. **Architecture:** is the collector/app split and the live-ledger-via-GitHub feed sound? Any
   structural simplification? Is the eligibility confidence-tier model well-factored?
2. **The WebView FSM (`refresh-flow.ts` + `RefreshSheet.tsx` + `direct-csv.ts`):** correctness and
   robustness of the state machine, the pause/steer/bounce logic, and the reducer↔component wiring
   seam. This is the riskiest code.
3. **Security/privacy:** the on-device capture + redaction path (§6) above all.
4. **Data model:** multi-status tagging, refund matching, the `expectedValue != null` /
   `INSERT OR REPLACE` issues in §7.
5. **Testing:** how to get meaningful coverage of an un-automatable, device-only flow; the
   reducer-tests-miss-wiring gap.
6. **Product:** anything that would make the delay/overcharge detection more accurate or the claim
   flow less fragile, within the §8 constraints.
7. **Anything else you'd flag** — correctness bugs, RN/Expo pitfalls, performance, maintainability.

Please write findings up as a `REVIEW.md` (or inline PR comments) with severity and a concrete
suggested change per item. We'll work through them iteratively, failing-test-first where it applies.
