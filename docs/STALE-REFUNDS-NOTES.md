# Stale refund flags (Refunds tab)

Branch: `feature/stale-refunds` (off main `cb6464d`). Requested by Luke, 17 Dec 2026:
the Refunds tab should show which claims are not going to be paid, based on
how long they've been waiting.

## Why

TfL's refund-history page says "application submitted" until money lands, and
TfL sends rejections by email, so the page often never changes after a
rejection. Before this change the tab listed every such claim under
"Awaiting payment" forever, and it hid claims TfL had marked rejected.

## What the user sees

- The total card gains a line: "N awaiting payment · M probably not coming".
- **Awaiting payment**: each claim has a coloured badge and a hint line:
  - *In review* (grey), up to 14 days: "TfL takes up to 10 working days"
  - *Overdue* (amber), 15 to 28 days: "check your email for a decision"
  - *Payment overdue* (amber), approved but no credit after 14 days
- **Probably not coming** (red): *Likely rejected* (29+ days, no credit) and
  *Rejected* (TfL or the user recorded it), with the appeal number and the
  fares at stake.
- A claim whose credit is already on the statement is dropped from both lists
  (it counts in Received). Previously it could sit under "Awaiting" as well.

## The rule (`src/journeys/refund-staleness.ts`, pure, node-tested)

Sources for the timeline: tfl.gov.uk Tube and DLR delays page ("may take up to
10 working days for us to review your claim") and MoneySavingExpert (refunds
"within seven days at the most" once approved).

The refund-history page shows no submission date, so the wait is estimated
from the best lower bound on when the claim was filed:

1. In-app claim `claimedAt` for the matched journey: exact, used outright.
2. `first_seen_at`: the first refresh that saw the application (new column).
3. Journey date + 7 days' slack (claims can be filed up to 28 days after
   travel; Luke usually claims within days).

The longest wait from 2 and 3 is used, so legacy rows (whose first_seen_at is
backfilled from the last refresh) are still caught via the journey date.

Before flagging, it looks for proof of payment: a statement credit that
`resolveRefundJourney` ties to the same journey, or an in-app claim marked paid.
Ambiguous same-fare credits don't count ("no data beats dodgy data").

Thresholds are constants at the top of the module (`REVIEW_DAYS = 14`,
`LIKELY_REJECTED_DAYS = 28`, `JOURNEY_SLACK_DAYS = 7`).

## Schema change

`refund_applications.first_seen_at TEXT`, added by
`migrateRefundAppFirstSeenColumn` (PRAGMA-guarded, idempotent, runs from
`ensureRefundApplicationSchema`). Set on insert only; the ON CONFLICT update
leaves it alone. Legacy rows are backfilled from `imported_at`. Checked against
a real SQLite db (legacy table, double migration, insert + conflict update).

## Checks

- `node --experimental-strip-types src/journeys/test-refund-staleness.ts`: 9 pass
- refund-history (28) and refund-match (15) node tests, and jest
  `refunds.test.ts` (20), still pass.
- `tsc`: 15 errors vs 13 on main. The 2 new ones are TS5097 on the `.ts`
  import extensions, the same pattern `home-stats.ts`, `stats.ts` and the rail
  prefill modules already use so they can run under plain node; Metro is fine
  with it.

## Needs a device check

Open Refunds after a refresh and confirm the badges and sections look right
with real data, especially that old "submitted" claims land under
"Probably not coming".
