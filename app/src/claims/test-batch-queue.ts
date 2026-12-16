// Batch-claim queue tests — run with:
//   node --experimental-strip-types src/claims/test-batch-queue.ts
// Asserts both the state transitions AND the effects (navigate / inject /
// record) each event produces, so the screen's wiring is covered here.
import assert from 'node:assert/strict';
import {
  APPLY_URL, applyUrlFor, cardIdFromApplyUrl, MAX_BATCH, MYCARDS_URL, batchCandidates, batchSummary, isLoginRedirect, startBatch, stepBatch,
  type BatchEvent, type BatchItem, type BatchState, type CandidateInput, type Step,
} from './batch-queue.ts';
import { isDashboardPage, isLoginRedirectUrl, isMyCardsPage, lastFourOf } from './card-select.ts';

let passed = 0;
function ok(cond: boolean, msg: string) { assert.ok(cond, msg); passed++; }
function eq(a: unknown, b: unknown, msg: string) { assert.deepEqual(a, b, msg); passed++; }

const TFL = 'https://contactless.tfl.gov.uk';
const CID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CID2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const APPLY_WITH_ID = `${TFL}/ServiceDelayRefunds/Apply?cardDisplayId=${CID}`;
// TfL-CARDID: the direct-apply shortcut now keys on cardDisplayId, so items
// default to carrying CID; same-card cases share it, different-card cases
// override (CID2 or null).
const item = (id: number, last4: string, over: Partial<BatchItem> = {}): BatchItem => ({
  journeyId: id, card: `Visa ending in ${last4}`, last4, cardDisplayId: CID, origin: 'A', destination: 'B',
  date: '2026-12-01', value: 2.8, daysLeft: 10, ...over,
});
function run(s: BatchState, events: BatchEvent[]): Step {
  let step: Step = { state: s, effects: [] };
  for (const e of events) step = stepBatch(step.state, e);
  return step;
}

// ── URL predicates agree with card-select.ts ─────────────────────────────────
for (const u of [
  `${TFL}/MyCards`, `${TFL}/Dashboard`, `${TFL}/HomePage/LoginTimedOut`, `${TFL}/signin-oidc`,
  'https://account.tfl.gov.uk/oauth2/authorize?x=1', `${TFL}/ServiceDelayRefunds/Apply`, `${TFL}/HomePage/Login`,
]) {
  eq(isLoginRedirect(u), isLoginRedirectUrl(u), `isLoginRedirect matches card-select for ${u}`);
}
ok(isMyCardsPage(`${TFL}/MyCards`) && isDashboardPage(`${TFL}/Dashboard`), 'card-select predicates sanity');

// ── batchCandidates ──────────────────────────────────────────────────────────
const cand = (id: number, over: Partial<CandidateInput>): CandidateInput => ({
  id, date: '2026-12-01', origin: 'A', destination: 'B', card: 'Visa ending in 1111',
  eligible: true, claimed: false, value: 2.8, ...over,
});
const daysLeft: Record<string, number> = { '2026-11-20': 2, '2026-12-01': 13, '2026-12-07': 19, '2026-12-10': 22, '2026-11-01': -5 };
const dl = (d: string) => daysLeft[d] ?? 0;
const picked = batchCandidates([
  cand(1, { date: '2026-12-07' }),
  cand(2, { date: '2026-12-10', card: 'Visa ending in 2222' }),
  cand(3, { date: '2026-11-20' }),
  cand(4, { eligible: false }),
  cand(5, { claimed: true }),
  cand(6, { destination: null }),
  cand(7, { date: '2026-11-01' }), // window closed
  cand(8, { date: '2026-12-01', card: 'Visa ending in 2222' }),
], dl, lastFourOf);
eq(picked.map(p => p.journeyId), [3, 1, 8, 2], 'eligible+unclaimed+open only; grouped by card, most urgent group first');
eq(picked.map(p => p.last4), ['1111', '1111', '2222', '2222'], 'last4 derived from the card label');
eq(batchCandidates(Array.from({ length: 15 }, (_, i) => cand(i + 1, {})), dl, lastFourOf).length, MAX_BATCH, 'capped at MAX_BATCH');
// TfL-CARDID: the per-journey CardDisplayId threads through to the BatchItem.
eq(batchCandidates([cand(1, { cardDisplayId: CID })], dl, lastFourOf)[0].cardDisplayId, CID, 'cardDisplayId carried onto the queue item');
eq(batchCandidates([cand(1, {})], dl, lastFourOf)[0].cardDisplayId, null, 'absent cardDisplayId defaults to null');

// ── happy path: two claims on the same card ──────────────────────────────────
let s = startBatch([item(1, '1111'), item(2, '1111'), item(3, '2222', { cardDisplayId: CID2 })]);
let st = stepBatch(s, { type: 'loaded', url: `${TFL}/MyCards` });
eq(st.state.phase, 'selecting-card', 'MyCards → selecting-card');
eq(st.effects, [{ kind: 'inject', script: 'card-select' }], 'MyCards injects card-select once');
eq(stepBatch(st.state, { type: 'loaded', url: `${TFL}/MyCards` }).effects, [], 'MyCards reload while selecting does not re-inject');

