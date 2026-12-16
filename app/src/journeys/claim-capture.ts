// Claim traffic capture (TfL-20). Pure module — node-testable.
//
// Next step after importing journeys is FILING the Delay Repay claims, and
// the claim endpoint + payload shape are unknown. Guessing endpoints burned
// three builds in TfL-17/19, so this module doesn't guess: it records. In
// capture (Manual) mode the injected script below instruments the page's
// outbound traffic — fetch, XMLHttpRequest and form submissions — and posts
// each request back to the app, where it lands in the persistent audit log.
// The user then walks through ONE genuine claim on the TfL site; the log
// afterwards holds the claim's endpoint, method, CSRF token field names and
// full payload — everything a later build needs to post claims directly.
//
// Scope and safety:
// - Only tfl.gov.uk requests (or relative URLs, which are same-origin) are
//   reported — third-party analytics noise never reaches the log.
// - Statement CSV downloads are skipped: the TfL-19 capture-fetch path
//   already audits those, and their bodies are journey data, not claim shape.
// - Values of password-ish fields (name or input type matching /pass/i) are
//   redacted before anything leaves the page.
// - Bodies are truncated to BODY_CAP chars so one giant response can't bloat
//   the meta-table ring buffer.
//
// Script kept as ES5 source text (not a serialised function): Hermes'
// Function.prototype.toString returns "[bytecode]". The tests run this exact
// string against a stub DOM. Zero runtime imports, same as direct-csv.

/** Longest request body the capture will report, in characters. */
export const BODY_CAP = 3000;

/** Whether a captured URL is worth reporting: TfL's own hosts (any
 * subdomain — claims may live on account./contactless./www.tfl.gov.uk) or a
 * relative URL, minus the statement CSV downloads TfL-19 already audits. */
