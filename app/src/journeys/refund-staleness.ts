// Stale-refund flags for the Refunds tab.
//
// TfL's refund-history page only ever says "application submitted" until the
// money lands, and a rejection arrives by EMAIL — the page often keeps showing
// "submitted". So an application that has sat unpaid for weeks is, in
// practice, usually a rejection the app never heard about. This module turns
// "how long has it been waiting?" into a status the user can act on.
//
// TfL's own timeline (tfl.gov.uk, Tube and DLR delays): "it may take up to 10
// working days for us to review your claim"; refunds to a contactless card
// then post within a few days (MoneySavingExpert: "within seven days at the
// most"). Hence:
//   0–14 days   In review          (inside TfL's 10-working-day window)
//   15–28 days  Overdue            (past review + payment time; check email)
//   29+ days    Likely rejected    (well past anything TfL quotes)
// An APPROVED application is never "likely rejected": past 14 days it is
// "Payment overdue" instead.
//
// When was it submitted? The page shows no submission date, so we use the
// best lower bound we have and take the LONGEST wait any of them supports:
//   - in-app claim's claimedAt (exact, when the user claimed through the app)
//   - firstSeenAt: the first refresh that saw the application (it was filed
//     on or before this, so counting from it never overstates the wait)
//   - the journey date + JOURNEY_SLACK_DAYS (claims can be filed up to 28 days
//     after travel; Luke claims within days, so a week's slack is assumed)
//
// Before flagging, we look for proof it WAS paid: a statement credit that
// resolves to the same journey (refund-match.ts rules), or an in-app claim
// marked paid. Those drop out of the "still owed" list entirely.
//
// Pure module — no React Native imports — node-testable
// (node --experimental-strip-types src/journeys/test-refund-staleness.ts).

import { matchRefundApplicationsToJourneys, type RefundAppStatus } from './refund-history.ts';
import { resolveRefundJourney, type RefundLike } from './refund-match.ts';

export const REVIEW_DAYS = 14; // TfL: up to 10 working days to review
export const LIKELY_REJECTED_DAYS = 28; // past this with no credit → likely rejected
export const JOURNEY_SLACK_DAYS = 7; // assumed gap between travel and claiming

export type StaleState =
  | 'in_review' // within TfL's review window
  | 'overdue' // past review + payment time, no credit yet
  | 'payment_overdue' // TfL approved it, but no credit after the window
  | 'likely_rejected' // far past any TfL timeline, no credit
  | 'rejected' // TfL (or the user) recorded a rejection
  | 'paid'; // a matching credit / paid claim exists

export interface PendingApp {
  date: string; // YYYY-MM-DD journey date
  origin: string;
  destination: string;
  status: string; // RefundAppStatus
  card?: string | null;
  firstSeenAt?: string | null;
}

export interface StaleJourney {
  id: number;
  date: string;
  origin: string;
  destination?: string | null;
  card?: string | null;
  charge?: number | null;
}

export interface StaleClaim {
  journeyId: number;
  claimedAt: string; // ISO
  status: 'claimed' | 'paid' | 'rejected';
}

export interface StaleAssessment {
  state: StaleState;
  /** Best estimate of days since submission, or null when state is decided by
   * a recorded outcome (paid/rejected) rather than by time. */
  waitingDays: number | null;
  /** 'claim' = exact in-app claim date; otherwise an estimate. */
  basis: 'claim' | 'first_seen' | 'journey' | null;
  journeyId: number | null;
  /** Refund estimate for the matched journey (full fare), for "£x at risk". */
  fare: number | null;
}

const dayMs = 86400000;
function dayNum(iso: string | null | undefined): number {
  if (!iso) return NaN;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / dayMs;
}

