// TfL-44: batch claiming — file several Delay Repay claims in one sitting.
//
// Three stages on one screen: pick the journeys, run the queue in ONE
// WebView that stays open (so card selection and TfL's session carry over
// between claims), then a summary. The queue logic and every side effect it
// triggers live in claims/batch-queue.ts (pure, node-tested); this screen only
// interprets those effects against the WebView and the claims table.
//
// Design principles hold: the user signs in on TfL's own pages, ticks the
// reCAPTCHA and presses TfL's Submit for every claim. Nothing here submits.
import * as Haptics from 'expo-haptics';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';
import {
  batchSummary, currentItem, START_URL, startBatch, stepBatch,
  type BatchEffect, type BatchEvent, type BatchItem, type BatchState,
} from '../claims/batch-queue';
import { buildApplyPlan, buildDirectFillScript } from '../claims/apply-fill';
import { buildCardSelectScript, PREFERRED_CARD_KEY } from '../claims/card-select';
import { buildClaimConfirmScanScript } from '../claims/claim-confirm-scan';
import { getClaim, markClaimed, unmarkClaimed } from '../claims/db';
import type { Assessment } from '../eligibility/engine';
import { appendAudit, AUDIT_LOG_KEY } from '../journeys/audit-log';
import { isTflHostUrl, redactUrlsInText } from '../journeys/claim-capture';
import { CSV_LOG_KEY } from '../journeys/autofetch';
import { getMeta, setMeta, type StoredJourney } from '../journeys/db';
import { primaryCardDisplayId } from '../journeys/direct-csv';
import { formatGBP } from '../format';
import { colors, spacing } from '../theme';

interface Props {
  candidates: BatchItem[];
  journeyById: Map<number, StoredJourney>;
  assessments: Map<number, Assessment>;
  onDone: () => void;
}

// Same capture as ClaimWebScreen (TfL-37): the Error page's visible text goes
// to the log so a refused claim carries TfL's reason.
const ERROR_PAGE_CAPTURE_SCRIPT = `(function(){
  try {
    var el = document.querySelector('main') || document.body;
    var txt = (el && el.innerText ? el.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 1800);
    window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'claim-error-page', text: txt }));
  } catch (e) { }
})(); true;`;

/** Only TfL's own pages may drive the queue (review §1.4). */
// Hermes' URL polyfill doesn't reliably implement .hostname, so use the shared
// pure host check (HTTPS, exact tfl.gov.uk host, no userinfo) instead of new URL().
const fromTfl = (url: unknown): boolean => isTflHostUrl(url);

