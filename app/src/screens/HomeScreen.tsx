// Home v1.2 (front-screen redesign, 15-Jul): summary card with four tappable
// lifecycle stats that deep-link into the pre-filtered Journeys tab, the
// refresh/import actions, and a "needs attention" list of eligible unclaimed
// journeys still inside the claim window.
import React from 'react';
import { FlatList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ClaimRecord } from '../claims/db';
import { claimTotals } from '../claims/stats';
import { claimDeadline } from '../eligibility/deadline';
import type { AssessmentMap } from '../eligibility/use-assessments';
import { formatGBP } from '../format';
import { getMeta, type StoredJourney } from '../journeys/db';
import { LAST_REFRESH_KEY } from '../journeys/refresh-flow';
import type { ImportOutcome } from '../journeys/import';
import type { OverchargeCandidate } from '../journeys/incomplete-fare';
import { attentionList } from '../journeys/home-stats';
import { statusTags, type JourneyFilter } from '../journeys/status-tags';
import { worstActiveSpan, formatSinceLabel, hasCoverage } from '../disruptions/status-board-format';
import type { LedgerSnapshot } from '../eligibility/ledger-json';
import { ALL_LINES } from '../disruptions/push-slots';
import { colors, spacing } from '../theme';

interface Props {
  journeys: StoredJourney[];
  assessments: AssessmentMap;
  /** Detected max-fare overcharges, keyed by journey id (computed in App). */
  overchargeById: Map<number, OverchargeCandidate>;
  claims: Map<number, ClaimRecord>;
  lastImport: ImportOutcome | null;
  receivedTotal: number;
  refreshing: boolean;
  refreshNote: string | null;
  onRefreshPress: () => void;
  onImportPress: () => void;
  onSelect: (journey: StoredJourney) => void;
  onOpenJourneys: (filter: JourneyFilter) => void;
  /** Optional: live ledger snapshot for the "your lines" status strip. */
  snapshot?: LedgerSnapshot | null;
  /** Optional: line ids the user has push-slot profiles for. */
  yourLineIds?: string[];
  /** Optional: callback when user taps the status strip. */
  onOpenStatusBoard?: () => void;
  /** TfL-44: how many delay claims a batch could file now, and how to start one. */
  batchCount?: number;
  onClaimAll?: () => void;
}

const todayISO = () => new Date().toISOString().slice(0, 10);

