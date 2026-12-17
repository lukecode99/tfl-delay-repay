// Tests for the stale-refund flags on the Refunds tab.
//   node --experimental-strip-types src/journeys/test-refund-staleness.ts
import { strict as assert } from 'node:assert';
import { assessPendingRefund, stateForWait, staleHint, type PendingApp, type StaleJourney } from './refund-staleness.ts';

let n = 0;
const test = (name: string, fn: () => void) => { fn(); n++; console.log(`  ok ${name}`); };

const TODAY = '2026-12-17';
const J: StaleJourney[] = [
  { id: 1, date: '2026-12-10', origin: 'White City', destination: 'Northolt', card: '5006', charge: 2.9 },
  { id: 2, date: '2026-11-25', origin: 'White City', destination: 'Northolt', card: '5006', charge: 2.9 },
  { id: 3, date: '2026-11-01', origin: 'Bank', destination: 'Stratford', card: '5006', charge: 3.4 },
];
const app = (over: Partial<PendingApp>): PendingApp => ({
  date: '2026-12-10', origin: 'White City', destination: 'Northolt', status: 'submitted', card: '5006', firstSeenAt: null, ...over,
});
const ctx = (o: Partial<Parameters<typeof assessPendingRefund>[1]> = {}) => ({ today: TODAY, journeys: J, refunds: [], claims: [], ...o });

test('bucket boundaries', () => {
  assert.equal(stateForWait(0, false), 'in_review');
  assert.equal(stateForWait(14, false), 'in_review');
  assert.equal(stateForWait(15, false), 'overdue');
  assert.equal(stateForWait(28, false), 'overdue');
  assert.equal(stateForWait(29, false), 'likely_rejected');
  assert.equal(stateForWait(60, true), 'payment_overdue');
});

test('recent application is in review', () => {
  const a = assessPendingRefund(app({ firstSeenAt: '2026-12-12T10:00:00Z' }), ctx());
  assert.equal(a.state, 'in_review');
  assert.equal(a.journeyId, 1);
  assert.equal(a.waitingDays, 5);
  assert.equal(a.basis, 'first_seen');
});

test('in-app claim date is exact and wins', () => {
  const a = assessPendingRefund(app({ date: '2026-11-25', firstSeenAt: '2026-12-15T00:00:00Z' }),
    ctx({ claims: [{ journeyId: 2, claimedAt: '2026-11-26T08:00:00Z', status: 'claimed' }] }));
  assert.equal(a.basis, 'claim');
  assert.equal(a.waitingDays, 21);
  assert.equal(a.state, 'overdue');
  assert.ok(!staleHint(a).includes('~'), 'exact date shows no ~');
});

test('journey date (minus slack) beats a late first-seen for legacy rows', () => {
  // first seen only 2 days ago (legacy backfill), but journey was 46 days ago.
  const a = assessPendingRefund(app({ date: '2026-11-01', origin: 'Bank', destination: 'Stratford', firstSeenAt: '2026-12-15T00:00:00Z' }), ctx());
  assert.equal(a.basis, 'journey');
  assert.equal(a.waitingDays, 46 - 7);
  assert.equal(a.state, 'likely_rejected');
  assert.equal(a.fare, 3.4);
});

test('approved but unpaid is payment overdue, never likely rejected', () => {
  const a = assessPendingRefund(app({ date: '2026-11-01', origin: 'Bank', destination: 'Stratford', status: 'approved' }), ctx());
  assert.equal(a.state, 'payment_overdue');
});

test('a matching statement credit marks it paid', () => {
  const a = assessPendingRefund(app({ date: '2026-11-01', origin: 'Bank', destination: 'Stratford' }),
    ctx({ refunds: [{ date: '2026-11-08', amount: 3.4, card: '5006' }] }));
  assert.equal(a.state, 'paid');
});

test('an ambiguous credit (same fare, two journeys) does not mark it paid', () => {
  // 2.90 credit on 12 Dec could be journey 1 (10 Dec) or 2 (25 Nov) → no match.
  const a = assessPendingRefund(app({ date: '2026-11-25' }), ctx({ refunds: [{ date: '2026-12-12', amount: 2.9, card: '5006' }] }));
  assert.notEqual(a.state, 'paid');
});

test('recorded outcomes beat the clock', () => {
  assert.equal(assessPendingRefund(app({ status: 'rejected' }), ctx()).state, 'rejected');
  assert.equal(assessPendingRefund(app({}), ctx({ claims: [{ journeyId: 1, claimedAt: '2026-12-11', status: 'rejected' }] })).state, 'rejected');
  assert.equal(assessPendingRefund(app({}), ctx({ claims: [{ journeyId: 1, claimedAt: '2026-12-11', status: 'paid' }] })).state, 'paid');
});

test('no matching journey still gets a clock from the journey date', () => {
  const a = assessPendingRefund(app({ date: '2026-10-01', origin: 'Oval', destination: 'Brixton' }), ctx());
  assert.equal(a.journeyId, null);
  assert.equal(a.state, 'likely_rejected');
  assert.equal(a.fare, null);
});

console.log(`refund-staleness: ${n} tests passed`);