const shortDate = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dt.getUTCDay()]} ${d} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]}`;
};
const cardLabel = (i: BatchItem) => (i.last4 ? `Card •• ${i.last4}` : (i.card ?? 'Card unknown'));

export default function BatchClaimScreen({ candidates, journeyById, assessments, onDone }: Props) {
  const [stage, setStage] = useState<'pick' | 'run'>('pick');
  const [chosen, setChosen] = useState<Set<number>>(() => new Set(candidates.map(c => c.journeyId)));
  const [state, setState] = useState<BatchState>(() => startBatch([]));
  const [errorText, setErrorText] = useState<string | null>(null);
  const stateRef = useRef(state);
  const webRef = useRef<WebView>(null);

  const recordAudit = (tag: string, detail?: string) => {
    try { setMeta(AUDIT_LOG_KEY, appendAudit(getMeta(AUDIT_LOG_KEY), { at: new Date().toISOString(), tag, detail: detail == null ? detail : redactUrlsInText(detail) })); } catch { /* log only */ }
  };

  // The learned / statement-mined card id makes card-select skip the last-4
  // check (it wins outright), so only trust it when the whole batch is on one
  // card. With several cards, last-4 matching decides, or the user taps.
  const preferredCardId = useMemo(() => {
    const cards = new Set(candidates.filter(c => chosen.has(c.journeyId)).map(c => c.last4));
    if (cards.size !== 1) return null;
    const learned = getMeta(PREFERRED_CARD_KEY);
    if (learned && /^[0-9a-fA-F]{32}$/.test(learned)) return learned;
    return primaryCardDisplayId(getMeta(CSV_LOG_KEY));
  }, [candidates, chosen]);

  const runEffects = useCallback((effects: BatchEffect[], s: BatchState) => {
    const item = currentItem(s);
    for (const fx of effects) {
      if (fx.kind === 'navigate') {
        webRef.current?.injectJavaScript(`window.location.href = ${JSON.stringify(fx.url)}; true;`);
      } else if (fx.kind === 'inject') {
        if (fx.script === 'card-select') {
          webRef.current?.injectJavaScript(buildCardSelectScript(preferredCardId, item?.last4 ?? '', item?.cardDisplayId ?? null));
        } else if (fx.script === 'fill' && item) {
          const journey = journeyById.get(item.journeyId);
          if (journey) {
            const plan = buildApplyPlan(journey, assessments.get(item.journeyId));
            webRef.current?.injectJavaScript(buildDirectFillScript(plan.fields));
          }
        } else if (fx.script === 'error-capture') {
          webRef.current?.injectJavaScript(ERROR_PAGE_CAPTURE_SCRIPT);
        }
      } else if (fx.kind === 'record-claim') {
        // Never overwrite an existing claim row: markClaimed is INSERT OR
        // REPLACE and would reset a paid claim (review §3.2).
        if (!getClaim(fx.journeyId)) markClaimed(fx.journeyId, fx.value);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } else if (fx.kind === 'unrecord-claim') {
        const c = getClaim(fx.journeyId);
        if (c && c.status === 'claimed') unmarkClaimed(fx.journeyId);
      }
    }
  }, [assessments, journeyById, preferredCardId]);

  const dispatch = useCallback((e: BatchEvent) => {
    const prev = stateRef.current;
    const { state: next, effects } = stepBatch(prev, e);
    if (next === prev && effects.length === 0) return;
    stateRef.current = next;
    setState(next);
    if (next.phase !== prev.phase || next.index !== prev.index) {
      recordAudit('batch', `${e.type} → ${next.phase} (${next.index + 1}/${next.items.length})`);
    }
    if (next.phase !== 'error') setErrorText(null);
    runEffects(effects, next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runEffects]);

  const start = () => {
    const items = candidates.filter(c => chosen.has(c.journeyId));
    if (!items.length) return;
    const s = startBatch(items);
    stateRef.current = s;
    setState(s);
    recordAudit('batch-start', `${items.length} claim(s)`);
    setStage('run');
  };

  const onMessage = (event: any) => {
    if (!fromTfl(event?.nativeEvent?.url)) return;
    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg.type === 'claim-confirmation') { dispatch({ type: 'confirmation' }); return; }
      if (msg.type === 'card-select') {
        recordAudit('batch-card-select', msg.ok ? String(msg.stage ?? 'ok') : `failed:${msg.reason ?? 'unknown'}`);
        if (msg.ok && msg.stage === 'posting') return; // wait for 'selected' or a failure
        dispatch({ type: 'card-selected', ok: !!msg.ok });
        return;
      }
      if (msg.type === 'claim-error-page') {
        const text = String(msg.text ?? '').slice(0, 300);
        recordAudit('batch-claim-error', text || '(no text on error page)');
        setErrorText(text || null);
      }
    } catch { /* not ours */ }
  };

  // ── Pick ─────────────────────────────────────────────────────────────────
  if (stage === 'pick') {
    const picked = candidates.filter(c => chosen.has(c.journeyId));
    const total = picked.reduce((t, c) => t + (c.value ?? 0), 0);
    const groups: { label: string; items: BatchItem[] }[] = [];
    for (const c of candidates) {
      const label = cardLabel(c);
      const g = groups.find(x => x.label === label);
      if (g) g.items.push(c); else groups.push({ label, items: [c] });
    }
    const toggle = (id: number) => setChosen(prev => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id); else n.add(id);
      return n;
    });
    return (
      <View style={styles.container}>
        <Pressable onPress={onDone} hitSlop={12}><Text style={styles.back}>‹ Home</Text></Pressable>
        <Text style={styles.title}>Claim all due</Text>
        <Text style={styles.sub}>We open each TfL form in turn and fill it. You tick the captcha and press Submit on every one.</Text>
        <ScrollView style={styles.flex}>
          {groups.map(g => (
            <View key={g.label}>
              <Text style={styles.section}>{g.label.toUpperCase()}</Text>
              <View style={styles.card}>
                {g.items.map((c, i) => {
                  const on = chosen.has(c.journeyId);
                  return (
                    <Pressable
                      key={c.journeyId}
                      style={[styles.row, i > 0 && styles.rowBorder]}
                      onPress={() => toggle(c.journeyId)}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: on }}
                    >
                      <View style={[styles.box, on && styles.boxOn]}>{on && <Text style={styles.tick}>✓</Text>}</View>
                      <View style={styles.flex}>
                        <Text style={styles.route} numberOfLines={1}>{c.origin} → {c.destination}</Text>
                        <Text style={[styles.meta, c.daysLeft <= 3 && styles.urgent]}>
                          {shortDate(c.date)} · {c.daysLeft === 0 ? 'last day' : `${c.daysLeft} day${c.daysLeft === 1 ? '' : 's'} left`}
                        </Text>
                      </View>
                      {c.value != null && <Text style={styles.amount}>{formatGBP(c.value)}</Text>}
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ))}
          <Text style={styles.hint}>Overcharge corrections use a different TfL form, so they're still claimed one at a time.</Text>
        </ScrollView>
        <View style={styles.footer}>
          <View style={styles.footerRow}>
            <Text style={styles.meta}>{picked.length} claim{picked.length === 1 ? '' : 's'}</Text>
            <Text style={styles.amount}>{formatGBP(total)}</Text>
          </View>
          <Pressable style={[styles.primary, !picked.length && styles.disabled]} onPress={start} disabled={!picked.length}>
            <Text style={styles.primaryText}>Start claiming</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  // ── Summary ──────────────────────────────────────────────────────────────
  if (state.phase === 'done') {
    const sum = batchSummary(state);
    return (
      <View style={styles.container}>
        <Text style={[styles.title, { marginTop: spacing.l }]}>
          {sum.submitted.length} claim{sum.submitted.length === 1 ? '' : 's'} submitted
        </Text>
        <Text style={styles.sub}>
          {sum.submitted.length ? `${formatGBP(sum.value)} on its way. TfL usually pays within 5 working days.` : 'Nothing was submitted this time.'}
        </Text>
        <View style={styles.card}>
          {state.items.map((i, n) => {
            const o = state.outcomes[i.journeyId];
            return (
              <View key={i.journeyId} style={[styles.row, n > 0 && styles.rowBorder]}>
                <Text style={[styles.route, styles.flex, !o || o === 'skipped' ? styles.dim : null]} numberOfLines={1}>
                  {o === 'submitted' ? '✓ ' : '– '}{i.origin} → {i.destination}{o === 'submitted' ? '' : o === 'skipped' ? ' · skipped' : ' · not started'}
                </Text>
                {i.value != null && <Text style={styles.amount}>{formatGBP(i.value)}</Text>}
              </View>
            );
          })}
        </View>
        <Text style={styles.hint}>Anything not submitted stays on Home with its deadline.</Text>
        <View style={styles.flex} />
        <Pressable style={styles.primary} onPress={onDone}><Text style={styles.primaryText}>Done</Text></Pressable>
      </View>
    );
  }

  // ── Run ──────────────────────────────────────────────────────────────────
  const item = currentItem(state);
  const n = state.items.length;
  const next = state.items[state.index + 1];
  const panel = (() => {
    switch (state.phase) {
      case 'signin':
        return <Text style={styles.panelText}>TfL signed you out. Sign in on TfL's page; we'll carry on from claim {state.index + 1}.</Text>;
      case 'needs-card':
        return <Text style={styles.panelText}>We couldn't tell which card this journey was on. Tap the right card, then "claim for a service delay".</Text>;
      case 'filling':
        return <Text style={styles.panelText}>Filled. Check the details, tick "I'm not a robot", then press Submit on TfL's page.</Text>;
      case 'error':
        return (
          <View style={styles.panelCol}>
            <Text style={styles.panelText}>TfL showed an error for this claim.{errorText ? ` "${errorText.slice(0, 140)}"` : ''}</Text>
            <View style={styles.footerRow}>
              <Pressable style={styles.secondary} onPress={() => dispatch({ type: 'retry' })}><Text style={styles.secondaryText}>Try again</Text></Pressable>
              <Pressable style={styles.secondary} onPress={() => dispatch({ type: 'skip' })}><Text style={styles.secondaryText}>Skip</Text></Pressable>
            </View>
          </View>
        );
      case 'submitted':
        return (
          <View style={styles.panelCol}>
            <Text style={styles.route}>✓ Claim {state.index + 1} recorded{item?.value != null ? ` · ${formatGBP(item.value)}` : ''}</Text>
            {next && <Text style={styles.meta}>Up next: {next.origin} → {next.destination} · {cardLabel(next)}</Text>}
            <Pressable style={styles.primary} onPress={() => dispatch({ type: 'next' })}>
              <Text style={styles.primaryText}>{next ? 'Next claim' : 'Finish'}</Text>
            </Pressable>
            <View style={styles.footerRow}>
              <Pressable onPress={() => dispatch({ type: 'undo' })} hitSlop={8}><Text style={styles.link}>It didn't go through</Text></Pressable>
              {next && <Pressable onPress={() => dispatch({ type: 'stop' })} hitSlop={8}><Text style={styles.link}>Stop here</Text></Pressable>}
            </View>
          </View>
        );
      default:
        return <Text style={styles.panelText}>Opening TfL…</Text>;
    }
  })();

  return (
    <View style={styles.container}>
      <View style={styles.topBar}>
        <Pressable onPress={() => dispatch({ type: 'stop' })} hitSlop={12}><Text style={styles.link}>Stop</Text></Pressable>
        <Text style={styles.topTitle}>Claim {Math.min(state.index + 1, n)} of {n}</Text>
        <Pressable onPress={() => dispatch({ type: 'skip' })} hitSlop={12} disabled={state.phase === 'submitted'}>
          <Text style={[styles.link, state.phase === 'submitted' && styles.dim]}>Skip</Text>
        </Pressable>
      </View>
      <View style={styles.segments}>
        {state.items.map((i, k) => (
          <View
            key={i.journeyId}
            style={[styles.segment, k < state.index && styles.segDone, k === state.index && styles.segActive]}
          />
        ))}
      </View>
      {item && (
        <View style={styles.itemRow}>
          <View style={styles.flex}>
            <Text style={styles.route} numberOfLines={1}>{item.origin} → {item.destination}</Text>
            <Text style={styles.meta}>{shortDate(item.date)} · {cardLabel(item)}</Text>
          </View>
          {item.value != null && <Text style={styles.amount}>{formatGBP(item.value)}</Text>}
        </View>
      )}
      <WebView
        ref={webRef}
        source={{ uri: START_URL }}
        style={styles.web}
        onMessage={onMessage}
        // Confirmation scan only — no traffic capture in batch mode (review §1.2).
        injectedJavaScript={buildClaimConfirmScanScript()}
        injectedJavaScriptForMainFrameOnly={false}
        // Effects that inject run from onLoadEnd: iOS drops injectJavaScript
        // issued at nav-commit time, before the page's JS context exists (TfL-30).
        onLoadEnd={(e: { nativeEvent?: { url?: string } }) => {
          const url = String(e?.nativeEvent?.url ?? '');
          if (url) dispatch({ type: 'loaded', url });
        }}
        sharedCookiesEnabled={true}
        incognito={false}
      />
      <View style={styles.panel}>{panel}</View>
      <Text style={styles.footnote}>You sign in and submit on TfL's site. This app never stores your TfL login or submits for you.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: spacing.m },
  flex: { flex: 1 },
  back: { color: colors.accentBright, fontSize: 17, marginTop: spacing.s, marginBottom: spacing.s },
  title: { color: colors.text, fontSize: 24, fontWeight: '700' },
  sub: { color: colors.textDim, fontSize: 14, marginTop: spacing.xs, marginBottom: spacing.m, lineHeight: 20 },
  section: { color: colors.textDim, fontSize: 12, fontWeight: '600', letterSpacing: 0.6, marginTop: spacing.m, marginBottom: spacing.s },
  card: { backgroundColor: colors.card, borderColor: colors.cardBorder, borderWidth: 1, borderRadius: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.s, padding: spacing.m, minHeight: 56 },
  rowBorder: { borderTopWidth: 1, borderTopColor: colors.cardBorder },
  box: { width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: colors.textDim, alignItems: 'center', justifyContent: 'center' },
  boxOn: { backgroundColor: colors.accentBright, borderColor: colors.accentBright },
  tick: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  route: { color: colors.text, fontSize: 15, fontWeight: '600' },
  meta: { color: colors.textDim, fontSize: 13, marginTop: 2 },
  urgent: { color: colors.warn, fontWeight: '600' },
  amount: { color: colors.text, fontSize: 15, fontWeight: '600' },
  dim: { color: colors.textDim },
  hint: { color: colors.textDim, fontSize: 13, marginTop: spacing.m, lineHeight: 18 },
  footer: { paddingVertical: spacing.m, gap: spacing.s },
  footerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.s },
  primary: { backgroundColor: colors.accentBright, borderRadius: 12, minHeight: 50, alignItems: 'center', justifyContent: 'center', marginBottom: spacing.s },
  primaryText: { color: '#FFFFFF', fontSize: 16, fontWeight: '600' },
  disabled: { opacity: 0.4 },
  secondary: { flex: 1, borderColor: colors.cardBorder, borderWidth: 1, borderRadius: 10, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  secondaryText: { color: colors.text, fontSize: 14, fontWeight: '600' },
  link: { color: colors.accentBright, fontSize: 15, fontWeight: '600' },
  topBar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: spacing.s },
  topTitle: { color: colors.text, fontSize: 16, fontWeight: '700' },
  segments: { flexDirection: 'row', gap: 4, marginBottom: spacing.s },
  segment: { flex: 1, height: 4, borderRadius: 2, backgroundColor: colors.cardBorder },
  segDone: { backgroundColor: colors.text },
  segActive: { backgroundColor: colors.accentBright },
  itemRow: { flexDirection: 'row', alignItems: 'center', marginBottom: spacing.s },
  web: { flex: 1, borderRadius: 8 },
  panel: { paddingVertical: spacing.m },
  panelCol: { gap: spacing.s },
  panelText: { color: colors.text, fontSize: 14, lineHeight: 20 },
  footnote: { color: colors.textDim, fontSize: 11, marginBottom: spacing.s },
});
