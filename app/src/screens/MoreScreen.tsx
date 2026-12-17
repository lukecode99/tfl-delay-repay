// TfL-TABS: the More tab. The bottom bar is down to four daily tabs (Home,
// Journeys, Money, More); everything used now and then lives here as a list.
// Each row opens an existing screen unchanged; App.tsx owns the navigation.
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { colors, spacing } from '../theme';

export type MoreItem = 'notifications' | 'status' | 'stats' | 'rail' | 'about' | 'log';

interface Row {
  item: MoreItem;
  label: string;
  hint: string;
}

interface Props {
  onOpen: (item: MoreItem) => void;
  /** Rail is behind FEATURE_RAIL; only listed when it is on. */
  showRail: boolean;
}

export default function MoreScreen({ onOpen, showRail }: Props) {
  const sections: { heading: string; rows: Row[] }[] = [
    {
      heading: 'Travel',
      rows: [
        { item: 'notifications', label: 'Delay alerts', hint: 'Get told when your lines have problems' },
        { item: 'status', label: 'Line status board', hint: 'Live status for every line' },
        ...(showRail ? [{ item: 'rail' as const, label: 'Rail journeys', hint: 'National Rail Delay Repay' }] : []),
      ],
    },
    {
      heading: 'Your numbers',
      rows: [{ item: 'stats', label: 'Stats', hint: 'Spend, poor service and what you have claimed' }],
    },
    {
      heading: 'Help',
      rows: [
        { item: 'about', label: 'About and FAQ', hint: "TfL's refund rules and how the app works" },
        { item: 'log', label: 'Diagnostics', hint: 'Refresh log, for reporting a problem' },
      ],
    },
  ];

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ paddingBottom: spacing.l }}>
      <Text style={styles.title}>More</Text>
      {sections.map(s => (
        <View key={s.heading} style={styles.section}>
          <Text style={styles.sectionLabel}>{s.heading}</Text>
          <View style={styles.card}>
            {s.rows.map((r, i) => (
              <Pressable
                key={r.item}
                style={({ pressed }) => [styles.row, i > 0 && styles.rowDivider, pressed && styles.rowPressed]}
                onPress={() => onOpen(r.item)}
                accessibilityRole="button"
                accessibilityLabel={r.label}
                testID={`more-${r.item}`}
              >
                <View style={styles.rowText}>
                  <Text style={styles.rowLabel}>{r.label}</Text>
                  <Text style={styles.rowHint}>{r.hint}</Text>
                </View>
                <Text style={styles.chevron}>›</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  title: { color: colors.text, fontSize: 28, fontWeight: '700', marginBottom: spacing.s },
  section: { marginTop: spacing.m },
  sectionLabel: {
    color: colors.textDim, fontSize: 12, fontWeight: '700', letterSpacing: 0.6,
    textTransform: 'uppercase', marginBottom: spacing.xs,
  },
  card: { backgroundColor: colors.card, borderRadius: 12, borderWidth: 1, borderColor: colors.cardBorder },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.m, minHeight: 56, paddingVertical: spacing.s },
  rowDivider: { borderTopWidth: 1, borderTopColor: colors.cardBorder },
  rowPressed: { opacity: 0.6 },
  rowText: { flex: 1, paddingRight: spacing.s },
  rowLabel: { color: colors.text, fontSize: 16, fontWeight: '600' },
  rowHint: { color: colors.textDim, fontSize: 13, marginTop: 2 },
  chevron: { color: colors.textDim, fontSize: 22, fontWeight: '600' },
});
