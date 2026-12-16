// Keep-alive tests — run with:
//   node --experimental-strip-types src/session/test-keepalive.ts
import assert from 'node:assert/strict';
import {
  KEEPALIVE_URL, PING_INTERVAL_MS, classifyPing, emptyTracker, initialSchedule, isAllowedHost,
  isLoginUrl, isSignedInPage, onForeground, onPingDone, onTflScreenClosed, parseTracker, shouldPing, trackPing,
} from './keepalive.ts';
import { isLoginRedirectUrl } from '../claims/card-select.ts';

let passed = 0;
function ok(c: boolean, m: string) { assert.ok(c, m); passed++; }
function eq(a: unknown, b: unknown, m: string) { assert.deepEqual(a, b, m); passed++; }

const C = 'https://contactless.tfl.gov.uk';
const LOGIN = 'https://account.tfl.gov.uk/Login?returnUrl=x';
const OIDC = `${C}/signin-oidc`;

// URL predicates
for (const u of [LOGIN, OIDC, `${C}/HomePage/LoginTimedOut`, `${C}/HomePage/Login`, `${C}/Dashboard`, `${C}/MyCards`, 'https://tfl.gov.uk/x'])
  eq(isLoginUrl(u), isLoginRedirectUrl(u), `login predicate agrees with card-select: ${u}`);
ok(isSignedInPage(KEEPALIVE_URL), 'Dashboard is signed in');
ok(isSignedInPage(`${C}/MyCards`), 'MyCards is signed in');
ok(!isSignedInPage(`${C}/HomePage`), 'public HomePage is not');
ok(!isSignedInPage(`${C}/`), 'root is not');
ok(!isSignedInPage(`${C}/HomePage/LoginTimedOut`), 'timeout stub is not');
ok(!isSignedInPage('https://evil.example/Dashboard'), 'other host is not');
ok(isSignedInPage(`${C}/HomePage/7DayHistory`), 'HomePage sub-pages are signed in');
ok(isAllowedHost(LOGIN) && isAllowedHost(`${C}/x`) && isAllowedHost('https://tfl.gov.uk/'), 'TfL hosts allowed');
ok(!isAllowedHost('https://evil.example/') && !isAllowedHost('https://tfl.gov.uk.evil.example/') && !isAllowedHost('http://contactless.tfl.gov.uk/'), 'others refused');

// classifyPing
eq(classifyPing([`${C}/Dashboard`], false), 'alive', 'straight to dashboard');
eq(classifyPing([LOGIN, OIDC, `${C}/Dashboard`], false), 'renewed', 'silent SSO bounce');
eq(classifyPing([LOGIN], false), null, 'login not yet settled → wait');
eq(classifyPing([LOGIN], true), 'expired', 'stuck on login → expired');
eq(classifyPing([`${C}/HomePage/LoginTimedOut`], true), 'expired', 'timeout stub → expired');
eq(classifyPing([`${C}/HomePage`], true), 'expired', 'public home → expired');
eq(classifyPing([], true), 'unknown', 'nothing loaded');
eq(classifyPing(['https://tfl.gov.uk/error'], true), 'unknown', 'other page');

// scheduling
const ctx = { active: true, tflScreenOpen: false, pinging: false };
let s = initialSchedule();
ok(shouldPing(s, 0, ctx), 'first ping right away');
ok(!shouldPing(s, 0, { ...ctx, active: false }), 'not in background');
ok(!shouldPing(s, 0, { ...ctx, tflScreenOpen: true }), 'not while a TfL screen is open');
ok(!shouldPing(s, 0, { ...ctx, pinging: true }), 'one at a time');
s = onPingDone(s, 'alive', 1000);
ok(!shouldPing(s, 1000 + PING_INTERVAL_MS - 1, ctx), 'waits the interval');
ok(shouldPing(s, 1000 + PING_INTERVAL_MS, ctx), 'pings after the interval');
s = onPingDone(s, 'expired', 5000);
ok(!shouldPing(s, 5000 + 10 * PING_INTERVAL_MS, ctx), 'holds after expiry');
eq(onTflScreenClosed(s, 9000), { lastActivityAt: 9000, holdUntilSignIn: false }, 'TfL screen close lifts hold, counts as activity');
ok(!shouldPing(onTflScreenClosed(s, 9000), 9001, ctx), 'no ping right after a TfL screen');
ok(shouldPing(onForeground(s), 6000, ctx), 'foreground probes at once');
eq(onPingDone(onPingDone(initialSchedule(), 'expired', 1), 'unknown', 2).holdUntilSignIn, true, 'unknown keeps the hold');

// tracker
const t0 = emptyTracker();
let r = trackPing(t0, 'alive', '2026-12-16T10:00:00Z');
eq(r.tracker.aliveSince, '2026-12-16T10:00:00Z', 'starts session');
r = trackPing(r.tracker, 'renewed', '2026-12-16T10:30:00Z');
eq([r.tracker.pings, r.tracker.renewals, r.tracker.longestMin], [2, 1, 30], 'counts pings, renewals, longest');
ok(/renewed/.test(r.line) && /30 min/.test(r.line), 'renewal line');
r = trackPing(r.tracker, 'unknown', '2026-12-16T10:40:00Z');
eq(r.tracker.pings, 2, 'unknown leaves tracker');
r = trackPing(r.tracker, 'expired', '2026-12-16T10:45:00Z');
ok(/at least 30 min/.test(r.line) && /15 min before/.test(r.line), `expiry line: ${r.line}`);
eq([r.tracker.aliveSince, r.tracker.longestMin], [null, 30], 'reset, longest kept');
ok(/no live session/.test(trackPing(t0, 'expired', '2026-12-16T10:00:00Z').line), 'expiry with no session');
eq(parseTracker('garbage'), t0, 'corrupt tracker → empty');
eq(parseTracker(JSON.stringify(r.tracker)), r.tracker, 'round trip');
eq(parseTracker('{"aliveSince":"nope","pings":-1}'), t0, 'bad fields dropped');

console.log(`test-keepalive: ${passed} assertions passed`);
