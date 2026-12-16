// Claim capture tests (TfL-20) — run with:
//   node --experimental-strip-types src/journeys/test-claim-capture.ts
// The script test executes the exact injected string against a stub DOM,
// same pattern as test-direct-csv.ts. No real endpoints or ids in here.
import assert from 'node:assert/strict';
import {
  BODY_CAP,
  buildNetCaptureScript,
  describeCapture,
  isCaptureWorthy,
  isSecretKey,
  isSignInHost,
  isTflHostUrl,
  redactUrl,
  redactUrlsInText,
  type NetCapture,
} from './claim-capture.ts';

let passed = 0;
function ok(cond: boolean, msg: string) {
  assert.ok(cond, msg);
  passed++;
  console.log(`  ✓ ${msg}`);
}

// --- isCaptureWorthy: TfL hosts + relative, minus CSV downloads/noise ---
ok(isCaptureWorthy('https://contactless.tfl.gov.uk/DelayRepay/Submit')
  && isCaptureWorthy('https://account.tfl.gov.uk/api/claim')
  && isCaptureWorthy('http://www.tfl.gov.uk/x'),
  'worthy: any tfl.gov.uk subdomain over http or https');
ok(!isCaptureWorthy('https://evil.com?x.tfl.gov.uk/') && !isCaptureWorthy('https://x.tfl.gov.uk:@evil.com/'),
  'worthy: query/userinfo look-alikes are not TfL');
ok(isCaptureWorthy('/DelayRepay/Submit') && isCaptureWorthy('DelayRepay?x=1'),
  'worthy: relative URLs (same-origin) are kept');
ok(!isCaptureWorthy('https://www.google-analytics.com/collect')
  && !isCaptureWorthy('https://evil-tfl.gov.uk.attacker.com/x'),
  'worthy: third-party hosts and look-alike domains are dropped');
ok(isCaptureWorthy('https://sub.tfl.gov.uk/x') && !isCaptureWorthy('https://faketfl.gov.uk.co/x'),
  'worthy: boundary — real subdomain kept, spoofed suffix dropped');
ok(!isCaptureWorthy('https://contactless.tfl.gov.uk/NewStatements/DownloadJourneyCsv?Period=7|2026')
  && !isCaptureWorthy('https://contactless.tfl.gov.uk/NewStatements/DownloadBillingCsv?x=1'),
  'worthy: statement CSV downloads skipped (TfL-19 already audits those)');
ok(!isCaptureWorthy('') && !isCaptureWorthy('javascript:void(0)') && !isCaptureWorthy('data:text/html,x'),
  'worthy: empty, javascript: and data: URLs dropped');

// --- describeCapture: one-line head, body on its own line, truncation ---
ok(describeCapture({ kind: 'form', method: 'post', url: '/Submit', body: 'a=1&b=2' })
  === '[form] post /Submit\na=1&b=2',
  'describe: kind, method, url header then body on a second line');
ok(describeCapture({ kind: 'fetch', method: 'GET', url: '/x', status: 302 })
  === '[fetch] GET /x → 302',
  'describe: status appended when present, no body line when body empty');
ok(describeCapture({ url: '/x' }) === '[?] ? /x',
  'describe: missing kind/method fall back to ? and never throw');
ok(describeCapture({ kind: 'xhr', method: 'POST', url: '/x', body: 'z'.repeat(BODY_CAP + 500) }).length
  === `[xhr] POST /x\n`.length + BODY_CAP,
  'describe: body truncated to BODY_CAP');

// --- TfL-43: redactUrl — credential query params never leave the device ---
ok(redactUrl('/DelayRepay/Submit') === '/DelayRepay/Submit',
  'redactUrl: no query string → unchanged');
ok(redactUrl('https://account.tfl.gov.uk/oauth2/authorize?client_id=app&code=abc123&state=x')
  === 'https://account.tfl.gov.uk/oauth2/authorize?client_id=app&code=[redacted]&state=[redacted]',
  'redactUrl: OAuth ?code= and ?state= redacted, client_id kept');
ok(redactUrl('https://contactless.tfl.gov.uk/Card/SelectedCard?__RequestVerificationToken=CfDJ8abc&cardDisplayId=e225b16876ad472d905a74a3fa9e682f')
  === 'https://contactless.tfl.gov.uk/Card/SelectedCard?__RequestVerificationToken=[redacted]&cardDisplayId=e225b16876ad472d905a74a3fa9e682f',
  'redactUrl: anti-forgery token redacted, cardDisplayId (needed for debug, not a secret) kept');