st = stepBatch(st.state, { type: 'card-selected', ok: true });
eq(st.state.sessionCard, '1111', 'successful select remembers the session card');
st = stepBatch(st.state, { type: 'loaded', url: APPLY_WITH_ID });
eq([st.state.phase, st.effects], ['filling', [{ kind: 'inject', script: 'fill' }]], 'Apply → filling + fill injected');
eq(st.state.sessionCardId, CID, 'card id read off the Apply URL');
eq(stepBatch(st.state, { type: 'loaded', url: `${TFL}/ServiceDelayRefunds/Apply` }).effects, [], 'Apply reload while filling does not refill over edits');
eq(stepBatch(st.state, { type: 'next' }).effects, [], 'Next before submit is ignored');

st = stepBatch(st.state, { type: 'loaded', url: `${TFL}/ServiceDelayRefunds/Captcha` });
eq(st.state.phase, 'filling', 'captcha page keeps filling phase');
st = stepBatch(st.state, { type: 'confirmation' });
eq(st.state.phase, 'submitted', 'confirmation → submitted');
eq(st.effects, [{ kind: 'record-claim', journeyId: 1, value: 2.8 }], 'confirmation records the claim');
eq(stepBatch(st.state, { type: 'confirmation' }).effects, [], 'a second confirmation does not double-record');

st = stepBatch(st.state, { type: 'next' });
eq([st.state.index, st.state.phase], [1, 'loading'], 'Next advances');
eq(st.effects, [{ kind: 'navigate', url: applyUrlFor(CID) }], 'same card → straight to Apply');
st = stepBatch(st.state, { type: 'loaded', url: `${TFL}/ServiceDelayRefunds/Apply` });
eq(st.effects, [{ kind: 'inject', script: 'fill' }], 'direct Apply fills');
st = run(st.state, [{ type: 'confirmation' }, { type: 'next' }]);
eq(st.effects, [{ kind: 'navigate', url: MYCARDS_URL }], 'different card → MyCards for re-selection');

// ── direct Apply bounced to MyCards falls back to card selection ─────────────
s = { ...startBatch([item(1, '1111'), item(2, '1111')]), phase: 'submitted', sessionCard: '1111', sessionCardId: CID, outcomes: { 1: 'submitted' } };
st = stepBatch(s, { type: 'next' });
eq(st.effects, [{ kind: 'navigate', url: applyUrlFor(CID) }], 'tries Apply directly');
eq(stepBatch(st.state, { type: 'loaded', url: `${TFL}/ServiceDelayRefunds/Error` }).effects, [{ kind: 'navigate', url: MYCARDS_URL }],
  'direct Apply refused → silent fallback to MyCards, not the error screen');
eq(stepBatch({ ...s, sessionCardId: null }, { type: 'next' }).effects, [{ kind: 'navigate', url: MYCARDS_URL }], 'no known card id → MyCards');
st = stepBatch(st.state, { type: 'loaded', url: `${TFL}/MyCards` });
eq(st.effects, [{ kind: 'inject', script: 'card-select' }], 'bounce to MyCards → card-select');

// ── TfL-CARDID: the direct-apply shortcut keys on CardDisplayId, not last-4 ───
// Two journeys share a last-4 but sit on DIFFERENT cards (the real account has
// several cards ending the same). The shortcut must NOT fire — it would file
// the second claim against whichever card is in session.
s = { ...startBatch([item(1, '1111'), item(2, '1111', { cardDisplayId: CID2 })]), phase: 'submitted', sessionCard: '1111', sessionCardId: CID, outcomes: { 1: 'submitted' } };
eq(stepBatch(s, { type: 'next' }).effects, [{ kind: 'navigate', url: MYCARDS_URL }],
  'same last-4 but different CardDisplayId → MyCards, never a direct skip');
// Matching id → shortcut fires.
s = { ...startBatch([item(1, '1111'), item(2, '1111', { cardDisplayId: CID })]), phase: 'submitted', sessionCard: '1111', sessionCardId: CID, outcomes: { 1: 'submitted' } };
eq(stepBatch(s, { type: 'next' }).effects, [{ kind: 'navigate', url: applyUrlFor(CID) }],
  'matching CardDisplayId → straight to Apply');
// Legacy row (no stored id) → never a shortcut, even on a last-4 match.
s = { ...startBatch([item(1, '1111'), item(2, '1111', { cardDisplayId: null })]), phase: 'submitted', sessionCard: '1111', sessionCardId: CID, outcomes: { 1: 'submitted' } };
eq(stepBatch(s, { type: 'next' }).effects, [{ kind: 'navigate', url: MYCARDS_URL }],
  'legacy row with no CardDisplayId → MyCards for a fresh selection');

