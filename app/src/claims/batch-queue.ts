// Batch claiming (TfL-44): file several Delay Repay claims in one sitting.
//
// The single-claim screen (ClaimWebScreen) opens a fresh WebView per claim and
// walks MyCards → SelectedCard → Apply every time. A batch keeps ONE WebView
// open for the whole sitting and walks a queue: card selection only when the
// card changes, then the Apply form, auto-filled. The user still ticks the
// reCAPTCHA and presses TfL's own Submit for every claim — nothing here
// submits anything (design principle §8.2).
//
// Shape: a pure reducer that returns the next state AND the side effects the
// screen must run (navigate / inject / record). The screen is a thin
// interpreter, so the wiring that reducer-only tests can't see in
// refresh-flow (brief §5) is asserted directly here: "after X loads in phase
// Y, inject Z exactly once".
//
// Zero runtime imports so it runs under `node --experimental-strip-types`.
// The URL predicates mirror claims/card-select.ts; test-batch-queue.ts asserts
// they agree.

/** One journey in the queue. */
export interface BatchItem {
  journeyId: number;
  /** Card label as stored on the journey (e.g. "Visa ending in 5006"). */
  card: string | null;
  /** Last-4 used to pick the card on MyCards; '' when unknown. */
  last4: string;
  /** TfL-CARDID: the 32-hex CardDisplayId stored on this journey at import, or
   *  null for legacy rows. Drives card-select and the direct-apply shortcut. */
  cardDisplayId?: string | null;
  origin: string;
  destination: string;
  date: string; // YYYY-MM-DD
  /** Estimated refund (£), recorded as the claim's expected value. */
  value: number | null;
  daysLeft: number;
}

export type ItemOutcome = 'submitted' | 'skipped';

export type BatchPhase =
  | 'loading' //       WebView heading to MyCards / Apply for the current item
  | 'signin' //        TfL bounced to sign-in; paused until the user signs in
  | 'selecting-card' // card-select script injected on MyCards
  | 'needs-card' //    script couldn't pick safely; the user taps their card
  | 'filling' //       Apply loaded, fill injected; user checks, ticks captcha, submits
  | 'submitted' //     TfL confirmation seen; claim recorded; waiting for Next
  | 'error' //         TfL's /ServiceDelayRefunds/Error page
  | 'done';

export interface BatchState {
  phase: BatchPhase;
  items: BatchItem[];
  index: number;
  outcomes: Record<number, ItemOutcome>;
  /** Last-4 of the card currently selected in TfL's server session, or null. */
  sessionCard: string | null;
  /** That card's CardDisplayId, read off the Apply URL TfL's own flow lands on. */
  sessionCardId: string | null;
  /** True while the current item was sent straight to Apply (no card step). */
  directApply: boolean;
}

export type BatchEvent =
  | { type: 'loaded'; url: string }
  | { type: 'card-selected'; ok: boolean }
  | { type: 'confirmation' }
  | { type: 'next' }
  | { type: 'skip' }
  | { type: 'retry' }
  | { type: 'undo' }
  | { type: 'stop' };

export type BatchEffect =
  | { kind: 'navigate'; url: string }
  | { kind: 'inject'; script: 'card-select' | 'fill' | 'error-capture' }
  | { kind: 'record-claim'; journeyId: number; value: number | null }
  | { kind: 'unrecord-claim'; journeyId: number };

export interface Step { state: BatchState; effects: BatchEffect[] }

/** Most claims in one sitting — keeps the pace human (see notes for Nano). */
export const MAX_BATCH = 10;