ok(redactUrl('/x?token=aaa#section=pwd=keepme') === '/x?token=[redacted]#section=pwd=keepme',
  'redactUrl: a non-secret fragment key keeps its value');
ok(redactUrl('https://account.tfl.gov.uk/cb#id_token=abc&code=xyz&tab=2')
  === 'https://account.tfl.gov.uk/cb#id_token=[redacted]&code=[redacted]&tab=2',
  'redactUrl: OAuth tokens in the FRAGMENT are redacted too (implicit/hybrid flow)');
ok(redactUrl('https://x.tfl.gov.uk/p?a=1&nonce=n#access_token=t')
  === 'https://x.tfl.gov.uk/p?a=1&nonce=[redacted]#access_token=[redacted]',
  'redactUrl: query and fragment both filtered');
ok(isSecretKey('state') && isSecretKey('nonce') && isSecretKey('SAMLResponse') && !isSecretKey('statementType'),
  'isSecretKey: exact state/nonce and SAML match; statementType does not');
ok(isSecretKey('__RequestVerificationToken') && isSecretKey('otp') && isSecretKey('code')
  && !isSecretKey('cardDisplayId') && !isSecretKey('postcode'),
  'isSecretKey: token/otp/code match; cardDisplayId and postcode do not');

ok(redactUrlsInText('nav https://account.tfl.gov.uk/a?id_token_hint=J&p=1 then https://x.tfl.gov.uk/b#code=C done')
  === 'nav https://account.tfl.gov.uk/a?id_token_hint=[redacted]&p=1 then https://x.tfl.gov.uk/b#code=[redacted] done',
  'redactUrlsInText: every URL in a log line is redacted, surrounding text kept');
ok(redactUrlsInText('phase=paused classifier=none') === 'phase=paused classifier=none',
  'redactUrlsInText: text without URLs unchanged');

// --- TfL-43: isTflHostUrl — only trust WebView messages from a TfL origin ---
ok(isTflHostUrl('https://contactless.tfl.gov.uk/DelayRepay/Submit'),
  'isTflHostUrl: contactless.tfl.gov.uk is trusted');
ok(isTflHostUrl('https://tfl.gov.uk/fares/refunds') && isTflHostUrl('https://account.tfl.gov.uk:443/signin'),
  'isTflHostUrl: apex and account subdomain (with a port) trusted');
ok(!isTflHostUrl('http://account.tfl.gov.uk/signin'),
  'isTflHostUrl: plain http is NOT trusted');
ok(!isTflHostUrl('https://evil.com?x.tfl.gov.uk/') && !isTflHostUrl('https://evil.com#.tfl.gov.uk/')
  && !isTflHostUrl('https://x.tfl.gov.uk:@evil.com/') && !isTflHostUrl('https://tfl.gov.uk@evil.com/')
  && !isTflHostUrl('https://evil-tfl.gov.uk/') && !isTflHostUrl('https://evil.com/?u=https://tfl.gov.uk/'),
  'isTflHostUrl: query/fragment/userinfo/hyphen look-alikes are NOT trusted');
ok(!isTflHostUrl('https://tfl.gov.uk.evil.com/Submit'),
  'isTflHostUrl: a look-alike host (tfl.gov.uk.evil.com) is NOT trusted');
ok(!isTflHostUrl('https://nottfl.gov.uk/x') && !isTflHostUrl('') && !isTflHostUrl(null),
  'isTflHostUrl: non-TfL host, empty and null all rejected');

// --- TfL-43: isSignInHost — never capture on an identity/sign-in origin ---
ok(isSignInHost('account.tfl.gov.uk') && isSignInHost('login.example.com')
  && isSignInHost('auth.foo.com') && isSignInHost('signin.bar.com'),
  'isSignInHost: account/login/auth/signin subdomains all match');
ok(isSignInHost('lukeidp.b2clogin.com') && isSignInHost('tfl.B2CLOGIN.com'),
  'isSignInHost: any *.b2clogin.com (Azure AD B2C) matches, case-insensitive');
ok(!isSignInHost('contactless.tfl.gov.uk') && !isSignInHost('tfl.gov.uk') && !isSignInHost(''),
  'isSignInHost: ordinary TfL hosts and empty do not match');

// describeCapture runs the same redaction on the render path (defence in depth
// for any row already stored unredacted by an older build).
ok(describeCapture({ kind: 'fetch', method: 'GET', url: '/signin?otp=654321&next=/Apply', status: 302 })
  === '[fetch] GET /signin?otp=[redacted]&next=/Apply → 302',
  'describe: redacts a credential query param in the URL');

