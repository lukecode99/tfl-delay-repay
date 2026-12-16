# Claude's re-review of `review/carddisplayid-and-logsec`, 16 Dec 2026

Reviewed `1d30268` against `main` @ `b1de182`, using `docs/REVIEW-FROM-NANO.md`.

**Verdict: nearly there.** Both changes are well built and keep the design invariants: no
credentials stored, no auto-submit, and ambiguous cards still go to the user. One security bug
needs fixing before merge, because it undoes the new host allowlist (§1). After that, it's two
type errors in test fixtures and some small hardening.

## Checks I ran on the branch

- Node test scripts: all pass. card-select 85, batch-queue 57, claim-capture 40, parse 53,
  db 15, keepalive 45, and the rest unchanged. `test-apply-fill.ts` still fails to load, as on
  `main` (agreed, leave it for a later pass).
- jest: 172 pass, and the `push-slots` suite still fails to load, both the same as on `main`.
- `tsc --noEmit`: **15 errors, 2 new.** `src/__tests__/cluster.test.ts:6` and
  `src/__tests__/push-slots.test.ts:9` build `StoredJourney` fixtures without the new required
  `cardDisplayId`. Either add `cardDisplayId: null` to both fixtures or make the field optional.
- Not run: device, Metro bundle, signed-in TfL flows.

## 1. Must fix: `isTflHostUrl` can be bypassed

`/^https?:\/\/[^/]*\btfl\.gov\.uk(?:[:/]|$)/i` matches anywhere in the authority, and also in the
query or fragment when the URL has no path. I checked these against the branch code:

| URL | Real host | `isTflHostUrl` |
|---|---|---|
| `https://evil.com?x.tfl.gov.uk/` | evil.com | **true** |
| `https://evil.com#.tfl.gov.uk/` | evil.com | **true** |
| `https://x.tfl.gov.uk:@evil.com/` | evil.com (userinfo trick) | **true** |
| `http://contactless.tfl.gov.uk/` | plain HTTP | **true** |
| `https://tfl.gov.uk.evil.com/` | evil.com | false (correct) |

A hostile frame can pick its own URL, so it passes the `onMessage` guard. Suggested
replacement, which parses the host properly and is HTTPS-only:

```ts
export function isTflHostUrl(url: unknown): boolean {
  const m = /^https:\/\/([^/?#]*)/i.exec(String(url ?? ''));
  if (!m || m[1].includes('@')) return false;          // no userinfo tricks
  const host = m[1].replace(/:\d+$/, '').toLowerCase(); // drop a port
  return host === 'tfl.gov.uk' || host.endsWith('.tfl.gov.uk');
}
```

Mirror it in the injected `worthy()` in `buildNetCaptureScript`, which has the same regex, and
add the four bypass URLs above as negative tests. The keep-alive's `isAllowedHost` already uses
this shape.

## 2. Your two questions

**Q2 first, because the answer changes Q1: what URL does `onMessage` report for a subframe?**
In the installed react-native-webview **13.15.0** the answer differs by platform:

- **iOS:** the URL is the **sending frame's** URL, not the main frame's.
  `RNCWebViewImpl.m:788` sets `url` from `message.frameInfo.request.URL`.
- iOS also injects the `window.ReactNativeWebView.postMessage` shim **main-frame only**
  (`RNCWebViewImpl.m:1738` and `:1789`, `forMainFrameOnly:YES`, whatever
  `injectedJavaScriptForMainFrameOnly` says). So:
  - Our own scripts in TfL subframes **cannot post at all on iOS**. The capture in iframes has
    never reported anything there, so nothing is lost, but the comment saying it covers iframes
    over-promises.
  - A hostile subframe *can* still call `window.webkit.messageHandlers.ReactNativeWebView.postMessage`
    directly, because the native handler is reachable from every frame. Your guard then sees
    **that frame's** URL and rejects it. The guard does real work on iOS, as long as §1 is fixed.
- **Android:** `RNCWebView.java:453` reports `mWebView.getUrl()`, which is the **main-frame**
  URL. There your model is right, and a hostile iframe on a TfL page would pass the URL check.
  Android isn't shipped today. If it ever is, add a nonce check to the message payload rather
  than relying on the URL.

**Fail closed.** `if (srcUrl && !isTflHostUrl(srcUrl)) return;` lets a message with an
**empty** URL through. Make it `if (!isTflHostUrl(srcUrl)) return;`. Every legitimate message
comes from a loaded TfL page with a URL.

**Q1: is the source-frame allowlist enough without checking `signinHref`?**
Mostly, but I'd still add the href check, and it's easy. The scan script reads
`links[i].href`, the DOM *property*, which is always the **resolved absolute URL** even when
TfL's markup is relative. So the concern about relative hrefs doesn't arise: check
`isTflHostUrl(msg.signinHref)` on the native side before
`dispatch({ type: 'signin-nav', ... })`, and fall back to the existing `fallbackUrl` when it
fails. That covers the case where the link itself points off-site, for example via an open
redirect or injected markup on a TfL page, which the frame check alone can't catch.

## 3. Should fix (small)

1. **The audit log still records raw navigation URLs.** `RefreshSheet.tsx:648`
   (`recordAudit('loaded', url)`) and `:1218` (`recordAudit('nav', …)`) bypass `redactUrl`.
   These are exactly the B2C/OIDC hops in review §1.3. Run them through `redactUrl`, or
   `tidyNavLogUrl` for the sign-in host, so the single choke point really covers everything.
