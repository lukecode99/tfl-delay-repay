// TfL session keep-alive host (TfL-45). See keepalive.ts for the why.
//
// Renders nothing visible. While a ping is due it mounts a 1×1 transparent
// WebView on KEEPALIVE_URL, watches where it ends up, then unmounts it. No
// script is injected, no message handler is attached, and navigation outside
// *.tfl.gov.uk is refused, so the page can't send the app anything.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { AUDIT_LOG_KEY, appendAudit } from '../journeys/audit-log';
import { getMeta, setMeta } from '../journeys/db';
import {
  KEEPALIVE_AUDIT_TAG, KEEPALIVE_URL, PING_SETTLE_MS, SESSION_TRACKER_KEY,
  classifyPing, initialSchedule, isAllowedHost, onForeground, onPingDone, onTflScreenClosed,
  parseTracker, shouldPing, trackPing, type PingResult, type Schedule,
} from './keepalive';

/** How often the schedule is re-checked. Pings themselves are PING_INTERVAL_MS apart. */
const TICK_MS = 30 * 1000;

function audit(detail: string) {
  try {
    setMeta(AUDIT_LOG_KEY, appendAudit(getMeta(AUDIT_LOG_KEY), { at: new Date().toISOString(), tag: KEEPALIVE_AUDIT_TAG, detail }));
  } catch { /* log only */ }
}

export default function KeepAlive({ tflScreenOpen }: { tflScreenOpen: boolean }) {
  const schedule = useRef<Schedule>(initialSchedule());
  const active = useRef(AppState.currentState === 'active');
  const [pingId, setPingId] = useState<number | null>(null);
  const urls = useRef<string[]>([]);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const screenOpen = useRef(tflScreenOpen);

  const pinging = useRef(false);

  const finish = useCallback((result: PingResult) => {
    if (!pinging.current) return; // already finished or cancelled
    if (settleTimer.current) { clearTimeout(settleTimer.current); settleTimer.current = null; }
    pinging.current = false;
    setPingId(null);
    schedule.current = onPingDone(schedule.current, result, Date.now());
    const { tracker, line } = trackPing(parseTracker(getMeta(SESSION_TRACKER_KEY)), result, new Date().toISOString());
    try { setMeta(SESSION_TRACKER_KEY, JSON.stringify(tracker)); } catch { /* best effort */ }
    audit(line);
  }, []);

  const maybePing = useCallback(() => {
    if (!shouldPing(schedule.current, Date.now(), {
      active: active.current, tflScreenOpen: screenOpen.current, pinging: pinging.current,
    })) return;
    pinging.current = true;
    urls.current = [];
    settleTimer.current = setTimeout(() => {
      settleTimer.current = null;
      finish(classifyPing(urls.current, true) ?? 'unknown');
    }, PING_SETTLE_MS);
    setPingId(Date.now());
  }, [finish]);

  const cancel = useCallback(() => {
    if (settleTimer.current) { clearTimeout(settleTimer.current); settleTimer.current = null; }
    pinging.current = false;
    setPingId(null);
  }, []);

  // A TfL screen opening cancels any ping in flight; closing one counts as activity.
  useEffect(() => {
    const wasOpen = screenOpen.current;
    screenOpen.current = tflScreenOpen;
    if (tflScreenOpen && pinging.current) cancel();
    if (wasOpen && !tflScreenOpen) schedule.current = onTflScreenClosed(schedule.current, Date.now());
  }, [tflScreenOpen, cancel]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', s => {
      const nowActive = s === 'active';
      if (nowActive && !active.current) schedule.current = onForeground(schedule.current);
      active.current = nowActive;
      if (!nowActive) {
        // Backgrounded mid-ping: drop it; the foreground probe will re-check.
        cancel();
      } else {
        maybePing();
      }
    });
    maybePing();
    const tick = setInterval(maybePing, TICK_MS);
    return () => {
      sub.remove();
      clearInterval(tick);
      if (settleTimer.current) clearTimeout(settleTimer.current);
    };
  }, [maybePing, cancel]);

  if (pingId == null) return null;
  return (
    <View style={styles.hidden} pointerEvents="none">
      <WebView
        key={pingId}
        source={{ uri: KEEPALIVE_URL }}
        sharedCookiesEnabled
        javaScriptEnabled
        onShouldStartLoadWithRequest={req => isAllowedHost(req.url)}
        onLoadEnd={(e: { nativeEvent?: { url?: string } }) => {
          const url = String(e?.nativeEvent?.url ?? '');
          if (!url) return;
          urls.current.push(url);
          const r = classifyPing(urls.current, false);
          if (r) finish(r);
        }}
        onError={() => finish('unknown')}
        onHttpError={() => finish('unknown')}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  hidden: { position: 'absolute', width: 1, height: 1, opacity: 0, left: -10, top: -10 },
});
