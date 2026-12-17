# New tab layout: Home, Journeys, Money, More (feature/tab-layout)

**For Nano to review before merge. Do not merge straight to main (main ships to TestFlight).**

Branch: `feature/tab-layout`, one commit on top of `feature/smart-alerts` (6055143).
Wireframes: https://claude.ai/artifact/Qy97eEtXQZsvePB8sV7seP ("Proposed" row).

## What changed
The bottom bar goes from eight tabs (Home, Journeys, Refunds, Stats, Log, Alerts, About, + Rail) to four:

| Tab | What it shows |
|---|---|
| Home | Unchanged. Luke wants it called "Home", not "Today". |
| Journeys | Unchanged. |
| Money | The old Refunds screen, retitled "Money". |
| More | New list screen (`MoreScreen.tsx`): Delay alerts, Line status board, Rail journeys (only when FEATURE_RAIL is on), Stats, About and FAQ, Diagnostics (the old Log). |

Details:
- No screen's content changed. Only how each screen is reached.
- Stats, About, Diagnostics and Rail get a "‹ More" back row (they had no back control). Delay alerts already had "‹ Back", which now returns to More, not Home.
- The line status board can be opened from the Home strip, from More, or from a delay-alert notification. It closes back to the tab it came from, and that tab stays lit while it is open.
- Tapping a lit tab again returns to its top screen (for example, the More list).
- Copy: the RefreshSheet manual-mode bar said "recorded in the Log tab". It now says "recorded in More › Diagnostics".

Files: `app/App.tsx`, `app/src/screens/MoreScreen.tsx` (new), `app/src/screens/RefundsScreen.tsx` (title only), `app/src/journeys/RefreshSheet.tsx` (one string).

## Why it sits on feature/smart-alerts
smart-alerts changes App.tsx (alerts wiring, notification tap opens the status board) and the Delay alerts screen. Branching from it avoids an App.tsx conflict. **Merge order: smart-alerts first, then this branch.** If smart-alerts is dropped, this commit needs rebasing onto main and the `enabledLineIds` / notification-tap lines in App.tsx resolving by hand.

## Fit with the other open work (checked locally)
- `feature/stale-refunds` (RefundsScreen staleness flags): merges into this branch with no conflicts.
- `fix/refunds-reload` patch (removes the Refunds Reload button): applies cleanly on top of both.
- With all three combined, jest is 229/229 passing.

## Checks
- `tsc --noEmit`: 13 errors before and after this change, all pre-existing, none in the changed files.
- With stale-refunds merged in, tsc shows 2 more errors. They come from stale-refunds, not this branch: `refund-staleness.ts` lines 34–35 import with a `.ts` extension (TS5097). Worth fixing on that branch.
- jest: 15 suites, 229 tests pass.
- Not run on a device yet.

## Device check (5 minutes)
1. The bottom bar shows exactly Home, Journeys, Money, More on one line each.
2. Money shows "Money" with received refunds and claims waiting on TfL.
3. More lists each item. Open each one, then go back to More.
4. Home › your-lines strip › board › close returns to Home. More › Line status board › close returns to More.
5. Claim flow from Home and from Journeys still hides the tab bar.

## Not in this change (proposed in the wireframes, separate pieces of work)
- Home as a deadline-sorted to-do list across delay and overcharge.
- Money's summary row (Received / Waiting / Missed) and the "confirm refunds found on your statement" queue that would replace the refund pop-ups.
- The journey verdict screen (minutes over threshold, low-confidence wording).
- Diagnostics off by default. It is still always on; only its place in the app moved.
