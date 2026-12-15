// Refunds tab: the history of refunds TfL has actually paid back to the card,
// read straight from the `refunds` table (billing-statement credits) — so a
// refund shows here even when its amount doesn't line up with a single journey
// and the Journeys "Received" chip can't badge it. Pending Delay Repay
// applications (submitted/approved, not yet credited) are listed beneath, so
// the one screen answers both "what have I got back?" and "what's still owed?".
import React, { useCallback, useEffect, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { listRefundRows, listRefundApplications, listAllJourneys, totalReceivedRefunds, type StoredRefundRow, type StoredRefundApplication, type StoredJourney } from '../journeys/db';
import { dedupeApplicationsForDisplay, type RefundAppStatus } from '../journeys/refund-history';
import { resolveRefundJourney } from '../journeys/refund-match';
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

/** Statuses worth showing as "still owed" — a credit will land later. Paid
 *  applications are dropped here: the money shows in the Received list above. */
function isPending(status: RefundAppStatus): boolean {
  return status === 'submitted' || status === 'approved';
}

const STATUS_LABEL: Record<RefundAppStatus, string> = {
  submitted: 'Submitted', approved: 'Approved', paid: 'Paid', rejected: 'Rejected', unknown: 'Pending',
};

export default function RefundsScreen() {
  const [refunds, setRefunds] = useState<StoredRefundRow[]>([]);
  const [apps, setApps] = useState<StoredRefundApplication[]>([]);
  const [journeys, setJourneys] = useState<StoredJourney[]>([]);
  const [total, setTotal] = useState(0);

  const reload = useCallback(() => {
    setRefunds(listRefundRows());
    setApps(listRefundApplications());
    setJourneys(listAllJourneys());
    setTotal(totalReceivedRefunds());
  }, []);
  useEffect(reload, [reload]);

  // Applications TfL hasn't yet credited — don't re-list ones already received.
  // Collapse per-card / re-submission / whitespace duplicates so each claim
  // shows once (the stored table keeps every raw row; this is display-only).
  const pending = dedupeApplicationsForDisplay(apps.filter(a => isPending(a.status as RefundAppStatus)));

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Refunds</Text>
      <Text style={styles.subtitle}>Money TfL has paid back to your card. Where the amount matches one journey's fare we show it; flat service-charter goodwill credits carry no journey in TfL's data, so they stay unlabelled.</Text>

      <View style={styles.totalCard}>
        <Text style={styles.totalLabel}>Total received</Text>
        <Text style={styles.totalValue}>{formatGBP(total)}</Text>
        <Text style={styles.totalCount}>{refunds.length} {refunds.length === 1 ? 'refund' : 'refunds'}</Text>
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
          pending.length ? (
            <View style={styles.pendingBlock}>
              <Text style={styles.sectionHeading}>Awaiting payment</Text>
              {pending.map(a => (
                <View key={a.id} style={styles.row}>
                  <View style={styles.rowLeft}>
                    <Text style={styles.rowRoute}>{a.origin} → {a.destination}</Text>
                    <Text style={styles.rowDate}>{prettyDate(a.date)}</Text>
                  </View>
                  <Text style={styles.rowStatus}>{STATUS_LABEL[a.status as RefundAppStatus] ?? 'Pending'}</Text>
                </View>
              ))}
            </View>
          ) : null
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
  pendingBlock: { marginTop: spacing.l },
  sectionHeading: { color: colors.text, fontSize: 18, fontWeight: '700', marginBottom: spacing.xs },
});