export default function HomeScreen({
  journeys, assessments, overchargeById, claims, lastImport, receivedTotal, refreshing, refreshNote,
  onRefreshPress, onImportPress, onSelect, onOpenJourneys,
  snapshot, yourLineIds, onOpenStatusBoard, batchCount = 0, onClaimAll,
}: Props) {
  const today = React.useMemo(todayISO, []);
  const totals = claimTotals([...claims.values()]);

  // Build "your lines" pills for the status strip
  const stripLines = React.useMemo(() => {
    if (!snapshot || !yourLineIds?.length) return null;
    const now = new Date();
    const liveData = hasCoverage(snapshot.coverage, now);
    return yourLineIds.map(lineId => {
      const entry = ALL_LINES.find(l => l.id === lineId);
      if (!entry) return null;
      const active = worstActiveSpan(snapshot.spans, lineId, now);
      return { lineId, lineName: entry.name, lineColor: entry.color, active, liveData };
    }).filter(Boolean) as { lineId: string; lineName: string; lineColor: string; active: ReturnType<typeof worstActiveSpan>; liveData: boolean }[];
  }, [snapshot, yourLineIds]);

  const lastRefreshAt = getMeta(LAST_REFRESH_KEY);
  const { eligibleCount, missedCount, attention } = React.useMemo(() => {
    let eligible = 0, missed = 0;
    for (const j of journeys) {
      const isEligible = assessments.get(j.id)?.status === 'eligible';
      const oc = overchargeById.get(j.id);
      const { daysLeft } = claimDeadline(j.date, today);
      const tags = statusTags({
        eligible: isEligible,
        overcharged: oc != null && oc.claimStatus !== 'expired',
        claimStatus: claims.get(j.id)?.status ?? null,
        claimedAt: claims.get(j.id)?.claimedAt ?? null,
        lastRefreshAt,
        daysLeft,
      });
      // Count from tags so the headline matches the Eligible chip exactly —
      // live overcharges count as eligible money too.
      if (tags.has('eligible')) eligible++;
      if (tags.has('missed')) missed++;
    }
    return { eligibleCount: eligible, missedCount: missed, attention: attentionList(journeys, assessments, overchargeById, claims, today) };
  }, [journeys, assessments, overchargeById, claims, today, lastRefreshAt]);

  const stat = (label: string, value: string, filter: JourneyFilter, valueStyle?: object) => (
    <Pressable style={styles.stat} onPress={() => onOpenJourneys(filter)}>
      <Text style={styles.statLabel}>{label}</Text>
      <Text style={[styles.statValue, valueStyle]}>
        {value}<Text style={styles.chevron}> ›</Text>
      </Text>
    </Pressable>
  );

  return (
    <View style={styles.container}>
      <Text style={styles.title}>TfL Delay Repay</Text>

      {stripLines && stripLines.length > 0 && (
        <Pressable style={styles.stripWrap} onPress={onOpenStatusBoard}>
          <Text style={styles.stripLabel}>your lines · tap for full board</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.strip}>
            {stripLines.map(({ lineId, lineName, lineColor, active, liveData }) => {
              const disrupted = active !== null;
              const nowMs = Date.now();
              const startMs = active ? new Date(active.from).getTime() : 0;
              return (
                <View
                  key={lineId}
                  style={[styles.pill, disrupted && styles.pillAlert]}
                >
                  <View style={[styles.pillDot, { backgroundColor: lineColor }]} />
                  <Text style={styles.pillName}>{lineName}</Text>
                  {disrupted && active ? (
                    <Text style={[styles.pillSev, { color: colors.bad }]}>
                      {' · since '}{formatSinceLabel(startMs, nowMs)}
                    </Text>
                  ) : liveData ? (
                    <Text style={styles.pillSev}> Good</Text>
                  ) : (
                    <Text style={styles.pillSev}> no data</Text>
                  )}
                </View>
              );
            })}
          </ScrollView>
        </Pressable>
      )}

      <View style={styles.card}>
        <View style={styles.bigRow}>
          <Text style={styles.bigNumber}>{eligibleCount}</Text>
          <Text style={styles.bigUnit}>likely eligible · {journeys.length} journeys</Text>
        </View>
        <View style={styles.statRow}>
          {stat('Claimed', formatGBP(totals.claimedValue), 'claimed', { color: colors.good })}
          <View style={styles.sep} />
          {stat('Received', formatGBP(receivedTotal), 'received')}
          <View style={styles.sep} />
          {stat('Awaiting', String(totals.openCount), 'awaiting', { color: colors.warn })}
          <View style={styles.sep} />
          {stat('Missed', String(missedCount), 'missed', { color: colors.textDim })}
        </View>
      </View>

      <Pressable
        style={[styles.refreshButton, refreshing && styles.refreshButtonBusy]}
        onPress={onRefreshPress}
        disabled={refreshing}
      >
        <Text style={styles.refreshButtonText}>{refreshing ? 'Checking TfL…' : 'Refresh from TfL'}</Text>
      </Pressable>

      <View style={styles.linkRow}>
        <Pressable style={styles.link} onPress={onImportPress}>
          <Text style={styles.linkText}>⬇ Import CSV</Text>
        </Pressable>
      </View>

      {refreshNote && <Text style={styles.note}>{refreshNote}</Text>}
      {lastImport && (
        <Text style={styles.note}>
          {`${lastImport.filesChecked} statement${lastImport.filesChecked === 1 ? '' : 's'} checked: ${lastImport.inserted} new, ${lastImport.duplicates} duplicate${lastImport.duplicates === 1 ? '' : 's'}`}
        </Text>
      )}

      <View style={styles.sectionRow}>
        <Text style={styles.sectionLabel}>
          NEEDS ATTENTION · {attention.length}
        </Text>
        {/* TfL-44: offer a batch once there are 2+ delay claims to file. */}
        {onClaimAll && batchCount >= 2 && (
          <Pressable style={styles.claimAllButton} onPress={onClaimAll} hitSlop={6} accessibilityRole="button">
            <Text style={styles.claimAllText}>Claim all due ({batchCount})</Text>
          </Pressable>
        )}
      </View>
      <FlatList
        data={attention}
        keyExtractor={j => String(j.id)}
        style={styles.list}
        ListEmptyComponent={
          <Text style={styles.empty}>
            Nothing waiting on you — eligible journeys you haven't claimed yet will appear here.
          </Text>
        }
        renderItem={({ item }) => {
          const a = assessments.get(item.id);
          return (
            <View style={styles.row}>
              <View style={styles.stripe} />
              <Pressable style={styles.rowMain} onPress={() => onSelect(item)}>
                <Text style={styles.route} numberOfLines={1}>
                  {item.origin} → {item.destination ?? '?'}
                </Text>
                <Text style={styles.meta}>
                  {item.date} · {item.tapInTime ?? '--:--'}
                  {a?.overageMinutes != null ? ` · ${a.overageMinutes} min over` : ''}
                </Text>
              </Pressable>
              {a?.refundValue != null && <Text style={styles.amount}>{formatGBP(a.refundValue)}</Text>}
              <Pressable style={styles.claimButton} onPress={() => onSelect(item)} hitSlop={4}>
                <Text style={styles.claimButtonText}>Claim</Text>
              </Pressable>
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  title: { color: colors.text, fontSize: 28, fontWeight: '800', marginBottom: spacing.m },
  stripWrap: {
    borderWidth: 1,
    borderColor: colors.accentBright,
    borderRadius: 14,
    padding: spacing.s + 2,
    marginBottom: spacing.m,
  },
  stripLabel: {
    color: colors.accentBright,
    fontSize: 10,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 1,
    marginBottom: spacing.s,
  },
  strip: { flexDirection: 'row' },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.card,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: 20,
    paddingVertical: spacing.s - 2,
    paddingHorizontal: spacing.s + 3,
    marginRight: spacing.s,
  },
  pillAlert: { borderColor: colors.bad },
  pillDot: { width: 8, height: 8, borderRadius: 4, marginRight: spacing.xs + 2 },
  pillName: { color: colors.text, fontSize: 12, fontWeight: '600' },
  pillSev: { color: colors.textDim, fontSize: 10, fontWeight: '500' },
  card: {
    backgroundColor: colors.card,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: 16,
    padding: spacing.m,
  },
  bigRow: { flexDirection: 'row', alignItems: 'baseline' },
  bigNumber: { color: colors.text, fontSize: 40, fontWeight: '800', letterSpacing: -1 },
  bigUnit: { color: colors.textDim, fontSize: 15, fontWeight: '600', marginLeft: spacing.s },
  statRow: { flexDirection: 'row', marginTop: spacing.m },
  stat: { flex: 1, alignItems: 'center' },
  statLabel: { color: colors.textDim, fontSize: 12, marginBottom: 3 },
  statValue: { color: colors.text, fontSize: 16, fontWeight: '700' },
  chevron: { color: colors.textDim, fontSize: 12, fontWeight: '700' },
  sep: { width: 1, backgroundColor: colors.cardBorder },
  refreshButton: {
    backgroundColor: colors.accentBright,
    borderRadius: 14,
    padding: spacing.m,
    alignItems: 'center',
    marginTop: spacing.m,
  },
  refreshButtonBusy: { opacity: 0.6 },
  refreshButtonText: { color: '#fff', fontSize: 17, fontWeight: '700' },
  linkRow: { flexDirection: 'row', marginTop: spacing.s },
  link: {
    flex: 1,
    alignItems: 'center',
    backgroundColor: colors.card,
    borderRadius: 11,
    paddingVertical: spacing.s + 3,
    marginHorizontal: 2,
  },
  linkText: { color: colors.accentBright, fontSize: 14, fontWeight: '600' },
  note: { color: colors.text, fontSize: 13, marginTop: spacing.s },
  sectionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  claimAllButton: { backgroundColor: colors.accentBright, borderRadius: 16, paddingHorizontal: 12, minHeight: 32, justifyContent: 'center' },
  claimAllText: { color: '#FFFFFF', fontSize: 13, fontWeight: '600' },
  sectionLabel: {
    color: colors.textDim,
    fontSize: 12.5,
    fontWeight: '700',
    letterSpacing: 0.3,
    marginTop: spacing.m,
    marginBottom: spacing.xs,
  },
  list: { flex: 1 },
  empty: { color: colors.textDim, fontSize: 13, marginTop: spacing.s },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.card,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: 14,
    padding: spacing.m,
    marginBottom: spacing.s,
  },
  stripe: { width: 4, alignSelf: 'stretch', borderRadius: 3, backgroundColor: colors.bad, marginRight: spacing.m },
  rowMain: { flex: 1, marginRight: spacing.s },
  route: { color: colors.text, fontSize: 15, fontWeight: '700' },
  meta: { color: colors.textDim, fontSize: 12.5, marginTop: 2 },
  amount: { color: colors.good, fontSize: 15, fontWeight: '800', marginRight: spacing.s },
  claimButton: {
    backgroundColor: colors.accentBright,
    borderRadius: 10,
    paddingVertical: spacing.s + 1,
    paddingHorizontal: spacing.m - 1,
  },
  claimButtonText: { color: '#fff', fontSize: 13, fontWeight: '700' },
});
