// TfL session keep-alive (TfL-45). Pure module — node-testable, zero runtime
// imports.
//
// Luke, 16-Dec: "TfL times you out quite quickly, and you have to log back
// in." TfL's contactless site ends a signed-in session after a stretch of
// inactivity. We can't change that limit, but while the app is on screen we
// can keep the session from going idle: every PING_INTERVAL_MS a hidden
// WebView loads one signed-in TfL page. That request carries the session
// cookie already in the shared WebView cookie store, so TfL sees activity.
//
// Design rules (brief §8):
//  - Nothing is stored or typed. No credentials, no cookies read or copied,
//    no scripts injected into the ping page. If a ping lands on the sign-in
//    form we just record "expired" and stop; the user signs in themselves next
//    time they open a TfL screen.
//  - Foreground only. iOS suspends the app in the background anyway.
//  - Never while a TfL screen is open: those screens keep the session busy
//    themselves, and a second WebView navigating in parallel could disturb
//    server-side state (e.g. the selected card in the claim flow).
//
// The tracker half exists to answer "how long can we extend it for": it logs
// how long each session stayed alive under keep-alive, so Luke can share the
// Log tab after a day of use.

/** Master switch. Flip to false to ship without the keep-alive. */
export const KEEPALIVE_ENABLED = true;

/** The page each ping loads. The Dashboard is a plain signed-in GET with no
 * side effects (MyCards is avoided: the claim flow keys off it). */
export const KEEPALIVE_URL = 'https://contactless.tfl.gov.uk/Dashboard';

/** Gap between pings. Well under the ~20-minute idle timeouts typical of
 * ASP.NET sites; the real TfL figure is what this build sets out to measure. */
export const PING_INTERVAL_MS = 10 * 60 * 1000;

/** How long a ping may take to settle. A sign-in bounce that hasn't come back
 * to a contactless page by then is treated as signed out. */
export const PING_SETTLE_MS = 20 * 1000;

/** Meta-table key for the persisted session tracker. */
export const SESSION_TRACKER_KEY = 'sessionKeepAlive';

/** Audit-log tag every keep-alive line is written under. */
export const KEEPALIVE_AUDIT_TAG = 'keepalive';

// --- URL classification ------------------------------------------------------