// --- the injected interceptor, run against a stub DOM ---
type Msg = NetCapture;
function runScript(over: {
  fetch?: any;
  XMLHttpRequest?: any;
  hostname?: string;
} = {}) {
  const posted: Msg[] = [];
  const submitListeners: Array<(ev: any) => void> = [];
  const win: any = {
    ReactNativeWebView: { postMessage: (s: string) => posted.push(JSON.parse(s)) },
    location: { href: 'https://contactless.tfl.gov.uk/DelayRepay', hostname: over.hostname ?? 'contactless.tfl.gov.uk' },
    URLSearchParams: class {}, // instanceof checks only
    FormData: class {},
    document: {
      addEventListener: (type: string, fn: any) => { if (type === 'submit') submitListeners.push(fn); },
    },
  };
  win.fetch = over.fetch;
  win.XMLHttpRequest = over.XMLHttpRequest;
  // The script references `window` free; execute with it bound.
  // eslint-disable-next-line no-new-func
  new Function('window', buildNetCaptureScript())(win);
  const fireSubmit = (form: any) => submitListeners.forEach(fn => fn({ target: form }));
  return { win, posted, fireSubmit };
}

// fetch: POST body reported before the call, status after it resolves
async function fetchOrderTest() {
  const calls: any[] = [];
  let resolveFetch: (v: any) => void = () => {};
  const fetchStub = (input: any, init: any) => { calls.push({ input, init }); return new Promise(r => { resolveFetch = r; }); };
  const { win, posted } = runScript({ fetch: fetchStub });
  const p = win.fetch('https://contactless.tfl.gov.uk/DelayRepay/Submit', { method: 'POST', body: 'claimDate=2026-07-01&fromStation=X' });
  ok(calls.length === 1 && posted.length === 1 && posted[0].kind === 'fetch'
    && posted[0].method === 'POST' && posted[0].body === 'claimDate=2026-07-01&fromStation=X'
    && posted[0].status === undefined,
    'fetch: method + URL + body posted synchronously, before the request resolves');
  resolveFetch({ status: 200 });
  await p;
  ok(posted.length === 2 && posted[1].status === 200 && (posted[1].body ?? '') === '',
    'fetch: a status-only message follows once the promise resolves');
}

