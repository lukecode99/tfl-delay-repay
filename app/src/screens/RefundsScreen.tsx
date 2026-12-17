// Refunds tab: the history of refunds TfL has actually paid back to the card,
// read straight from the `refunds` table (billing-statement credits) — so a
// refund shows here even when its amount doesn't line up with a single journey
// and the Journeys "Received" chip can't badge it. Pending Delay Repay
// applications (submitted/approved, not yet credited) are listed beneath, so
// the one screen answers both "what have I got back?" and "what's still owed?".
// Each pending claim is aged against TfL's timeline (refund-staleness.ts): ones
// waiting far too long with no credit move to "Probably not coming", since TfL
// emails rejections and the refund-history page often keeps saying "submitted".
import React, { useCallback, useEffect, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { listRefundRows, listRefundApplications, listAllJourneys, totalReceivedRefunds, type StoredRefundRow, type StoredRefundApplication, type StoredJourney } from '../journeys/db';
import { dedupeApplicationsForDisplay, type RefundAppStatus } from '../journeys/refund-history';
import { resolveRefundJourney } from '../journeys/refund-match';
import { assessPendingRefund, staleHint, STALE_LABEL, type StaleAssessment, type StaleState } from '../journeys/refund-staleness';
import { listClaims, type ClaimRecord } from '../claims/db';
import { formatGBP } from '../format';
import { colors, spacing } from '../theme';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-10-28" → "28 Oct 2026"; anything unexpected falls back to the raw string. */
function prettyDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  const month = MONTHS[Number(m[2]) - 1] ?? m[2];
  return `${Number(m[3])} ${month} ${m[1]}`;
}

/** Statuses worth aging: still owed, or declined (shown so the user can
 *  appeal). Paid applications are dropped: the money shows in Received above. */
function isTracked(status: RefundAppStatus): boolean {
  return status === 'submitted' || status === 'approved' || status === 'rejected';
}