/** Sign-in / timeout bounce (mirrors card-select.ts isLoginRedirectUrl). */
export function isLoginUrl(url: string): boolean {
  const u = String(url || '');
  return /account\.tfl\.gov\.uk/i.test(u)
    || /signin-oidc/i.test(u)
    || /\/HomePage\/LoginTimedOut/i.test(u)
    || /\/HomePage\/Login(\/|$|[?#])/i.test(u);
}

/** A signed-in contactless page: on the contactless host, not a login stub,
 * and not the public HomePage that a signed-out visitor lands on. */
export function isSignedInPage(url: string): boolean {
  const u = String(url || '');
  if (!/^https:\/\/contactless\.tfl\.gov\.uk\//i.test(u)) return false;
  if (isLoginUrl(u)) return false;
  if (/contactless\.tfl\.gov\.uk\/(HomePage\/?)?([?#]|$)/i.test(u)) return false;
  return true;
}

/** The hidden WebView may only go to TfL hosts (sign-in included). */
export function isAllowedHost(url: string): boolean {
  const m = /^https:\/\/([^/?#]+)/i.exec(String(url || ''));
  if (!m) return /^about:blank$/i.test(String(url || ''));
  const host = m[1].toLowerCase();
  return host === 'tfl.gov.uk' || host.endsWith('.tfl.gov.uk');
}

export type PingResult =
  | 'alive'    // came straight back to a signed-in page
  | 'renewed'  // bounced through sign-in and came back signed in, untouched
  | 'expired'  // stopped on a sign-in page / public home page
  | 'unknown'; // anything else (error page, blocked host, no load)

/**
 * Classify one ping from the URLs it loaded, in order.
 * `settled` is true once the ping is over (timer ran out or the page finished
 * on a signed-in page); until then a login URL may still be mid-redirect.
 */
export function classifyPing(urls: string[], settled: boolean): PingResult | null {
  const last = urls.length ? urls[urls.length - 1] : '';
  if (last && isSignedInPage(last)) {
    return urls.some(isLoginUrl) ? 'renewed' : 'alive';
  }
  if (!settled) return null;
  if (!last) return 'unknown';
  if (isLoginUrl(last)) return 'expired';
  if (/^https:\/\/contactless\.tfl\.gov\.uk\/(HomePage\/?)?([?#]|$)/i.test(last)) return 'expired';
  return 'unknown';
}

// --- Scheduling --------------------------------------------------------------

export type Schedule = {
  /** Epoch ms of the last ping or TfL-screen activity; null = probe now. */
  lastActivityAt: number | null;
  /** Set after an 'expired' ping: no more pings until the user could have
   * signed in again (a TfL screen closes or the app comes back to the front). */
  holdUntilSignIn: boolean;
};

export const initialSchedule = (): Schedule => ({ lastActivityAt: null, holdUntilSignIn: false });

export function shouldPing(
  s: Schedule,
  now: number,
  ctx: { active: boolean; tflScreenOpen: boolean; pinging: boolean },
): boolean {
  if (!KEEPALIVE_ENABLED) return false;
  if (!ctx.active || ctx.tflScreenOpen || ctx.pinging || s.holdUntilSignIn) return false;
  return s.lastActivityAt == null || now - s.lastActivityAt >= PING_INTERVAL_MS;
}

/** App came back to the foreground: probe straight away (tells us whether the
 * session survived the time in the background) and lift any hold. */
export const onForeground = (_s: Schedule): Schedule => ({ lastActivityAt: null, holdUntilSignIn: false });

/** A TfL screen just closed. It used the session, so count that as activity
 * and lift the hold: the user may have signed in there. */
export const onTflScreenClosed = (_s: Schedule, now: number): Schedule => ({ lastActivityAt: now, holdUntilSignIn: false });

/** A ping finished. */
export function onPingDone(s: Schedule, result: PingResult, now: number): Schedule {
  return { lastActivityAt: now, holdUntilSignIn: result === 'expired' ? true : s.holdUntilSignIn };
}

// --- Session tracker (the measurement) ----------------------------------------

export type Tracker = {
  /** When the current session was first seen alive (ISO), or null. */
  aliveSince: string | null;
  /** Last time it was confirmed alive (ISO). */
  lastAlive: string | null;
  pings: number;
  renewals: number;
  /** Longest confirmed session so far, in minutes. */
  longestMin: number;
};

export const emptyTracker = (): Tracker => ({ aliveSince: null, lastAlive: null, pings: 0, renewals: 0, longestMin: 0 });

export function parseTracker(json: string | null): Tracker {
  try {
    const t = JSON.parse(json ?? 'null');
    if (!t || typeof t !== 'object') return emptyTracker();
    const str = (v: unknown) => (typeof v === 'string' && !isNaN(Date.parse(v)) ? v : null);
    const num = (v: unknown) => (typeof v === 'number' && isFinite(v) && v >= 0 ? v : 0);
    return {
      aliveSince: str(t.aliveSince), lastAlive: str(t.lastAlive),
      pings: num(t.pings), renewals: num(t.renewals), longestMin: num(t.longestMin),
    };
  } catch {
    return emptyTracker();
  }
}

const minutesBetween = (a: string, b: string) => Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60000));

/** Fold one ping result into the tracker; returns the new tracker and one
 * plain-text line for the audit log. */
export function trackPing(t: Tracker, result: PingResult, nowISO: string): { tracker: Tracker; line: string } {
  if (result === 'alive' || result === 'renewed') {
    const aliveSince = t.aliveSince ?? nowISO;
    const age = minutesBetween(aliveSince, nowISO);
    const tracker: Tracker = {
      aliveSince, lastAlive: nowISO,
      pings: t.pings + 1,
      renewals: t.renewals + (result === 'renewed' ? 1 : 0),
      longestMin: Math.max(t.longestMin, age),
    };
    const how = result === 'renewed' ? 'renewed by TfL sign-in redirect' : 'still signed in';
    return { tracker, line: `${how}; session alive ${age} min so far (longest ${tracker.longestMin} min)` };
  }
  if (result === 'expired') {
    if (!t.aliveSince || !t.lastAlive) {
      return { tracker: { ...t, aliveSince: null, lastAlive: null, pings: 0, renewals: 0 }, line: 'signed out (no live session seen yet)' };
    }
    const lasted = minutesBetween(t.aliveSince, t.lastAlive);
    const gap = minutesBetween(t.lastAlive, nowISO);
    const longestMin = Math.max(t.longestMin, lasted);
    return {
      tracker: { aliveSince: null, lastAlive: null, pings: 0, renewals: 0, longestMin },
      line: `signed out; session lasted at least ${lasted} min over ${t.pings} ping(s), `
        + `${t.renewals} silent renewal(s); last confirmed alive ${gap} min before this check (longest ${longestMin} min)`,
    };
  }
  return { tracker: t, line: 'check inconclusive (no TfL page settled); session state unchanged' };
}