// ── sign-out mid-batch resumes at the same item ──────────────────────────────
s = { ...startBatch([item(1, '1111'), item(2, '1111')]), index: 1, phase: 'filling', sessionCard: '1111', outcomes: { 1: 'submitted' } };
st = stepBatch(s, { type: 'loaded', url: `${TFL}/HomePage/LoginTimedOut` });
eq([st.state.phase, st.state.sessionCard, st.effects], ['signin', null, []], 'sign-in bounce pauses and forgets the card');
st = stepBatch(st.state, { type: 'loaded', url: `${TFL}/Dashboard` });
eq(st.effects, [{ kind: 'navigate', url: MYCARDS_URL }], 'post-login Dashboard → MyCards');
eq(st.state.index, 1, 'still on the same item');
eq(st.state.outcomes, { 1: 'submitted' }, 'earlier outcomes kept');

// ── card selection fails → user taps the card ────────────────────────────────
st = run(startBatch([item(1, '')]), [{ type: 'loaded', url: `${TFL}/MyCards` }, { type: 'card-selected', ok: false }]);
eq(st.state.phase, 'needs-card', 'ambiguous card → needs-card');
eq(run(startBatch([item(1, '')]), [{ type: 'loaded', url: `${TFL}/MyCards` }, { type: 'card-selected', ok: true }, { type: 'card-selected', ok: false }]).state.phase,
  'needs-card', 'a failure after the posting message still lands in needs-card');
eq(stepBatch(st.state, { type: 'loaded', url: `${TFL}/MyCards` }).effects, [], 'no re-inject while the user picks');
st = stepBatch(st.state, { type: 'loaded', url: `${TFL}/ServiceDelayRefunds/Apply` });
eq(st.effects, [{ kind: 'inject', script: 'fill' }], 'manual tap → Apply still fills');

// ── error page, retry, skip, undo, stop ──────────────────────────────────────
st = stepBatch({ ...startBatch([item(1, '1111')]), phase: 'filling', sessionCard: '1111' }, { type: 'loaded', url: `${TFL}/ServiceDelayRefunds/Error` });
eq([st.state.phase, st.effects], ['error', [{ kind: 'inject', script: 'error-capture' }]], 'Error page captured');
st = stepBatch(st.state, { type: 'retry' });
eq([st.state.sessionCard, st.effects], [null, [{ kind: 'navigate', url: MYCARDS_URL }]], 'retry re-selects the card');

st = stepBatch(startBatch([item(1, '1111'), item(2, '2222')]), { type: 'skip' });
eq([st.state.index, st.state.outcomes], [1, { 1: 'skipped' }], 'skip marks skipped and advances');
st = stepBatch(st.state, { type: 'skip' });
eq(st.state.phase, 'done', 'skipping the last item finishes');

s = { ...startBatch([item(1, '1111'), item(2, '1111')]), phase: 'submitted', outcomes: { 1: 'submitted' }, sessionCard: '1111', sessionCardId: CID };
st = stepBatch(s, { type: 'undo' });
eq(st.effects, [{ kind: 'unrecord-claim', journeyId: 1 }, { kind: 'navigate', url: applyUrlFor(CID) }], 'undo un-records and reopens the form');
eq([st.state.index, st.state.outcomes], [0, {}], 'undo stays on the item');
eq(stepBatch(s, { type: 'skip' }).state.outcomes, { 1: 'submitted' }, 'skip after submit keeps it submitted');

st = stepBatch(startBatch([item(1, '1111')]), { type: 'stop' });
eq(st.state.phase, 'done', 'stop finishes');
eq(stepBatch(st.state, { type: 'loaded', url: `${TFL}/MyCards` }), { state: st.state, effects: [] }, 'done absorbs everything');
eq(stepBatch({ ...startBatch([item(1, '1111')]), phase: 'loading' }, { type: 'confirmation' }).effects, [],
  'a confirmation outside the filling phase is not recorded');

ok(cardIdFromApplyUrl(APPLY_WITH_ID) === CID && cardIdFromApplyUrl(`${TFL}/ServiceDelayRefunds/Apply`) === null, 'cardIdFromApplyUrl');
ok(APPLY_URL.endsWith('/ServiceDelayRefunds/Apply'), 'APPLY_URL shape');

// ── summary ──────────────────────────────────────────────────────────────────
const sum = batchSummary({ ...startBatch([item(1, 'a'), item(2, 'a', { value: 1.4 }), item(3, 'a')]), outcomes: { 1: 'submitted', 2: 'submitted', 3: 'skipped' } });
eq([sum.submitted.length, sum.skipped.length, sum.untouched.length, sum.value], [2, 1, 0, 4.2], 'summary counts and total');

console.log(`test-batch-queue: all ${passed} assertions passed`);