export function isCaptureWorthy(url: string): boolean {
  const u = String(url ?? '');
  if (u === '') return false;
  if (/\/Download\w*Csv/i.test(u)) return false;
  if (/^https?:\/\//i.test(u)) return isTflHost(hostOfUrl(u));
  return !/^(?:javascript|data|blob|about):/i.test(u); // relative → same-origin
}

/** Lower-case hostname of an absolute http(s) URL, or '' when there is none or
 * the authority carries userinfo (`user@host`, a classic look-alike trick).
 * The port is dropped. Mirrored inline in the injected script. Pure. */
export function hostOfUrl(url: unknown): string {
  const m = /^https?:\/\/([^/?#]*)/i.exec(String(url ?? ''));
  if (!m || m[1].indexOf('@') >= 0) return '';
  return m[1].replace(/:\d+$/, '').toLowerCase();
}

/** tfl.gov.uk itself or any subdomain of it — an exact host test, never a
 * substring match. Pure. */
export function isTflHost(host: string): boolean {
  return host === 'tfl.gov.uk' || /\.tfl\.gov\.uk$/.test(host);
}

/** Keys whose VALUE must never appear in a log — credentials, anti-forgery
 * tokens, one-time codes. Shared by the native render path and mirrored inline
 * in the injected ES5 script (which must stay self-contained). */
const SECRET_KEY = /pass|pwd|secret|token|mfa|verificationcode|otp|\bcode\b|csrf|assertion|saml|^(?:state|nonce|sid|session_state)$/i;

/** True when a query-string / form key names something sensitive. Pure. */
export function isSecretKey(name: unknown): boolean {
  return SECRET_KEY.test(String(name ?? ''));
}

/** Redact credential-ish query parameters from a URL so a captured or shared
 * log line can never leak a token in the query string (e.g. a TfL
 * __RequestVerificationToken or an OAuth ?code=). Path and benign params are
 * left intact; key=value pairs in the fragment get the same filter. Pure — no runtime imports. */
export function redactUrl(url: unknown): string {
  const u = String(url ?? '');
  const redactPairs = (part: string) => part.replace(/([^&=?#]+)=([^&]*)/g, (_m, k: string, v: string) => {
    let key = k;
    try { key = decodeURIComponent(k); } catch { /* keep raw */ }
    return SECRET_KEY.test(key) ? `${k}=[redacted]` : `${k}=${v}`;
  });
  const h = u.indexOf('#');
  const beforeFrag = h < 0 ? u : u.slice(0, h);
  // OAuth implicit / hybrid responses put id_token, access_token and code in
  // the FRAGMENT, so key=value pairs there are filtered too.
  const frag = h < 0 ? '' : '#' + redactPairs(u.slice(h + 1));
  const q = beforeFrag.indexOf('?');
  if (q < 0) return beforeFrag + frag;
  return `${beforeFrag.slice(0, q)}?${redactPairs(beforeFrag.slice(q + 1))}${frag}`;
}

/** Redact every http(s) URL embedded in free text (an audit-log detail line),
 * so the log has one choke point no matter which call site wrote the URL. Pure. */
export function redactUrlsInText(text: unknown): string {
  return String(text ?? '').replace(/https?:\/\/[^\s"'<>]+/gi, m => redactUrl(m));
}

/** Absolute URL on a TfL host (any subdomain). Used to gate which WebView
 * messages the app will trust. Pure. */
export function isTflHostUrl(url: unknown): boolean {
  // HTTPS only, and the host parsed out properly: the earlier substring regex
  // accepted https://evil.com?x.tfl.gov.uk/ and https://x.tfl.gov.uk:@evil.com/.
  const u = String(url ?? '');
  return /^https:\/\//i.test(u) && isTflHost(hostOfUrl(u));
}

/** True for a TfL identity / sign-in origin, where the traffic capture must
 * never install (the user types credentials there). The injected script checks
 * each frame's own hostname against the same rule. Pure. */
export function isSignInHost(hostname: unknown): boolean {
  const h = String(hostname ?? '').toLowerCase();
  return /^(account|login|auth|signin)\./.test(h) || /b2clogin\.com$/.test(h);
}

/** One captured request, as posted back by the injected script. */
export type NetCapture = {
  type: 'net-capture';
  kind: 'fetch' | 'xhr' | 'form' | 'beacon';
  method: string;
  url: string;
  body?: string;
  status?: number; // fetch only — posted in a second message once known
};

/** Render a capture as one audit-log detail line: method, URL, then the
 * body on its own line so the Log tab's share-as-text keeps it intact. */
export function describeCapture(msg: { kind?: unknown; method?: unknown; url?: unknown; body?: unknown; status?: unknown }): string {
  const head = `[${String(msg.kind ?? '?')}] ${String(msg.method ?? '?')} ${redactUrl(msg.url)}`
    + (typeof msg.status === 'number' ? ` → ${msg.status}` : '');
  const body = typeof msg.body === 'string' && msg.body !== '' ? msg.body.slice(0, BODY_CAP) : '';
  return body === '' ? head : `${head}\n${body}`;
}

/**
 * The injected interceptor. Installs once per page (navigation re-injects,
 * the window flag stops double-patching), then reports every worthy request:
 *
 * - fetch: method + URL + body posted synchronously BEFORE the real fetch —
 *   a claim POST often navigates away, and a message queued after would be
 *   lost with the page. The response status follows as a second message when
 *   (if) the promise resolves.
 * - XMLHttpRequest: open() stashes method/URL on the instance, send() posts
 *   them with the body.
 * - form submits: a capturing document listener serialises the form's named
 *   fields (hidden CSRF tokens included — those are the point) and posts
 *   action + method. Classic ASP.NET sites like TfL's post forms, not JSON.
 *   HTMLFormElement.prototype.submit is ALSO wrapped, because a programmatic
 *   form.submit() bypasses the submit event entirely (a common claim-wizard
 *   pattern that would otherwise be invisible).
 * - navigator.sendBeacon: some flows fire the final POST as a beacon.
 *
 * All frames are instrumented (the WebView sets main-frame-only false), so a
 * claim form rendered in an iframe is covered too.
 *
 * Every hook falls through to the original behaviour whatever happens — the
 * capture must never be able to break the user's real claim.
 */
export function buildNetCaptureScript(): string {
  return `(function () {
  try {
    var win = window;
    if (win.__tflNetCapture) { return; }
    win.__tflNetCapture = true;
    // TfL-43: never install the capture on a TfL identity / sign-in frame — that
    // is where the user types credentials. Each frame checks its OWN hostname
    // (injectedJavaScriptForMainFrameOnly is false, so this runs per frame).
    // Mirror of the native isSignInHost().
    try {
      var host = String((win.location && win.location.hostname) || '').toLowerCase();
      if (/^(account|login|auth|signin)\\./.test(host) || /b2clogin\\.com$/.test(host)) { return; }
    } catch (e) { }
    var CAP = ${BODY_CAP};
    var worthy = function (u) {
      u = String(u == null ? '' : u);
      if (u === '') { return false; }
      if (/\\/Download\\w*Csv/i.test(u)) { return false; }
      if (/^https?:\\/\\//i.test(u)) {
        // Mirror of hostOfUrl() + isTflHost(): parse the host, never substring-match.
        var hm = /^https?:\\/\\/([^\\/?#]*)/i.exec(u);
        if (!hm || hm[1].indexOf('@') >= 0) { return false; }
        var hh = hm[1].replace(/:\\d+$/, '').toLowerCase();
        return hh === 'tfl.gov.uk' || /\\.tfl\\.gov\\.uk$/.test(hh);
      }
      return !/^(?:javascript|data|blob|about):/i.test(u);
    };
    var secret = function (name, type) {
      return /pass|pwd|secret|token|mfa|verificationcode|otp|\\bcode\\b|csrf|assertion|saml|^(?:state|nonce|sid|session_state)$/i.test(String(name || ''))
        || /pass/i.test(String(type || ''));
    };
    var report = function (msg) {
      try {
        if (win.ReactNativeWebView) { win.ReactNativeWebView.postMessage(JSON.stringify(msg)); }
      } catch (e) { }
    };
    // Mirror of the native redactUrl(): strip credential-ish query params so a
    // token in a URL never leaves the page. Single choke-point for URLs, as the
    // body path below is the single choke-point for bodies.
    var redactUrl = function (u) {
      u = String(u == null ? '' : u);
      var pairs = function (part) {
        return part.replace(/([^&=?#]+)=([^&]*)/g, function (_, k, v) {
          var key; try { key = decodeURIComponent(k); } catch (e) { key = k; }
          return secret(key) ? k + '=[redacted]' : k + '=' + v;
        });
      };
      var h = u.indexOf('#');
      var before = h < 0 ? u : u.slice(0, h);
      var frag = h < 0 ? '' : '#' + pairs(u.slice(h + 1));
      var q = before.indexOf('?');
      if (q < 0) { return before + frag; }
      return before.slice(0, q) + '?' + pairs(before.slice(q + 1)) + frag;
    };
    var post = function (kind, method, url, body, status) {
      var msg = { type: 'net-capture', kind: kind, method: String(method || 'GET').toUpperCase(), url: redactUrl(url) };
      if (typeof body === 'string' && body !== '') { msg.body = body.slice(0, CAP); }
      if (typeof status === 'number') { msg.status = status; }
      report(msg);
    };
    var bodyText = function (b) {
      try {
        if (b == null) { return ''; }
        var s;
        if (typeof b === 'string') {
          s = b;
        } else if (win.URLSearchParams && b instanceof win.URLSearchParams) {
          s = b.toString();
        } else if (win.FormData && b instanceof win.FormData && b.forEach) {
          var parts = [];
          b.forEach(function (v, k) { parts.push(k + '=' + String(v)); });
          s = parts.join('&');
        } else {
          return Object.prototype.toString.call(b);
        }
        // Single choke-point: redact any key whose name suggests a credential.
        return s.replace(/([^&=]+)=([^&]*)/g, function (_, k, v) {
          return secret(k) ? k + '=[redacted]' : k + '=' + v;
        });
      } catch (e) { return '[unreadable body]'; }
    };
    var formBody = function (form) {
      var parts = [];
      try {
        if (form && form.elements) {
          for (var i = 0; i < form.elements.length; i++) {
            var el = form.elements[i];
            if (!el || !el.name) { continue; }
            parts.push(el.name + '=' + (secret(el.name, el.type) ? '[redacted]' : String(el.value == null ? '' : el.value)));
          }
        }
      } catch (e) { }
      return parts.join('&');
    };
    if (win.fetch) {
      var origFetch = win.fetch;
      win.fetch = function (input, init) {
        var method, url, body;
        try {
          url = input && input.url ? input.url : input;
          method = (init && init.method) || (input && input.method) || 'GET';
          body = bodyText(init && init.body);
          if (worthy(url)) { post('fetch', method, url, body); }
        } catch (e) { }
        var p = origFetch.apply(win, arguments);
        try {
          if (worthy(url) && p && p.then) {
            p.then(function (r) {
              try { post('fetch', method, url, '', r && r.status); } catch (e) { }
              return r;
            }, function () { });
          }
        } catch (e) { }
        return p;
      };
    }
    if (win.XMLHttpRequest && win.XMLHttpRequest.prototype && win.XMLHttpRequest.prototype.open) {
      var xp = win.XMLHttpRequest.prototype;
      var origOpen = xp.open;
      var origSend = xp.send;
      xp.open = function (method, url) {
        try { this.__cap = { method: method, url: url }; } catch (e) { }
        return origOpen.apply(this, arguments);
      };
      xp.send = function (body) {
        try {
          var c = this.__cap;
          if (c && worthy(c.url)) { post('xhr', c.method, c.url, bodyText(body)); }
        } catch (e) { }
        return origSend.apply(this, arguments);
      };
    }
    if (win.document && win.document.addEventListener) {
      win.document.addEventListener('submit', function (ev) {
        try {
          var form = ev && ev.target;
          if (!form || !form.elements) { return; }
          var action = form.action || (win.location && win.location.href) || '';
          if (!worthy(action)) { return; }
          post('form', form.method || 'GET', action, formBody(form));
        } catch (e) { }
      }, true);
    }
    // A programmatic form.submit() does NOT fire the submit event, so hook the
    // prototype method too — claim wizards often submit this way.
    if (win.HTMLFormElement && win.HTMLFormElement.prototype && win.HTMLFormElement.prototype.submit) {
      var fp = win.HTMLFormElement.prototype;
      var origSubmit = fp.submit;
      fp.submit = function () {
        try {
          var action = this.action || (win.location && win.location.href) || '';
          if (worthy(action)) { post('form', this.method || 'GET', action, formBody(this)); }
        } catch (e) { }
        return origSubmit.apply(this, arguments);
      };
    }
    if (win.navigator && win.navigator.sendBeacon) {
      var origBeacon = win.navigator.sendBeacon;
      win.navigator.sendBeacon = function (url, data) {
        try { if (worthy(url)) { post('beacon', 'POST', url, bodyText(data)); } } catch (e) { }
        return origBeacon.apply(win.navigator, arguments);
      };
    }
  } catch (e) { }
})(); true;`;
}
