# Batch claiming (TfL-44): notes for review

**Branch:** `feature/batch-claim` (from `7dd5fed`). It is not merged, so nothing has gone to TestFlight. Pushing this branch doesn't trigger `ios.yml`, which only runs on `main`.
**Asked for by:** Luke, 16 Dec 2026, after the UX review. Wireframes: https://claude.ai/artifact/Qy97eEtXQZsvePB8sV7seP (bottom row, "Batch claiming").

## What it does

Lets you file several Delay Repay claims in one sitting instead of opening the claim screen once per journey.

1. **Home** shows a **Claim all due (N)** button next to "Needs attention" whenever 2 or more delay claims can be filed.
2. **Pick:** journeys are grouped by card, all ticked by default, most urgent deadline first. The cap is 10 per sitting.
3. **Run:** one WebView stays open for the whole batch. For each journey:
   - Card selection only runs when the card changes. Otherwise the app goes straight to `Apply?cardDisplayId=…`.
   - The Apply form is auto-filled with the existing direct-fill script.
   - The user ticks the reCAPTCHA and presses TfL's own Submit.
   - TfL's confirmation page (existing `claim-confirm-scan`) records the claim and shows **Next claim**.
4. **Summary:** shows submitted / skipped / not started. Anything not submitted stays on Home.

Edge cases handled:
- **Sign-out mid-batch:** the queue pauses and resumes at the same claim after login.
- **Card can't be picked safely:** the user taps the card, and the form still auto-fills.
- **TfL error page:** the error text goes to the log, with **Try again** and **Skip** buttons.
- **Direct-to-Apply refused:** falls back silently to MyCards card selection.
- **"It didn't go through":** un-records the claim and reopens the form.

Not included: overcharge corrections. They use a different TfL form and stay one at a time.

**Design principles (§8) unchanged:** no credentials stored, nothing submitted by the app, and the captcha and Submit are always the user's.

## Files

| File | What |
|---|---|
| `app/src/claims/batch-queue.ts` | **New, pure.** Queue reducer `stepBatch(state, event) → { state, effects }`, plus `batchCandidates()` and `batchSummary()`. Zero runtime imports. |
| `app/src/claims/test-batch-queue.ts` | **New.** 52 assertions covering state *and effects* (which navigate/inject/record each event triggers). Also checks the URL predicates agree with `card-select.ts`. |
| `app/src/screens/BatchClaimScreen.tsx` | **New.** Pick → run → summary. It only interprets effects against the WebView and the claims table. |
| `app/App.tsx` | Builds the candidate list, renders `BatchClaimScreen` when open, and hides the tab bar while it's open. |
| `app/src/screens/HomeScreen.tsx` | Adds the **Claim all due (N)** button (optional props `batchCount`, `onClaimAll`). |

The existing single-claim `ClaimWebScreen` is untouched.

## Why it's shaped this way

- **Effects come out of the reducer.** This is review §4.3 applied to new code. The reducer-vs-wiring gap from brief §5 is covered by tests like "MyCards in `loading` → inject card-select exactly once", "Apply reload while `filling` → no refill over the user's edits", and "second confirmation → no double record".
- **Injections only run from `onLoadEnd` events.** Same reason as TfL-30: iOS drops injections issued at nav-commit time.
- **`onMessage` ignores anything not from `*.tfl.gov.uk`** (review §1.4).
- **No net-capture script in batch mode** (review §1.2). Only the confirmation scan is injected.
- **The preferred card id is only passed to card-select when the whole batch is on one card.** In `card-select.ts`, a preferred id that's present on the page wins *before* the last-4 match. In a mixed-card batch that would file every claim against the same card. With several cards, the last-4 decides, or the user taps.
  - ⚠️ **Note:** the same precedence exists in the single-claim screen today. A journey on card B can be steered to the learned card A. Worth a separate fix.
- **Recording claims:** `markClaimed` is `INSERT OR REPLACE` (review §3.2), so the batch only records when no claim row exists. Undo only deletes a row still in `claimed` status.

## Checks run (cloud container, Node 22)

- `node --experimental-strip-types src/claims/test-batch-queue.ts`: **52/52 pass.**
- **`tsc --noEmit`:** 13 errors, the **same 13 as on `main`** before this change (`.ts`-extension imports, `apply-fill.ts:124`, `JourneysScreen.tsx:142`, `RailJourneyEntryScreen.tsx:154`). **None in the new or edited files.**
- **`jest`:** 172 pass. `push-slots.test.ts` still fails to load, the same as on `main`.
- **Other `test-*.ts` scripts:** all pass except `test-apply-fill.ts`, which already crashes on import on `main`.

**Not run:** anything on a device, Expo/Metro bundling, or the signed-in TfL flow (unreachable from here, see brief §2).

## Needs a device test before merging

One real batch of 2–3 claims on the phone, then **Share log** (look for the `batch*` lines). Things to confirm:

1. **After a submit, does `Apply?cardDisplayId=<id>` load the form directly**, or does TfL require re-selecting the card each time?
   - If it bounces to MyCards or the Error page, the reducer already falls back to card selection.
   - Then the shortcut is only a speed-up that never fires, and could be removed.
2. **Does the confirmation scan fire on every claim in the same WebView?** Its `window.__tflClaimConfirmScan` flag is per page load, so it should.
3. **Card selection when the account has several cards with the same last-4** (Luke's cards all end 5006, per `card-select.ts`). Expect `needs-card` and a manual tap.
4. **Sign-out mid-batch** (leave it idle until TfL times out). It should resume at the same claim.
5. **TfL's pace:** does filing ~5 claims back to back trigger any extra challenge? If so, lower `MAX_BATCH`.

## Possible follow-ups (not in this branch)

- A jest component test that mocks `react-native-webview` and asserts injected scripts for a scripted event sequence.
- Fix the preferred-card precedence in `card-select.ts` (see the note above).
- Overcharge corrections as a second queue, once the per-scheme claim model from review §3.3 exists.