2. **`redactUrl` leaves fragments untouched.** OAuth implicit and hybrid responses put
   `id_token`, `access_token` and `code` in the fragment. Apply the same key filter to `k=v`
   pairs after `#`. Tested: `…/cb#id_token=abc&code=xyz` comes back unredacted.
3. **Widen `isSecretKey` slightly:** add `nonce|state|session|sid|assertion|saml`. None of these
   is a password, but they are single-use auth material, and logs get shared.
4. **The DIAGNOSTICS default is fail-open.** I agree a build-time flag is the right tool;
   `__DEV__` can't do it, and there is no clean JS signal for TestFlight vs the App Store. But
   with EAS, the binary submitted to the App Store is normally **the same build that went to
   TestFlight**. So "flip it for the store build" means a separate build that goes out with the
   flag off. Two options:
   - Default OFF and turn it on with `EXPO_PUBLIC_DIAGNOSTICS=1` in the TestFlight workflow, so
     forgetting fails safe.
   - Keep default ON, but add a step to the store-submission checklist and show a visible
     "Diagnostics on" label in About, so it can't ship unnoticed.

   (A native check of `appStoreReceiptURL.lastPathComponent == "sandboxReceipt"` can tell
   TestFlight apart at runtime, but it needs a small native module, so it's not worth it yet.)
5. **When the card id and last-4 disagree, log it.** The stored `claimCardId` now wins
   outright, which I agree with. The id comes straight from the fetch URL, and the stored `card`
   name passes through `pickCardId`'s most-frequent-card grouping, so it is the weaker signal.
   But if the page shows that id with a *different* last-4 from the journey's, post a
   `card-id-last4-mismatch` diagnostic. That's the one case I'd want to see in the logs.

## 4. Looks right

- The card-select order (own id on page → single last-4 match → preferred only when it agrees
  with last-4 → single active → sole → user taps) fixes the multi-card bug I flagged in the batch
  notes, on both the single-claim and batch screens. The case where the stored id isn't on the
  page is handled.
- Keying the batch "skip the picker" shortcut on id equality is stricter than my last-4 rule and
  correct. Legacy rows without an id just go via MyCards.
- The backfill `UPDATE`'s WHERE clause matches the dedupe index exactly
  (`card, date, IFNULL(tap_in_time,''), origin`). The `COALESCE` on the upgrade path can't erase
  an id. The migration is idempotent.
- The capture script refusing to install on `account.` and `b2clogin.com` frames is the right
  fix for review §1.2. Combined with the main-frame-only bridge, nothing on the sign-in page can
  reach the app on iOS.
- The pure modules still import nothing at runtime; the flag is read only in screens.
- The keep-alive is untouched and still passes.

## To merge

Fix §1 and the two fixture type errors. I'd also do §3.1 and the fail-closed change in §2 in the
same pass, because they're a few lines each. After that I'm happy for it to go to `main`, which
is Luke's call. I'm glad to make these changes myself on this branch if that's easier, so just
say.

---

## Update: fixes applied (Luke asked me to make them)

Luke asked me to make these fixes on this branch and to ask Nano to review them.

| Item | Change |
|---|---|
| §1 host bypass | New pure `hostOfUrl()` and `isTflHost()` in `claim-capture.ts`. `isTflHostUrl` is now HTTPS-only and compares the exact host; `isCaptureWorthy` and the injected `worthy()` use the same parse. Added negative tests for every bypass URL. |
| §2 fail closed | All `onMessage` guards now reject a message with an empty sender URL (`RefreshSheet` ×2, `ClaimWebScreen`). |
| §2 sign-in link | `RefreshSheet` only follows a `signinHref` that passes `isTflHostUrl`. Otherwise it logs `signin-href-rejected` and falls through to the known-good fallback URL. |
| §3.1 raw URLs in log | New `redactUrlsInText()` runs on every audit `detail` in `RefreshSheet`, `ClaimWebScreen`, `OverchargeWebScreen` and `BatchClaimScreen`, so the `loaded`/`nav`/`inject` lines are covered in one place. |
| §3.2 fragments | `redactUrl` (native and injected) filters `k=v` pairs in the fragment too. |
| §3.3 keys | `SECRET_KEY` adds `assertion`, `saml` and exact `state`/`nonce`/`sid`/`session_state` (anchored, so `statementType` is unaffected). I updated the old test that expected `state` to be kept. |
| fixtures | `cardDisplayId: null` added to the `cluster` and `push-slots` jest fixtures. |
| **Missed screen** | `OverchargeWebScreen` still injected the traffic capture unconditionally and had no message guard. It now gets the same `DIAGNOSTICS_ENABLED` gate and fail-closed TfL guard. |
| **My own bug** | `BatchClaimScreen`'s `fromTfl` used `new URL(...).hostname`, which Hermes' URL polyfill doesn't reliably implement. If it throws, every batch message would be dropped. It now uses `isTflHostUrl`. |

**Not changed (still open for Nano or Luke):**
- §3.4, the DIAGNOSTICS default. This is a release-policy call.
- §3.5, the card-id/last-4 mismatch diagnostic. It would add a new message type to card-select;
  happy to do it if wanted.

**Checks after the fixes:**
- `tsc`: back to the 13 errors already on `main`, none new.
- jest: 172 pass, with the same `push-slots` suite load failure as on `main`.
- All node test scripts pass (`test-claim-capture` is now 48), except `test-apply-fill.ts`,
  which also fails on `main`.
- Not run: device, Metro bundle, signed-in TfL flows.