const todayISO = () => {
  const d = new Date(); // device-local calendar day, like the claim deadline chip
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const NOT_COMING: StaleState[] = ['likely_rejected', 'rejected'];
const AWAITING: StaleState[] = ['overdue', 'payment_overdue', 'in_review'];

function badgeColor(state: StaleState): string {
  if (state === 'likely_rejected' || state === 'rejected') return colors.bad;
  if (state === 'overdue' || state === 'payment_overdue') return colors.warn;
  return colors.textDim;
}

type Aged = { app: StoredRefundApplication; a: StaleAssessment };

function AgedRow({ app, a }: Aged) {
  return (
    <View style={styles.row}>
      <View style={styles.rowLeft}>
        <Text style={styles.rowRoute}>{app.origin} → {app.destination}</Text>
        <Text style={styles.rowDate}>{prettyDate(app.date)}{a.fare != null ? ` · ${formatGBP(a.fare)} fare` : ''}</Text>
        <Text style={[styles.rowHint, { color: badgeColor(a.state) }]}>{staleHint(a)}</Text>
      </View>
      <Text style={[styles.rowStatus, { color: badgeColor(a.state) }]}>{STALE_LABEL[a.state]}</Text>
    </View>
  );
}

export default function RefundsScreen() {
  const [refunds, setRefunds] = useState<StoredRefundRow[]>([]);
  const [apps, setApps] = useState<StoredRefundApplication[]>([]);
  const [journeys, setJourneys] = useState<StoredJourney[]>([]);
  const [claims, setClaims] = useState<ClaimRecord[]>([]);
  const [total, setTotal] = useState(0);

  const reload = useCallback(() => {
    setRefunds(listRefundRows());
    setApps(listRefundApplications());
    setJourneys(listAllJourneys());
    setClaims(listClaims());
    setTotal(totalReceivedRefunds());
  }, []);
  useEffect(reload, [reload]);

  // Applications TfL hasn't yet credited — don't re-list ones already received.
  // Collapse per-card / re-submission / whitespace duplicates so each claim
  // shows once (the stored table keeps every raw row; this is display-only).
  const tracked = dedupeApplicationsForDisplay(apps.filter(a => isTracked(a.status as RefundAppStatus)));
  // Age each one against TfL's timeline. A claim whose credit is already on the
  // statement ('paid') drops out: it is counted in Received above.
  const today = todayISO();
  const aged: Aged[] = tracked
    .map(app => ({ app, a: assessPendingRefund(app, { today, journeys, refunds, claims }) }))
    .filter(x => x.a.state !== 'paid');
  const byWait = (x: Aged, y: Aged) => (y.a.waitingDays ?? 0) - (x.a.waitingDays ?? 0);
  const notComing = aged.filter(x => NOT_COMING.includes(x.a.state)).sort(byWait);
  const awaiting = aged
    .filter(x => AWAITING.includes(x.a.state))
    .sort((x, y) => AWAITING.indexOf(x.a.state) - AWAITING.indexOf(y.a.state) || byWait(x, y));
  const atRisk = notComing.reduce((sum, x) => sum + (x.a.fare ?? 0), 0);

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Refunds</Text>
      <Text style={styles.subtitle}>Money TfL has paid back to your card. Where the amount matches one journey's fare we show it; flat service-charter goodwill credits carry no journey in TfL's data, so they stay unlabelled.</Text>

      <View style={styles.totalCard}>
        <Text style={styles.totalLabel}>Total received</Text>
        <Text style={styles.totalValue}>{formatGBP(total)}</Text>
        <Text style={styles.totalCount}>{refunds.length} {refunds.length === 1 ? 'refund' : 'refunds'}</Text>
        {awaiting.length || notComing.length ? (
          <Text style={styles.totalCount}>
            {awaiting.length} awaiting payment{notComing.length ? ' · ' : ''}
            {notComing.length ? <Text style={{ color: colors.bad }}>{notComing.length} probably not coming</Text> : null}
          </Text>
        ) : null}
      </View>

      <View style={styles.buttonRow}>
        <Pressable style={styles.buttonSecondary} onPress={reload}>
          <Text style={styles.buttonSecondaryText}>Reload</Text>
        </Pressable>
      </View>

      <FlatList
        data={refunds}
        style={styles.list}
        keyExtractor={r => String(r.id)}
        ListEmptyComponent={
          <Text style={styles.empty}>
            No refunds found yet. Run a refresh from Home — refunds are read from your TfL payment statements, which the app now pulls automatically.
          </Text>
        }
        ListFooterComponent={
          <>
            {awaiting.length ? (
              <View style={styles.pendingBlock}>
                <Text style={styles.sectionHeading}>Awaiting payment</Text>
                {awaiting.map(x => <AgedRow key={x.app.id} {...x} />)}
              </View>
            ) : null}
            {notComing.length ? (
              <View style={styles.pendingBlock}>
                <Text style={styles.sectionHeading}>Probably not coming</Text>
                <Text style={styles.sectionNote}>
                  TfL reviews claims within 10 working days and emails its decision; the refund page often keeps saying "submitted" after a rejection. These have waited far longer with no credit on your statement.
                  {atRisk > 0 ? ` About ${formatGBP(atRisk)} in fares.` : ''}
                </Text>
                {notComing.map(x => <AgedRow key={x.app.id} {...x} />)}
              </View>
            ) : null}
          </>
        }
        renderItem={({ item }) => {
          // Tie the credit to a journey ONLY when its amount + date uniquely
          // identify one fare refund (same rule the Journeys "Received" chip
          // trusts). A flat goodwill/service-charter credit matches no single
          // fare, so it stays honestly unlabelled rather than guessing.
          const j = resolveRefundJourney(item, journeys);
          return (
            <View style={styles.row}>
              <View style={styles.rowLeft}>
                <Text style={styles.rowReason}>{item.rawAction}</Text>
                {j && j.destination ? (
                  <Text style={styles.rowMatch}>for {j.origin} → {j.destination} · {prettyDate(j.date)}</Text>
                ) : null}
                <Text style={styles.rowDate}>paid {prettyDate(item.date)}</Text>
              </View>
              <Text style={styles.rowAmount}>+{formatGBP(item.amount)}</Text>
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  title: { color: colors.text, fontSize: 28, fontWeight: '700', marginBottom: spacing.xs },
  subtitle: { color: colors.textDim, fontSize: 14, marginBottom: spacing.m },
  totalCard: {
    backgroundColor: colors.card,
    borderRadius: 12,
    padding: spacing.m,
    marginBottom: spacing.s,
  },
  totalLabel: { color: colors.textDim, fontSize: 13, fontWeight: '600' },
  totalValue: { color: colors.good, fontSize: 32, fontWeight: '800', marginTop: 2 },
  totalCount: { color: colors.textDim, fontSize: 13, marginTop: 2 },
  buttonRow: { flexDirection: 'row' },
  buttonSecondary: {
    flex: 1,
    backgroundColor: colors.card,
    borderColor: colors.accentBright,
    borderWidth: 1,
    borderRadius: 12,
    padding: spacing.m,
    alignItems: 'center',
  },
  buttonSecondaryText: { color: colors.accentBright, fontSize: 16, fontWeight: '700' },
  list: { flex: 1, marginTop: spacing.m },
  empty: { color: colors.textDim, fontSize: 14, marginTop: spacing.m, lineHeight: 20 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.s,
    borderBottomWidth: 1,
    borderBottomColor: colors.cardBorder,
  },
  rowLeft: { flex: 1, paddingRight: spacing.s },
  rowReason: { color: colors.text, fontSize: 15, fontWeight: '600' },
  rowRoute: { color: colors.text, fontSize: 15, fontWeight: '600' },
  rowMatch: { color: colors.accentBright, fontSize: 13, marginTop: 2 },
  rowDate: { color: colors.textDim, fontSize: 13, marginTop: 2 },
  rowAmount: { color: colors.good, fontSize: 17, fontWeight: '800' },
  rowStatus: { color: colors.textDim, fontSize: 14, fontWeight: '700' },
  rowHint: { fontSize: 12, marginTop: 2 },
  sectionNote: { color: colors.textDim, fontSize: 13, lineHeight: 18, marginBottom: spacing.xs },
  pendingBlock: { marginTop: spacing.l },
  sectionHeading: { color: colors.text, fontSize: 18, fontWeight: '700', marginBottom: spacing.xs },
});
