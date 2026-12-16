// TfL-OVERCHARGE-CLAIM: in-app browser for contactless max-fare corrections.
//
// Opens contactless.tfl.gov.uk in a WebView sharing the same signed-in session
// as the delay-repay claim flow. After OAuth login we steer to MyCards; from
// there the user navigates to their card → Incomplete journeys → selects the
// trip. When the "Complete my journey" form is detected by URL, the fill script
// is injected automatically with the exit station inferred from the journey
// pattern. On DOM mismatch (filled=0) we fall back to copy chips. The user
// always reviews and submits on TfL's own page — no unattended submission.
//
// TfL-OVERCHARGE-AUTO extensions:
//   - Auto-fill on Complete-my-journey URL detection (buildCompleteJourneyFillScript)
//   - "Fill form" manual trigger button for SPA pages where the URL doesn't change
//   - Confirmation-page banner (URL-based detection)
//   - "Share log" button to export the audit trail for form-field discovery
import * as Clipboard from 'expo-clipboard';
import React, { useRef, useState } from 'react';
import { Pressable, ScrollView, Share, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';
import {
  buildCompleteJourneyFillScript,
  isCompleteJourneyConfirmPage,
  isCompleteJourneyFormPage,
} from '../claims/complete-journey-fill';
import { buildNetCaptureScript, describeCapture, isTflHostUrl, redactUrlsInText } from '../journeys/claim-capture';
import { DIAGNOSTICS_ENABLED } from '../diagnostics';
import { appendAudit, AUDIT_LOG_KEY, clearedAudit, formatAudit, parseAudit } from '../journeys/audit-log';
import { getClaim, markClaimed } from '../claims/db';
import { getMeta, setMeta } from '../journeys/db';
import type { StoredJourney } from '../journeys/db';
import type { OverchargeCandidate } from '../journeys/incomplete-fare';
import { formatDay, formatGBP } from '../format';
import { colors, spacing } from '../theme';
import { buildCjNavScanScript } from '../claims/cj-nav-scan';
import { CONTACTLESS_CARDS_URL, correctableJourneysUrl, isCorrectableJourneysPage, overchargeSteerUrl } from '../claims/overcharge-steer';

interface Props {
  journey: StoredJourney;
  overcharge: OverchargeCandidate | undefined;
  onDone: () => void;
}

interface Chip {
  key: string;
  label: string;
  value: string;
}

type AutoFillState = 'idle' | 'filling' | 'filled' | 'fallback' | 'on-confirm';

function buildChips(journey: StoredJourney, overcharge: OverchargeCandidate | undefined): Chip[] {
  const chips: Chip[] = [
    { key: 'date', label: 'Journey date', value: formatDay(journey.date) },
    { key: 'entry', label: 'Entry station', value: journey.origin },
  ];
  const exitStation = overcharge?.likelyDestination ?? journey.destination;
  if (exitStation) {
    chips.push({ key: 'dest', label: 'Exit station', value: exitStation });
  }
  const charge = overcharge?.charged ?? journey.charge;
  if (charge != null) {
    chips.push({ key: 'charged', label: 'Charged', value: formatGBP(charge) });
  }
  if (journey.tapInTime) {
    chips.push({ key: 'time', label: 'Tap-in time', value: journey.tapInTime });
  }
  return chips;
}

export default function OverchargeWebScreen({ journey, overcharge, onDone }: Props) {
  const webRef = useRef<WebView>(null);
  const chips = buildChips(journey, overcharge);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [canGoBack, setCanGoBack] = useState(false);
  const [autoFill, setAutoFill] = useState<AutoFillState>('idle');
  const [fillVia, setFillVia] = useState<string | null>(null);
  const [scanNote, setScanNote] = useState<string | null>(null);
  const [claimed, setClaimed] = useState(() => getClaim(journey.id) != null);
  const steerredRef = useRef(false);
  // Prevent re-injecting the fill script when navigating back to the form page.
  const fillInjectedRef = useRef(false);
  const scannerInjectedRef = useRef(false);

  const recordAudit = (tag: string, detail?: string) => {
    try {
      setMeta(AUDIT_LOG_KEY, appendAudit(getMeta(AUDIT_LOG_KEY), { at: new Date().toISOString(), tag, detail: detail == null ? detail : redactUrlsInText(detail) }));
    } catch { /* capture only */ }
  };

  // Strip sensitive query params from nav URLs before they hit the audit log.
  const SECRET_NAV_RE = /pass|pwd|secret|token|mfa|verificationcode|otp|\bcode\b|csrf/i;
  const redactNavUrl = (url: string): string => {
    try {
      const u = new URL(url);
      const safe = new URLSearchParams();
      u.searchParams.forEach((v, k) => { safe.set(k, SECRET_NAV_RE.test(k) ? '[redacted]' : v); });
      u.search = safe.toString();
      return u.toString();
    } catch { return url; }
  };

  const copy = async (chip: Chip) => {
    await Clipboard.setStringAsync(chip.value);
    setCopiedKey(chip.key);
    setTimeout(() => setCopiedKey(k => (k === chip.key ? null : k)), 1500);
  };

  const exitStation = overcharge?.likelyDestination ?? journey.destination ?? '';

  const injectFill = () => {
    if (!exitStation) {
      setAutoFill('fallback');
      return;
    }
    setAutoFill('filling');
    webRef.current?.injectJavaScript(buildCompleteJourneyFillScript({ exitStation }));
  };

  const shareLog = async () => {
    try {
      const entries = parseAudit(getMeta(AUDIT_LOG_KEY));
      await Share.share({ message: formatAudit(entries), title: 'TfL overcharge audit log' });
    } catch { /* share cancelled */ }
  };

  const wipeLog = () => {
    try { setMeta(AUDIT_LOG_KEY, clearedAudit()); } catch { /* wipe only */ }
  };

  const onMessage = (event: any) => {
    try {
      // Same TfL-only, fail-closed guard as the claim and refresh screens.
      if (!isTflHostUrl(String(event?.nativeEvent?.url ?? ''))) return;
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg.type === 'net-capture') {
        recordAudit('overcharge-capture', describeCapture(msg));
      }
      if (msg.type === 'cj-nav-result') {
        switch (msg.status) {
          case 'navigating': setScanNote('Navigating to your journey…'); break;
          case 'no-match':   setScanNote('Journey not found in the refund list — select it manually.'); break;
          case 'ambiguous':  setScanNote('Multiple matching journeys found — select yours manually.'); break;
          case 'no-links':   setScanNote('No refund links on this page — navigate to your journey manually.'); break;
          default:           setScanNote(null); break;
        }
      }
      if (msg.type === 'complete-journey-fill') {
        // Schema dump → audit log for post-hoc form-field discovery.
        if (msg.schema?.length) { recordAudit('cj-fill-schema', JSON.stringify(msg.schema).slice(0, 400)); }
        if (msg.error) { setAutoFill('fallback'); return; }
        const exitResult = Array.isArray(msg.results) ? msg.results.find((r: any) => r.field === 'exitStation') : null;
        const via = exitResult?.via ?? null;
        if (msg.filled > 0) {
          fillInjectedRef.current = true;
          setFillVia(via);
          setAutoFill('filled');
        } else {
          setFillVia(via);
          setAutoFill('fallback');
        }
      }
    } catch { /* not ours */ }
  };

  const fillNote = (() => {
    switch (autoFill) {
      case 'filling': return 'Filling form…';
      case 'filled': return fillVia === 'select'
        ? `Filled exit station (${exitStation}) via dropdown — check and submit.`
        : `Filled exit station (${exitStation}) — check and submit.`;
      case 'fallback': return exitStation
        ? fillVia === 'no-option'
          ? `Station "${exitStation}" not found in the dropdown — use the chips above to enter it manually.`
          : fillVia === 'nlc-text-input'
          ? `Station field expects a code — use the chips above to enter "${exitStation}" manually.`
          : `Couldn't find the station field — use the chips above to enter "${exitStation}" manually.`
        : 'No likely destination recorded — enter the exit station manually.';
      case 'on-confirm': return null; // handled by confirm banner
      default: return exitStation
        ? `Auto-fill ready: exit station "${exitStation}" will be filled when the form opens.`
        : null;
    }
  })();

  return (
    <View style={styles.container}>
      <View style={styles.topBar}>
        <Pressable onPress={onDone} hitSlop={12}>
          <Text style={styles.back}>✕</Text>
        </Pressable>
        <Pressable onPress={() => webRef.current?.goBack()} hitSlop={12} disabled={!canGoBack}>
          <Text style={[styles.back, !canGoBack && styles.backDisabled]}>‹ Back</Text>
        </Pressable>
        <Text style={styles.topTitle} numberOfLines={1}>Correct fare · TfL contactless</Text>
        {__DEV__ ? (
          <>
            <Pressable onPress={shareLog} hitSlop={8}>
              <Text style={styles.shareLog}>Share log</Text>
            </Pressable>
            <Pressable onPress={wipeLog} hitSlop={8}>
              <Text style={styles.shareLog}>Wipe</Text>
            </Pressable>
          </>
        ) : null}
      </View>

      <Text style={styles.hint}>
        {journey.card
          ? 'Sign in — the refund list will open automatically and navigate to this journey.'
          : 'Sign in → pick your card → Incomplete journeys → select this trip.'}
        {exitStation ? ' The exit station will be filled for you.' : ''}
      </Text>
      {scanNote ? <Text style={styles.scanNote}>{scanNote}</Text> : null}

      <ScrollView
        horizontal
        style={styles.assistBar}
        contentContainerStyle={styles.assistContent}
        showsHorizontalScrollIndicator={false}
      >
        {exitStation ? (
          <Pressable
            style={[styles.fillButton, autoFill === 'filling' && styles.fillButtonBusy]}
            onPress={injectFill}
            disabled={autoFill === 'filling'}
          >
            <Text style={styles.fillButtonText}>
              {autoFill === 'filling' ? 'Filling…' : autoFill === 'filled' ? 'Re-fill' : 'Fill form'}
            </Text>
          </Pressable>
        ) : null}
        {chips.map(chip => (
          <Pressable key={chip.key} style={styles.chip} onPress={() => copy(chip)}>
            <Text style={styles.chipLabel}>{copiedKey === chip.key ? '✓ copied' : chip.label}</Text>
            <Text style={styles.chipValue} numberOfLines={1}>{chip.value}</Text>
          </Pressable>
        ))}
      </ScrollView>

      {fillNote ? <Text style={[styles.fillNote, autoFill === 'fallback' && styles.fillNoteWarn]}>{fillNote}</Text> : null}

      {!claimed ? (
        <Pressable
          style={styles.markCorrectedButton}
          onPress={() => { try { markClaimed(journey.id, null); setClaimed(true); } catch { /* db only */ } }}
          hitSlop={8}
        >
          <Text style={styles.markCorrectedText}>Mark as corrected</Text>
        </Pressable>
      ) : (
        <Text style={styles.markCorrectedDone}>✓ Correction recorded</Text>
      )}

      {autoFill === 'on-confirm' && (
        <View style={styles.confirmBanner}>
          <Text style={styles.confirmText}>Review the details below, then tap Submit on TfL's page.</Text>
        </View>
      )}

      <WebView
        ref={webRef}
        source={{ uri: journey.card ? correctableJourneysUrl(journey.card) : CONTACTLESS_CARDS_URL }}
        style={styles.web}
        onMessage={onMessage}
        // Traffic capture only on diagnostic (TestFlight) builds, as on the claim screen.
        injectedJavaScript={DIAGNOSTICS_ENABLED ? buildNetCaptureScript() : ''}
        injectedJavaScriptForMainFrameOnly={false}
        sharedCookiesEnabled={true}
        incognito={false}
        onNavigationStateChange={(nav: { url?: string; canGoBack?: boolean }) => {
          setCanGoBack(!!nav?.canGoBack);
          if (!nav?.url) return;
          const url = String(nav.url);
          recordAudit('overcharge-nav', redactNavUrl(url));

          // Re-arm after session-timeout → OAuth → MFA so the steer fires again
          // when TfL bounces the user back to Dashboard post-login.
          if (/signin|sign-in|login|oauth|b2c/i.test(url) || /account\.tfl\.gov\.uk/i.test(url)) {
            steerredRef.current = false;
            fillInjectedRef.current = false;
            scannerInjectedRef.current = false;
          }

          // Steer from Dashboard (or MyCards) → CorrectableJourneys after OAuth login.
          const target = overchargeSteerUrl(url, journey.card || undefined);
          if (target && !steerredRef.current) {
            steerredRef.current = true;
            webRef.current?.injectJavaScript(`window.location.href = ${JSON.stringify(target)}; true;`);
          }

          // Inject the journey matcher once the CorrectableJourneys list has loaded.
          if (isCorrectableJourneysPage(url) && !scannerInjectedRef.current) {
            scannerInjectedRef.current = true;
            webRef.current?.injectJavaScript(buildCjNavScanScript({ date: journey.date, origin: journey.origin }));
          }

          // Clear scan note when the user reaches the form (manual or scanner-navigated).
          if (isCompleteJourneyFormPage(url)) { setScanNote(null); }

          // Auto-fill when the "Complete my journey" form is detected.
          // fillInjectedRef prevents a re-inject on back navigation to the same form.
          if (isCompleteJourneyFormPage(url) && !fillInjectedRef.current) {
            injectFill();
          }

          // Confirmation page: show the review banner. Log kept — ConfirmRefund is
          // a review step, not terminal success; user may navigate back to the form.
          // Manual Wipe button exists in __DEV__ for lab cleanup.
          if (isCompleteJourneyConfirmPage(url)) {
            setAutoFill('on-confirm');
          }
        }}
      />
      <Text style={styles.footer}>
        You sign in and submit on TfL's site — this app never stores your TfL login.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  topBar: { flexDirection: 'row', alignItems: 'center', marginBottom: spacing.s },
  back: { color: colors.accentBright, fontSize: 17, marginRight: spacing.m },
  backDisabled: { opacity: 0.35 },
  topTitle: { color: colors.text, fontSize: 15, fontWeight: '700', flex: 1 },
  shareLog: { color: colors.textDim, fontSize: 13, marginLeft: spacing.s },
  hint: { color: colors.textDim, fontSize: 12, lineHeight: 16, marginBottom: spacing.s },
  assistBar: { flexGrow: 0, marginBottom: spacing.s },
  assistContent: { alignItems: 'center', paddingRight: spacing.m },
  fillButton: {
    backgroundColor: colors.accentBright,
    borderRadius: 8,
    paddingHorizontal: spacing.m,
    paddingVertical: 6,
    marginRight: spacing.s,
  },
  fillButtonBusy: { opacity: 0.55 },
  fillButtonText: { color: '#fff', fontSize: 13, fontWeight: '700' },
  chip: {
    backgroundColor: colors.card,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: spacing.s,
    paddingVertical: 4,
    marginRight: spacing.s,
    maxWidth: 160,
  },
  chipLabel: { color: colors.textDim, fontSize: 10, fontWeight: '700', textTransform: 'uppercase' },
  chipValue: { color: colors.text, fontSize: 13, fontWeight: '600' },
  scanNote: { color: colors.textDim, fontSize: 12, lineHeight: 16, marginBottom: spacing.s },
  fillNote: { color: colors.text, fontSize: 12, lineHeight: 16, marginBottom: spacing.s },
  fillNoteWarn: { color: colors.warn },
  markCorrectedButton: {
    borderColor: colors.good,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 8,
    alignItems: 'center',
    marginBottom: spacing.s,
  },
  markCorrectedText: { color: colors.good, fontSize: 13, fontWeight: '700' },
  markCorrectedDone: { color: colors.good, fontSize: 13, fontWeight: '600', textAlign: 'center', marginBottom: spacing.s },
  confirmBanner: {
    backgroundColor: colors.good,
    borderRadius: 10,
    padding: spacing.m,
    marginBottom: spacing.s,
    alignItems: 'center',
  },
  confirmText: { color: '#fff', fontSize: 14, fontWeight: '700', textAlign: 'center' },
  web: { flex: 1, borderRadius: 12, overflow: 'hidden', backgroundColor: '#fff' },
  footer: { color: colors.textDim, fontSize: 11, lineHeight: 15, marginTop: spacing.s },
});