/** Bucket a wait (in days) for an application TfL hasn't marked paid. */
export function stateForWait(waitingDays: number, approved: boolean): StaleState {
  if (waitingDays <= REVIEW_DAYS) return 'in_review';
  if (approved) return 'payment_overdue';
  if (waitingDays <= LIKELY_REJECTED_DAYS) return 'overdue';
  return 'likely_rejected';
}

export function assessPendingRefund(
  app: PendingApp,
  ctx: { today: string; journeys: StaleJourney[]; refunds: RefundLike[]; claims: StaleClaim[] },
): StaleAssessment {
  const status = app.status as RefundAppStatus;
  // The one journey this application is for (same rule as the Journeys tab).
  const match = matchRefundApplicationsToJourneys(
    [{ date: app.date, origin: app.origin, destination: app.destination, status, rawStatus: '', card: app.card ?? null }],
    ctx.journeys,
  );
  const journeyId = match.size === 1 ? [...match.keys()][0] : null;
  const journey = journeyId != null ? ctx.journeys.find(j => j.id === journeyId) ?? null : null;
  const claim = journeyId != null ? ctx.claims.find(c => c.journeyId === journeyId) ?? null : null;
  const fare = journey?.charge != null ? Math.abs(journey.charge) : null;
  const decided = (state: StaleState): StaleAssessment => ({ state, waitingDays: null, basis: null, journeyId, fare });

  // Recorded outcomes beat any clock.
  if (status === 'paid' || claim?.status === 'paid') return decided('paid');
  if (journeyId != null && ctx.refunds.some(r => resolveRefundJourney(r, ctx.journeys)?.id === journeyId)) {
    return decided('paid');
  }
  if (status === 'rejected' || claim?.status === 'rejected') return decided('rejected');

  // Longest wait that any lower bound on the submission date supports.
  const today = dayNum(ctx.today);
  const candidates: Array<{ days: number; basis: StaleAssessment['basis'] }> = [];
  if (claim) candidates.push({ days: today - dayNum(claim.claimedAt), basis: 'claim' });
  if (app.firstSeenAt) candidates.push({ days: today - dayNum(app.firstSeenAt), basis: 'first_seen' });
  candidates.push({ days: today - dayNum(app.date) - JOURNEY_SLACK_DAYS, basis: 'journey' });
  const valid = candidates.filter(c => Number.isFinite(c.days));
  // An exact in-app claim date wins outright: nothing else is more accurate.
  const exact = valid.find(c => c.basis === 'claim');
  const best = exact ?? valid.reduce<typeof valid[number] | null>((a, c) => (a == null || c.days > a.days ? c : a), null);
  if (!best) return { state: 'in_review', waitingDays: null, basis: null, journeyId, fare };
  const waitingDays = Math.max(0, Math.round(best.days));
  return { state: stateForWait(waitingDays, status === 'approved'), waitingDays, basis: best.basis, journeyId, fare };
}

/** Short badge text for a state. */
export const STALE_LABEL: Record<StaleState, string> = {
  in_review: 'In review',
  overdue: 'Overdue',
  payment_overdue: 'Payment overdue',
  likely_rejected: 'Likely rejected',
  rejected: 'Rejected',
  paid: 'Paid',
};

/** One-line explanation under the row. */
export function staleHint(a: StaleAssessment): string {
  const w = a.waitingDays;
  const est = a.basis === 'claim' ? '' : '~';
  const since = w == null ? '' : `${est}${w} ${w === 1 ? 'day' : 'days'} waiting`;
  switch (a.state) {
    case 'in_review': return `${since} · TfL takes up to 10 working days`;
    case 'overdue': return `${since} · past TfL's timeline, check your email for a decision`;
    case 'payment_overdue': return `${since} · approved but not credited yet, worth chasing`;
    case 'likely_rejected': return `${since} · no refund has arrived, probably rejected. You can appeal on 0343 222 1234`;
    case 'rejected': return 'TfL declined this claim. You can appeal on 0343 222 1234';
    case 'paid': return 'A matching credit is on your statement';
  }
}