async function main() {
  await fetchOrderTest();

  // fetch: third-party call is ignored entirely, real fetch still happens
  {
    const calls: any[] = [];
    const { win, posted } = runScript({ fetch: (i: any) => { calls.push(i); return Promise.resolve({ status: 204 }); } });
    win.fetch('https://www.google-analytics.com/collect', { method: 'POST', body: 'x' });
    ok(calls.length === 1 && posted.length === 0,
      'fetch: third-party request passes through untouched and is not reported');
  }

  // XHR: open stashes, send posts method+url+body
  {
    const opened: any[] = [];
    const sent: any[] = [];
    class XHR {
      open(method: string, url: string) { opened.push({ method, url }); }
      send(body: any) { sent.push(body); }
    }
    const { win, posted } = runScript({ XMLHttpRequest: XHR });
    const x = new win.XMLHttpRequest();
    x.open('POST', '/DelayRepay/Api');
    x.send('claimRef=abc&amount=3.70');
    ok(opened.length === 1 && sent.length === 1 && posted.length === 1
      && posted[0].kind === 'xhr' && posted[0].method === 'POST'
      && posted[0].url === '/DelayRepay/Api' && posted[0].body === 'claimRef=abc&amount=3.70',
      'xhr: open+send are wrapped, request reported with body, original still runs');
  }

  // form submit: named fields serialised, password redacted, CSRF kept
  {
    const { win, posted, fireSubmit } = runScript();
    const form = {
      action: 'https://contactless.tfl.gov.uk/DelayRepay/Submit',
      method: 'post',
      elements: [
        { name: '__RequestVerificationToken', type: 'hidden', value: 'CSRF123' },
        { name: 'JourneyDate', type: 'text', value: '2026-07-01' },
        { name: 'Password', type: 'password', value: 'hunter2' },
      ],
    };
    fireSubmit(form);
    ok(posted.length === 1 && posted[0].kind === 'form'
      && posted[0].url === 'https://contactless.tfl.gov.uk/DelayRepay/Submit'
      && posted[0].body === '__RequestVerificationToken=[redacted]&JourneyDate=2026-07-01&Password=[redacted]',
      'form: named fields serialised, CSRF token name kept, token/password values redacted');
  }

  // form submit to a third-party action is ignored
  {
    const { posted, fireSubmit } = runScript();
    fireSubmit({ action: 'https://ads.example.com/x', method: 'post', elements: [{ name: 'a', value: '1' }] });
    ok(posted.length === 0, 'form: submit to a non-TfL action is not reported');
  }

  // programmatic form.submit() is captured even though it fires no submit event
  {
    const posted: Msg[] = [];
    let nativeSubmits = 0;
    class Form { submit() { nativeSubmits++; } }
    const win: any = {
      ReactNativeWebView: { postMessage: (s: string) => posted.push(JSON.parse(s)) },
      location: { href: 'https://tfl.gov.uk/fares/refunds/apply-for-a-service-delay-refund' },
      HTMLFormElement: Form,
      document: { addEventListener() {} },
    };
    new Function('window', buildNetCaptureScript())(win);
    const form: any = new win.HTMLFormElement();
    form.action = 'https://tfl.gov.uk/fares/refunds/apply-for-a-service-delay-refund';
    form.method = 'post';
    form.elements = [
      { name: '__RequestVerificationToken', type: 'hidden', value: 'CSRF9' },
      { name: 'DelayMinutes', type: 'text', value: '18' },
      { name: 'Password', type: 'password', value: 'nope' },
    ];
    form.submit();
    ok(nativeSubmits === 1 && posted.length === 1 && posted[0].kind === 'form'
      && posted[0].method === 'POST'
      && posted[0].body === '__RequestVerificationToken=[redacted]&DelayMinutes=18&Password=[redacted]',
      'form.submit(): programmatic submit captured (bypasses submit event) and still runs');
  }

  // navigator.sendBeacon to a TfL host is captured, original still called
  {
    const posted: Msg[] = [];
    let beaconArgs: any[] = [];
    const win: any = {
      ReactNativeWebView: { postMessage: (s: string) => posted.push(JSON.parse(s)) },
      location: { href: 'https://tfl.gov.uk/x' },
      navigator: { sendBeacon: (u: string, d: any) => { beaconArgs = [u, d]; return true; } },
      document: { addEventListener() {} },
    };
    new Function('window', buildNetCaptureScript())(win);
    const r = win.navigator.sendBeacon('https://tfl.gov.uk/DelayRepay/Beacon', 'a=1&b=2');
    ok(r === true && beaconArgs[0] === 'https://tfl.gov.uk/DelayRepay/Beacon'
      && posted.length === 1 && posted[0].kind === 'beacon' && posted[0].method === 'POST'
      && posted[0].body === 'a=1&b=2',
      'sendBeacon: TfL beacon captured, original still called and its return preserved');
  }

  // a third-party beacon is ignored (worthy filter), original still called
  {
    const posted: Msg[] = [];
    let called = false;
    const win: any = {
      ReactNativeWebView: { postMessage: (s: string) => posted.push(JSON.parse(s)) },
      location: { href: 'https://tfl.gov.uk/x' },
      navigator: { sendBeacon: () => { called = true; return true; } },
      document: { addEventListener() {} },
    };
    new Function('window', buildNetCaptureScript())(win);
    win.navigator.sendBeacon('https://analytics.example.com/b', 'x=1');
    ok(called && posted.length === 0, 'sendBeacon: third-party beacon passes through and is not reported');
  }

  // double injection is a no-op (window flag)
  {
    const posted: Msg[] = [];
    const win: any = { ReactNativeWebView: { postMessage: (s: string) => posted.push(JSON.parse(s)) }, document: { addEventListener() {} } };
    let n = 0;
    win.fetch = () => { n++; return Promise.resolve({ status: 200 }); };
    new Function('window', buildNetCaptureScript())(win);
    const patched = win.fetch;
    new Function('window', buildNetCaptureScript())(win);
    ok(win.fetch === patched, 'inject: second injection leaves the first patch in place (window flag)');
  }

  // XHR string body with password field is redacted at the choke point
  {
    const sent: any[] = [];
    class XHR {
      open(method: string, url: string) { }
      send(body: any) { sent.push(body); }
    }
    const { win, posted } = runScript({ XMLHttpRequest: XHR });
    const x = new win.XMLHttpRequest();
    x.open('POST', 'https://login.tfl.gov.uk/signin');
    x.send('username=luke&Password=hunter2&rememberMe=true');
    ok(posted.length === 1 && posted[0].body === 'username=luke&Password=[redacted]&rememberMe=true',
      'bodyText: string body — password field redacted, other fields kept');
  }

  // URLSearchParams body: password field redacted via same choke point
  {
    const sent: any[] = [];
    class XHR {
      open(method: string, url: string) { }
      send(body: any) { sent.push(body); }
    }
    class URLSearchParamsStub {
      _str: string;
      constructor(s: string) { this._str = s; }
      toString() { return this._str; }
    }
    const { win, posted } = runScript({ XMLHttpRequest: XHR });
    win.URLSearchParams = URLSearchParamsStub;
    const x = new win.XMLHttpRequest();
    x.open('POST', 'https://login.tfl.gov.uk/signin');
    x.send(new URLSearchParamsStub('grant_type=password&username=luke&password=secret'));
    ok(posted.length === 1 && posted[0].body === 'grant_type=password&username=luke&password=[redacted]',
      'bodyText: URLSearchParams body — password field redacted via unified choke point');
  }

  // secret() expansion: MFA code and other credential fields are redacted
  // Reproduces the exact leaked value from Luke's real session (TfL-LOG-REDACT rework).
  {
    const sent: any[] = [];
    class XHR {
      open(_m: string, _u: string) { }
      send(body: any) { sent.push(body); }
    }
    const { win, posted } = runScript({ XMLHttpRequest: XHR });
    const x = new win.XMLHttpRequest();
    x.open('POST', 'https://account.tfl.gov.uk/signin');
    x.send('client_id=app&mfaVerificationCode=127230&csrf_token=xyzzy&username=luke&token=Bearer99&otp=654321&journeyDate=2026-07-01');
    ok(posted.length === 1 && posted[0].body ===
      'client_id=app&mfaVerificationCode=[redacted]&csrf_token=[redacted]&username=luke&token=[redacted]&otp=[redacted]&journeyDate=2026-07-01',
      'secret: mfaVerificationCode, csrf_token, token, otp all redacted; client_id and journeyDate kept');
  }

  // secret() — pwd variant and `code` as a whole word
  {
    const sent: any[] = [];
    class XHR {
      open(_m: string, _u: string) { }
      send(body: any) { sent.push(body); }
    }
    const { win, posted } = runScript({ XMLHttpRequest: XHR });
    const x = new win.XMLHttpRequest();
    x.open('POST', 'https://account.tfl.gov.uk/signin');
    x.send('pwd=hunter2&code=123&postcode=SW1A1AA');
    // `code` matches \bcode\b; `postcode` does NOT (no word boundary on right side of "code" in "postcode")
    ok(posted.length === 1 && posted[0].body ===
      'pwd=[redacted]&code=[redacted]&postcode=SW1A1AA',
      'secret: pwd and standalone code redacted; postcode kept (no word boundary match)');
  }

  // injected script redacts a credential query param in the captured URL
  {
    const sent: any[] = [];
    class XHR {
      open(_m: string, _u: string) { }
      send(body: any) { sent.push(body); }
    }
    const { win, posted } = runScript({ XMLHttpRequest: XHR });
    const x = new win.XMLHttpRequest();
    x.open('GET', 'https://account.tfl.gov.uk/signin?__RequestVerificationToken=CfDJ8abc&next=%2FApply');
    x.send(null);
    ok(posted.length === 1
      && posted[0].url === 'https://account.tfl.gov.uk/signin?__RequestVerificationToken=[redacted]&next=%2FApply',
      'inject: a token in the request URL is redacted at the post() choke point');
  }

  // TfL-43: the capture refuses to install on a sign-in / identity frame — any
  // request made there is never seen, so credentials cannot be captured at all.
  {
    class XHR {
      open(_m: string, _u: string) { }
      send(_body: any) { }
    }
    const { win, posted } = runScript({ XMLHttpRequest: XHR, hostname: 'account.tfl.gov.uk' });
    const x = new win.XMLHttpRequest();
    x.open('POST', 'https://account.tfl.gov.uk/signin');
    x.send('username=luke&password=hunter2');
    // XHR.prototype was never wrapped (guard returned before patching), so even
    // a non-redacted body produces no post at all.
    ok(posted.length === 0,
      'inject: capture does NOT install on a sign-in host (account.*) — nothing posted');
  }

  // TfL-43: and it DOES install on an ordinary TfL frame (b2clogin check is for
  // identity hosts only, not the fares/contactless origins we read).
  {
    const sent: any[] = [];
    class XHR {
      open(_m: string, _u: string) { }
      send(body: any) { sent.push(body); }
    }
    const { win, posted } = runScript({ XMLHttpRequest: XHR, hostname: 'contactless.tfl.gov.uk' });
    const x = new win.XMLHttpRequest();
    x.open('POST', 'https://contactless.tfl.gov.uk/DelayRepay/Submit');
    x.send('journeyDate=2026-07-01');
    ok(posted.length === 1 && posted[0].url === 'https://contactless.tfl.gov.uk/DelayRepay/Submit',
      'inject: capture DOES install on an ordinary TfL host (contactless.*)');
  }

  console.log(`\n${passed} assertions passed`);
}

main().catch(e => { console.error(e); process.exit(1); });