export const MYCARDS_URL = 'https://contactless.tfl.gov.uk/MyCards';
export const APPLY_URL = 'https://contactless.tfl.gov.uk/ServiceDelayRefunds/Apply';
/** The Apply form for an already-selected card — the URL card-select.ts steers to. */
export const applyUrlFor = (cardDisplayId: string) => `${APPLY_URL}?cardDisplayId=${encodeURIComponent(cardDisplayId)}`;
/** The CardDisplayId in an Apply URL, or null. */
export function cardIdFromApplyUrl(url: string): string | null {
  const m = /[?&]cardDisplayId=([0-9a-fA-F]{32})(?:[&#]|$)/i.exec(String(url || ''));
  return m ? m[1] : null;
}

// --- URL predicates (mirror card-select.ts) ---------------------------------
export function isLoginRedirect(url: string): boolean {
  const u = String(url || '');
  return /account\.tfl\.gov\.uk/i.test(u)
    || /signin-oidc/i.test(u)
    || /\/HomePage\/LoginTimedOut/i.test(u)
    || /\/HomePage\/Login(\/|$|[?#])/i.test(u);
}
export const isDashboard = (url: string) => /contactless\.tfl\.gov\.uk\/Dashboard/i.test(String(url || ''));
export const isMyCards = (url: string) => /contactless\.tfl\.gov\.uk\/MyCards(\/|$|[?#])/i.test(String(url || ''));
export const isApply = (url: string) => /\/ServiceDelayRefunds\/Apply/i.test(String(url || ''));
export const isClaimError = (url: string) => /\/ServiceDelayRefunds\/Error/i.test(String(url || ''));

// --- Queue building -----------------------------------------------------------

export interface CandidateInput {
  id: number;
  date: string;
  origin: string;
  destination: string | null;
  card: string | null;
  cardDisplayId?: string | null; // TfL-CARDID: 32-hex id stored on the journey, or null
  eligible: boolean; // Delay Repay verdict === 'eligible'
  claimed: boolean; // any claim row exists
  value: number | null;
}

/**
 * The journeys a batch can claim: delay-eligible, unclaimed, window still
 * open, with a destination (the form needs one). Overcharges are a different
 * TfL form and stay one-at-a-time. Grouped by card so the card is selected
 * once per group; groups ordered by their most urgent deadline, items within a
 * group soonest-deadline first. Capped at MAX_BATCH.
 */
export function batchCandidates(
  inputs: CandidateInput[],
  daysLeftOf: (date: string) => number,
  lastFourOf: (card: string | null) => string,
  cap = MAX_BATCH,
): BatchItem[] {
  const items: BatchItem[] = inputs
    .filter(j => j.eligible && !j.claimed && j.destination)
    .map(j => ({
      journeyId: j.id,
      card: j.card,
      last4: lastFourOf(j.card),
      cardDisplayId: j.cardDisplayId ?? null,
      origin: j.origin,
      destination: j.destination as string,
      date: j.date,
      value: j.value,
      daysLeft: daysLeftOf(j.date),
    }))
    .filter(i => i.daysLeft >= 0);
  const urgency = (a: BatchItem, b: BatchItem) => a.daysLeft - b.daysLeft || a.journeyId - b.journeyId;
  const groups = new Map<string, BatchItem[]>();
  for (const i of [...items].sort(urgency)) {
    const k = i.last4 || i.card || '';
    groups.set(k, [...(groups.get(k) ?? []), i]);
  }
  return [...groups.values()]
    .sort((a, b) => urgency(a[0], b[0]))
    .flat()
    .slice(0, cap);
}

// --- Reducer --------------------------------------------------------------------

export function startBatch(items: BatchItem[]): BatchState {
  return { phase: 'loading', items: items.slice(0, MAX_BATCH), index: 0, outcomes: {}, sessionCard: null, sessionCardId: null, directApply: false };
}

export const currentItem = (s: BatchState): BatchItem | null => s.items[s.index] ?? null;

/** Where the WebView opens for the first item. */
export const START_URL = MYCARDS_URL;

/** Move to item `index`, choosing the shortest route to its Apply form. */
function goTo(s: BatchState, index: number): Step {
  const next = s.items[index];
  if (!next) return { state: { ...s, index, phase: 'done' }, effects: [] };
  // Same card already in TfL's session → straight to the form. Otherwise
  // (or when the card is unknown) re-run selection from MyCards.
  // TfL-CARDID: key the shortcut on CardDisplayId equality, not last-4. Two
  // different cards can share a last-4 (Luke's account lists several), so a
  // last-4 match let the shortcut file the NEXT journey against whichever card
  // happened to be in session. Requiring id-equality means no shortcut unless
  // this journey's OWN stored id matches the session card — and no shortcut at
  // all when the id is absent (legacy rows re-run selection from MyCards).
  const direct = s.sessionCardId != null
    && next.cardDisplayId != null
    && next.cardDisplayId.toLowerCase() === s.sessionCardId.toLowerCase();
  return {
    state: { ...s, index, phase: 'loading', directApply: direct },
    effects: [{ kind: 'navigate', url: direct ? applyUrlFor(s.sessionCardId as string) : MYCARDS_URL }],
  };
}

export function stepBatch(s: BatchState, e: BatchEvent): Step {
  const none: Step = { state: s, effects: [] };
  if (s.phase === 'done') return none;
  const item = currentItem(s);
  if (!item) return { state: { ...s, phase: 'done' }, effects: [] };

  switch (e.type) {
    case 'stop':
      return { state: { ...s, phase: 'done' }, effects: [] };

    case 'skip': {
      // A claim already recorded stays recorded; Skip then just moves on.
      const outcomes = s.outcomes[item.journeyId] === 'submitted'
        ? s.outcomes
        : { ...s.outcomes, [item.journeyId]: 'skipped' as const };
      return goTo({ ...s, outcomes }, s.index + 1);
    }

    case 'next':
      if (s.phase !== 'submitted') return none;
      return goTo(s, s.index + 1);

    case 'undo':
      // "It didn't go through": un-record and take the user back to the form.
      if (s.phase !== 'submitted') return none;
      {
        const { [item.journeyId]: _dropped, ...outcomes } = s.outcomes;
        const step = goTo({ ...s, outcomes }, s.index);
        return { state: step.state, effects: [{ kind: 'unrecord-claim', journeyId: item.journeyId }, ...step.effects] };
      }

    case 'retry':
      // From TfL's error page, or a stuck card step: start this item again
      // via MyCards (forgetting the session card, which may be what failed).
      if (s.phase === 'submitted') return none;
      return goTo({ ...s, sessionCard: null, sessionCardId: null }, s.index);

    case 'confirmation':
      // Only a confirmation that follows OUR filled form counts — never one
      // seen on a stray page or twice for the same item.
      if (s.phase !== 'filling') return none;
      return {
        state: { ...s, phase: 'submitted', outcomes: { ...s.outcomes, [item.journeyId]: 'submitted' } },
        effects: [{ kind: 'record-claim', journeyId: item.journeyId, value: item.value }],
      };

    case 'card-selected':
      // Success: the injected script itself navigates to Apply. A failure can
      // arrive after its 'posting' message, so accept it while loading too.
      if (e.ok) {
        if (s.phase !== 'selecting-card') return none;
        return { state: { ...s, phase: 'loading', sessionCard: item.last4 || null }, effects: [] };
      }
      if (s.phase !== 'selecting-card' && s.phase !== 'loading') return none;
      return { state: { ...s, phase: 'needs-card', sessionCard: null, sessionCardId: null }, effects: [] };

    case 'loaded': {
      const url = e.url;
      if (s.phase === 'submitted') return none; // the user may browse; nothing to do until Next
      if (isLoginRedirect(url)) {
        // Signed out: the server forgot the selected card too.
        return { state: { ...s, phase: 'signin', sessionCard: null, sessionCardId: null }, effects: [] };
      }
      if (isClaimError(url)) {
        // A shortcut straight to Apply that TfL refused: fall back to card
        // selection once, silently, before showing the user an error.
        if (s.directApply) {
          return {
            state: { ...s, phase: 'loading', directApply: false, sessionCard: null, sessionCardId: null },
            effects: [{ kind: 'navigate', url: MYCARDS_URL }],
          };
        }
        return { state: { ...s, phase: 'error' }, effects: [{ kind: 'inject', script: 'error-capture' }] };
      }
      if (isDashboard(url)) {
        // Post-login landing (or TfL's own redirect) — head back to MyCards.
        return { state: { ...s, phase: 'loading' }, effects: [{ kind: 'navigate', url: MYCARDS_URL }] };
      }
      if (isMyCards(url)) {
        // A direct Apply attempt that bounced here also lands in this branch,
        // so the fallback to card selection needs no special case.
        if (s.phase === 'selecting-card' || s.phase === 'needs-card') return none;
        return { state: { ...s, phase: 'selecting-card', directApply: false }, effects: [{ kind: 'inject', script: 'card-select' }] };
      }
      if (isApply(url)) {
        if (s.phase === 'filling') return none; // a reload of the same form: don't refill over the user's edits
        // A manual card tap (needs-card) also lands here: trust TfL's session.
        const sessionCard = s.phase === 'needs-card' ? (item.last4 || null) : s.sessionCard;
        const sessionCardId = cardIdFromApplyUrl(url) ?? s.sessionCardId;
        return { state: { ...s, phase: 'filling', sessionCard, sessionCardId }, effects: [{ kind: 'inject', script: 'fill' }] };
      }
      // Any other page (captcha, cookie banner, the confirmation page itself):
      // leave the user to it. A signin pause lifts on the next known page.
      return none;
    }
  }
}

/** Summary counts for the end screen. */
export function batchSummary(s: BatchState): { submitted: BatchItem[]; skipped: BatchItem[]; untouched: BatchItem[]; value: number } {
  const submitted = s.items.filter(i => s.outcomes[i.journeyId] === 'submitted');
  const skipped = s.items.filter(i => s.outcomes[i.journeyId] === 'skipped');
  const untouched = s.items.filter(i => s.outcomes[i.journeyId] == null);
  const value = Math.round(submitted.reduce((t, i) => t + (i.value ?? 0), 0) * 100) / 100;
  return { submitted, skipped, untouched, value };
}
