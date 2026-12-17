// PUSH-SLOTS: delay alert setup.
// Two ways in:
//   • Suggested: the top 3–4 commutes from the user's own journey history
//     (disruptions/suggest.ts), each a ready-made alert for its usual days,
//     time and lines. One tap adds it; "Not now" hides it for good.
//   • Custom: origin → destination → lines (pre-ticked from the stations) →
//     usual departure time. Days, alert level (any / major disruption) and the
//     optional daily reminder are edited on the card.
// Alerts fire from the shared check (disruptions/check.ts) when the app opens
// and when iOS gives the app a background-fetch slot.
import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Notifications from 'expo-notifications';
import {
  ALL_LINES,
  DOW_LABELS,
  daysLabel,
  lineDisplayName,
  loadProfiles,
  profileLines,
  saveProfiles,
  slotRangeLabel,
  slotsFromUsualTime,
  type AlertLevel,
  type PushSlotProfile,
} from '../disruptions/push-slots';
import {
  registerPushSlotsTask,
  scheduleNext24h,
  unregisterPushSlotsTask,
} from '../disruptions/background-task';
import { runAlertCheck } from '../disruptions/check';
import { syncPushRegistration, type PushStatus } from '../disruptions/push-register';
import { suggestAlerts, suggestionToProfile, type AlertSuggestion } from '../disruptions/suggest';
import type { AssessmentMap } from '../eligibility/use-assessments';
import type { StoredJourney } from '../journeys/db';
import { colors, lineColors, spacing } from '../theme';
import stationsData from '../data/stations.json';

interface StationEntry {
  id: string;
  name: string;
  fullName: string;
  lines: string[];
}

const STATION_LIST = (stationsData.stations as StationEntry[]);
const KNOWN_LINE_IDS = new Set(ALL_LINES.map(l => l.id));
const DISMISSED_KEY = 'alert-suggestions-dismissed-v1';

// 48 half-hour labels: "00:00", "00:30", ..., "23:30"
const TIME_SLOTS = Array.from({ length: 48 }, (_, i) => {
  const h = Math.floor(i / 2);
  const m = (i % 2) * 30;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
});

const DEFAULT_SLOT = 17; // 08:30

interface Props {
  journeys: StoredJourney[];
  assessments: AssessmentMap;
  onBack: () => void;
}

// --- Permission gate ---

async function ensurePermission(): Promise<boolean> {
  const { status } = await Notifications.getPermissionsAsync();
  if (status === 'granted') return true;
  const { status: asked } = await Notifications.requestPermissionsAsync();
  return asked === 'granted';
}

function lineColor(id: string): string {
  return lineColors[id] ?? colors.accentBright;
}

function LineStripe({ lines }: { lines: string[] }) {
  return (
    <View style={styles.stripeCol}>
      {(lines.length ? lines : ['']).map((l, i) => (
        <View key={`${l}-${i}`} style={[styles.lineIndicator, { backgroundColor: lineColor(l) }]} />
      ))}
    </View>
  );
}

function linesText(lines: string[]): string {
  if (!lines.length) return 'No line';
  const names = lines.map(lineDisplayName);
  return `${names.join(' / ')} line${names.length > 1 ? 's' : ''}`;
}

// --- Day chip ---

function DayChip({
  dow,
  active,
  onPress,
}: {
  dow: number;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      style={[styles.dayChip, active && styles.dayChipActive]}
      onPress={onPress}
    >
      <Text style={[styles.dayChipText, active && styles.dayChipTextActive]}>
        {DOW_LABELS[dow]}
      </Text>
    </Pressable>
  );
}

// --- Suggestion card ---

function SuggestionCard({
  s,
  onAdd,
  onDismiss,
}: {
  s: AlertSuggestion;
  onAdd: () => void;
  onDismiss: () => void;
}) {
  return (
    <View style={[styles.card, styles.suggestCard]}>
      <View style={styles.cardHeader}>
        <LineStripe lines={s.lines} />
        <View style={{ flex: 1 }}>
          <Text style={styles.cardTitle}>{s.origin} → {s.destination}</Text>
          <Text style={styles.cardSub}>
            {daysLabel(s.days)} · usually {s.usualTime} · alerts {slotRangeLabel(s.slots)}
          </Text>
          <Text style={styles.cardSub}>{linesText(s.lines)}</Text>
          <Text style={styles.cardMeta}>
            {s.trips} trips in the last 90 days
            {s.disruptedTrips > 0 ? ` · ${s.disruptedTrips} hit a disruption` : ''}
          </Text>
        </View>
      </View>
      <View style={styles.suggestActions}>
        <Pressable onPress={onDismiss} style={styles.ghostBtn}>
          <Text style={styles.ghostBtnText}>Not now</Text>
        </Pressable>
        <Pressable onPress={onAdd} style={styles.primaryBtn}>
          <Text style={styles.primaryBtnText}>Add alert</Text>
        </Pressable>
      </View>
    </View>
  );
}

// --- Profile card ---

function ProfileCard({
  profile,
  onChange,
  onRemove,
}: {
  profile: PushSlotProfile;
  onChange: (next: PushSlotProfile) => void;
  onRemove: () => void;
}) {
  const lines = profileLines(profile);

  const toggleDay = (dow: number) => {
    const days = profile.days.includes(dow)
      ? profile.days.filter(d => d !== dow)
      : [...profile.days, dow].sort((a, b) => a - b);
    onChange({ ...profile, days });
  };

  const setLevel = (alertOn: AlertLevel) => onChange({ ...profile, alertOn });
  const level = profile.alertOn ?? 'any';

  return (
    <View style={[styles.card, !profile.enabled && styles.cardOff]}>
      <View style={styles.cardHeader}>
        <LineStripe lines={lines} />
        <View style={{ flex: 1 }}>
          <Text style={styles.cardTitle}>{linesText(lines)}</Text>
          {(profile.origin || profile.destination) ? (
            <Text style={styles.cardSub}>
              {profile.origin} → {profile.destination}
            </Text>
          ) : null}
          <Text style={styles.cardSub}>
            {daysLabel(profile.days)} · {slotRangeLabel(profile.slots)}
            {profile.source === 'suggested' ? ' · from your journeys' : ''}
          </Text>
        </View>
        <Switch
          value={profile.enabled}
          onValueChange={enabled => onChange({ ...profile, enabled })}
          trackColor={{ true: colors.accentBright }}
          disabled={!lines.length}
        />
      </View>

      <View style={styles.dayRow}>
        {[1, 2, 3, 4, 5, 6, 7].map(d => (
          <DayChip
            key={d}
            dow={d}
            active={profile.days.includes(d)}
            onPress={() => toggleDay(d)}
          />
        ))}
      </View>

      <View style={styles.optionRow}>
        <Text style={styles.optionLabel}>Alert me for</Text>
        <View style={styles.segment}>
          {(['any', 'major'] as AlertLevel[]).map(v => (
            <Pressable
              key={v}
              onPress={() => setLevel(v)}
              style={[styles.segmentBtn, level === v && styles.segmentBtnActive]}
            >
              <Text style={[styles.segmentText, level === v && styles.segmentTextActive]}>
                {v === 'any' ? 'Any delay' : 'Major only'}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      <View style={styles.optionRow}>
        <Text style={styles.optionLabel}>Daily reminder at departure time</Text>
        <Switch
          value={profile.remind !== false}
          onValueChange={remind => onChange({ ...profile, remind })}
          trackColor={{ true: colors.accentBright }}
        />
      </View>

      <Pressable onPress={onRemove} style={styles.removeBtn}>
        <Text style={styles.removeBtnText}>Remove</Text>
      </Pressable>
    </View>
  );
}

// --- Station picker (ALERT-ENTRY) ---

function StationPicker({
  title,
  onPick,
  onBack,
}: {
  title: string;
  onPick: (s: StationEntry) => void;
  onBack?: () => void;
}) {
  const [query, setQuery] = useState('');

  const stations = useMemo(() => {
    const base = STATION_LIST
      .filter(s => s.lines.some(l => KNOWN_LINE_IDS.has(l)))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!query.trim()) return base;
    const q = query.toLowerCase();
    return base.filter(s =>
      s.name.toLowerCase().includes(q) || s.fullName.toLowerCase().includes(q),
    );
  }, [query]);

  return (
    <View style={{ flex: 1 }}>
      <View style={styles.pickerNav}>
        {onBack ? (
          <Pressable onPress={onBack}>
            <Text style={styles.pickerNavBtn}>‹ Back</Text>
          </Pressable>
        ) : null}
        <Text style={styles.pickerNavTitle}>{title}</Text>
      </View>
      <TextInput
        style={styles.searchInput}
        placeholder="Search stations…"
        placeholderTextColor={colors.textDim}
        value={query}
        onChangeText={setQuery}
        autoFocus
      />
      <FlatList
        data={stations}
        keyExtractor={s => s.id}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item }) => (
          <Pressable style={styles.stationRow} onPress={() => onPick(item)}>
            <Text style={styles.stationName}>{item.name}</Text>
            <Text style={styles.stationFull}>
              {item.lines.filter(l => KNOWN_LINE_IDS.has(l)).map(lineDisplayName).join(' · ')}
            </Text>
          </Pressable>
        )}
        ListEmptyComponent={
          <Text style={styles.pickerEmpty}>No stations found</Text>
        }
      />
    </View>
  );
}

// --- Line picker (multi-select) ---

function LinePicker({
  origin,
  destination,
  selected,
  onToggle,
  onBack,
  onNext,
}: {
  origin: StationEntry | null;
  destination: StationEntry | null;
  selected: string[];
  onToggle: (id: string) => void;
  onBack: () => void;
  onNext: () => void;
}) {
  // Lines at either end first, then the rest.
  const near = new Set([...(origin?.lines ?? []), ...(destination?.lines ?? [])]);
  const ordered = [
    ...ALL_LINES.filter(l => near.has(l.id)),
    ...ALL_LINES.filter(l => !near.has(l.id)),
  ];
  return (
    <View style={{ flex: 1 }}>
      <View style={styles.pickerNav}>
        <Pressable onPress={onBack}>
          <Text style={styles.pickerNavBtn}>‹ Back</Text>
        </Pressable>
        <Text style={styles.pickerNavTitle}>Which lines do you use?</Text>
        <Pressable
          onPress={onNext}
          disabled={!selected.length}
          style={[styles.confirmBtn, !selected.length && { opacity: 0.4 }]}
        >
          <Text style={styles.confirmBtnText}>Next →</Text>
        </Pressable>
      </View>
      <Text style={styles.hint}>
        Pick every line on the journey, including any you change onto.
      </Text>
      <ScrollView contentContainerStyle={styles.lineGrid}>
        {ordered.map(l => {
          const on = selected.includes(l.id);
          const color = lineColor(l.id);
          return (
            <Pressable
              key={l.id}
              style={[styles.lineChip, { borderColor: color }, on && { backgroundColor: color }]}
              onPress={() => onToggle(l.id)}
            >
              <View style={[styles.lineColorDot, { backgroundColor: on ? '#fff' : color }]} />
              <Text style={[styles.lineChipText, on && { color: '#fff' }]}>{l.name}</Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

// --- Time picker (ALERT-ENTRY) ---

function TimePicker({
  selected,
  onSelect,
  onBack,
  onConfirm,
  summary,
}: {
  selected: number;
  onSelect: (slot: number) => void;
  onBack: () => void;
  onConfirm: () => void;
  summary: { route: string; lines: string[] };
}) {
  const watched = useMemo(() => new Set(slotsFromUsualTime(TIME_SLOTS[selected])), [selected]);
  const flatRef = useRef<FlatList>(null);

  useEffect(() => {
    const idx = Math.max(0, selected - 3);
    setTimeout(() => flatRef.current?.scrollToIndex({ index: idx, animated: false }), 80);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <View style={{ flex: 1 }}>
      <View style={styles.pickerNav}>
        <Pressable onPress={onBack}>
          <Text style={styles.pickerNavBtn}>‹ Back</Text>
        </Pressable>
        <Text style={styles.pickerNavTitle}>Usual departure time</Text>
        <Pressable onPress={onConfirm} style={styles.confirmBtn}>
          <Text style={styles.confirmBtnText}>Add →</Text>
        </Pressable>
      </View>
      <Text style={styles.hint}>We watch from an hour before to an hour after.</Text>
      <View style={styles.summaryCard}>
        <Text style={styles.cardTitle}>{summary.route} · {linesText(summary.lines)}</Text>
        <Text style={styles.cardSub}>
          Mon–Fri · {slotRangeLabel([...watched])} · any delay · no daily reminder
        </Text>
        <Text style={styles.cardSub}>You can change days and options on the alert afterwards.</Text>
      </View>
      <FlatList
        ref={flatRef}
        data={TIME_SLOTS}
        keyExtractor={(_, i) => String(i)}
        getItemLayout={(_, i) => ({ length: 52, offset: 52 * i, index: i })}
        renderItem={({ item, index }) => (
          <Pressable
            style={[
              styles.timeSlotRow,
              watched.has(index) && styles.timeSlotRowWatched,
              selected === index && styles.timeSlotRowSelected,
            ]}
            onPress={() => onSelect(index)}
          >
            <Text style={[styles.timeSlotText, selected === index && styles.timeSlotTextSelected]}>
              {item}
            </Text>
            {selected === index ? (
              <Text style={[styles.timeSlotTag, styles.timeSlotTextSelected]}>usual time</Text>
            ) : watched.has(index) ? (
              <Text style={styles.timeSlotTag}>watched</Text>
            ) : null}
          </Pressable>
        )}
      />
    </View>
  );
}

// --- Add custom alert modal (ALERT-ENTRY) ---

type ModalStep = 'origin' | 'destination' | 'lines' | 'time';

interface AddModalProps {
  visible: boolean;
  onClose: () => void;
  onAdd: (profile: PushSlotProfile) => void;
}

function AddProfileModal({ visible, onClose, onAdd }: AddModalProps) {
  const [step, setStep] = useState<ModalStep>('origin');
  const [origin, setOrigin] = useState<StationEntry | null>(null);
  const [destination, setDestination] = useState<StationEntry | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [selectedSlot, setSelectedSlot] = useState(DEFAULT_SLOT);

  const reset = () => {
    setStep('origin');
    setOrigin(null);
    setDestination(null);
    setLines([]);
    setSelectedSlot(DEFAULT_SLOT);
  };

  const handleClose = () => { reset(); onClose(); };

  const pickDestination = (d: StationEntry) => {
    setDestination(d);
    // Pre-tick the lines that serve both ends (a direct journey).
    const shared = (origin?.lines ?? []).filter(l => d.lines.includes(l) && KNOWN_LINE_IDS.has(l));
    setLines(shared);
    setStep('lines');
  };

  const toggleLine = (id: string) =>
    setLines(cur => (cur.includes(id) ? cur.filter(l => l !== id) : [...cur, id]));

  const handleConfirm = () => {
    const hhmm = TIME_SLOTS[selectedSlot];
    const profile: PushSlotProfile = {
      id: `profile-${Date.now()}`,
      line: lines[0],
      lines,
      origin: origin?.name ?? '',
      destination: destination?.name ?? '',
      slots: slotsFromUsualTime(hhmm),
      days: [1, 2, 3, 4, 5],
      enabled: true,
      alertOn: 'any',
      remind: false,
      source: 'custom',
    };
    reset();
    onAdd(profile);
  };

  const STEP_NUMBER: Record<ModalStep, number> = { origin: 1, destination: 2, lines: 3, time: 4 };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={handleClose}>
      <View style={styles.modalContainer}>
        <View style={styles.modalHeader}>
          <View>
            <Text style={styles.modalTitle}>New alert</Text>
            <Text style={styles.stepLabel}>Step {STEP_NUMBER[step]} of 4</Text>
          </View>
          <Pressable onPress={handleClose}>
            <Text style={styles.modalClose}>Cancel</Text>
          </Pressable>
        </View>

        {step === 'origin' && (
          <StationPicker
            title="Where do you board?"
            onPick={s => { setOrigin(s); setStep('destination'); }}
          />
        )}

        {step === 'destination' && (
          <StationPicker
            title="Where do you get off?"
            onPick={pickDestination}
            onBack={() => setStep('origin')}
          />
        )}

        {step === 'lines' && (
          <LinePicker
            origin={origin}
            destination={destination}
            selected={lines}
            onToggle={toggleLine}
            onBack={() => setStep('destination')}
            onNext={() => setStep('time')}
          />
        )}

        {step === 'time' && (
          <TimePicker
            selected={selectedSlot}
            onSelect={setSelectedSlot}
            onBack={() => setStep('lines')}
            summary={{ route: `${origin?.name ?? ''} → ${destination?.name ?? ''}`, lines }}
            onConfirm={handleConfirm}
          />
        )}
      </View>
    </Modal>
  );
}

// --- Main screen ---

export default function PushSlotsScreen({ journeys, assessments, onBack }: Props) {
  const [profiles, setProfiles] = useState<PushSlotProfile[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [permGranted, setPermGranted] = useState<boolean | null>(null);
  const [pushStatus, setPushStatus] = useState<PushStatus>('not-set-up');

  useEffect(() => {
    ensurePermission().then(setPermGranted);
    loadProfiles().then(p => {
      setProfiles(p);
      setLoaded(true);
      syncPushRegistration(p).then(setPushStatus).catch(() => {});
    });
    AsyncStorage.getItem(DISMISSED_KEY)
      .then(raw => setDismissed(raw ? (JSON.parse(raw) as string[]) : []))
      .catch(() => {});
  }, []);

  const suggestions = useMemo(
    () => (loaded ? suggestAlerts(journeys, { existing: profiles, assessments, dismissed }) : []),
    [loaded, journeys, profiles, assessments, dismissed],
  );

  const persist = useCallback(async (next: PushSlotProfile[]) => {
    setProfiles(next);
    await saveProfiles(next);
    await scheduleNext24h(next).catch(() => {});
    const anyEnabled = next.some(p => p.enabled && profileLines(p).length);
    const push = await syncPushRegistration(next, true).catch((): PushStatus => 'failed');
    setPushStatus(push);
    if (anyEnabled) {
      await registerPushSlotsTask().catch(() => {}); // fallback if push isn't set up
      runAlertCheck(next).catch(() => {}); // no-op while server push is on
    } else {
      await unregisterPushSlotsTask().catch(() => {});
    }
  }, []);

  const handleChange = useCallback(
    (next: PushSlotProfile) => persist(profiles.map(p => (p.id === next.id ? next : p))),
    [profiles, persist],
  );

  const handleRemove = useCallback(
    (id: string) => persist(profiles.filter(p => p.id !== id)),
    [profiles, persist],
  );

  const handleAdd = useCallback(
    (profile: PushSlotProfile) => {
      setShowAdd(false);
      persist([...profiles, profile]);
    },
    [profiles, persist],
  );

  const addSuggestions = useCallback(
    (list: AlertSuggestion[]) => {
      const now = Date.now();
      persist([...profiles, ...list.map((s, i) => suggestionToProfile(s, now + i))]);
    },
    [profiles, persist],
  );

  const dismiss = useCallback((key: string) => {
    setDismissed(cur => {
      const next = [...cur, key];
      AsyncStorage.setItem(DISMISSED_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  }, []);

  return (
    <View style={styles.container}>
      <View style={styles.headerRow}>
        <Pressable onPress={onBack} style={styles.backBtn}>
          <Text style={styles.backBtnText}>‹ Back</Text>
        </Pressable>
        <Text style={styles.title}>Delay alerts</Text>
        <Pressable onPress={() => setShowAdd(true)} style={styles.addBtn}>
          <Text style={styles.addBtnText}>+ Custom</Text>
        </Pressable>
      </View>

      {permGranted === false && (
        <Text style={styles.permWarning}>
          Notification permission required. Enable in Settings › Notifications.
        </Text>
      )}

      <ScrollView contentContainerStyle={{ paddingBottom: spacing.l }}>
        {suggestions.length > 0 && (
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={styles.sectionTitle}>Suggested from your journeys</Text>
              {suggestions.length > 1 && (
                <Pressable onPress={() => addSuggestions(suggestions)}>
                  <Text style={styles.sectionAction}>Add all {suggestions.length}</Text>
                </Pressable>
              )}
            </View>
            {suggestions.map(s => (
              <SuggestionCard
                key={s.key}
                s={s}
                onAdd={() => addSuggestions([s])}
                onDismiss={() => dismiss(s.key)}
              />
            ))}
          </View>
        )}

        <View style={styles.section}>
          {profiles.length > 0 && <Text style={styles.sectionTitle}>Your alerts</Text>}
          {loaded && profiles.length === 0 ? (
            <View style={styles.emptyState}>
              <Text style={styles.emptyTitle}>No alerts yet</Text>
              <Text style={styles.emptyBody}>
                {suggestions.length
                  ? 'Add a suggestion above, or set up a custom alert for any journey.'
                  : 'Set up an alert for a journey you make regularly. Once you have a few weeks of journeys, suggestions appear here.'}
              </Text>
              <Pressable style={styles.emptyAddBtn} onPress={() => setShowAdd(true)}>
                <Text style={styles.emptyAddBtnText}>Set up a custom alert</Text>
              </Pressable>
            </View>
          ) : (
            profiles.map(p => (
              <ProfileCard
                key={p.id}
                profile={p}
                onChange={handleChange}
                onRemove={() => handleRemove(p.id)}
              />
            ))
          )}
        </View>

        <Text style={styles.footnote}>
          {pushStatus === 'on'
            ? "Alerts are sent from our server within about 5 minutes of TfL reporting a problem, even if the app is closed. Only each alert's lines, days and times are sent, never your journeys."
            : pushStatus === 'failed'
              ? "Couldn't reach the alert server, so the app is checking TfL itself for now: when you open it and when iOS lets it run in the background. An alert can arrive late."
              : 'The app checks TfL when you open it and whenever iOS lets it run in the background, so an alert can arrive late.'}
        </Text>
      </ScrollView>

      <AddProfileModal
        visible={showAdd}
        onClose={() => setShowAdd(false)}
        onAdd={handleAdd}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginBottom: spacing.m },
  sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  sectionTitle: { color: colors.textDim, fontSize: 13, fontWeight: '700', textTransform: 'uppercase', marginBottom: spacing.s },
  sectionAction: { color: colors.accentBright, fontSize: 14, fontWeight: '600', marginBottom: spacing.s },
  suggestCard: { borderColor: colors.accentBright, borderStyle: 'dashed' },
  cardOff: { opacity: 0.6 },
  cardMeta: { color: colors.text, fontSize: 12.5, marginTop: 4 },
  stripeCol: { flexDirection: 'row', gap: 2, alignSelf: 'stretch', marginRight: spacing.s },
  suggestActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.s },
  primaryBtn: { backgroundColor: colors.accentBright, borderRadius: 8, paddingVertical: spacing.xs, paddingHorizontal: spacing.m },
  primaryBtnText: { color: '#fff', fontSize: 14, fontWeight: '700' },
  ghostBtn: { paddingVertical: spacing.xs, paddingHorizontal: spacing.m },
  ghostBtnText: { color: colors.textDim, fontSize: 14, fontWeight: '600' },
  optionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: spacing.s },
  optionLabel: { color: colors.text, fontSize: 13.5, flex: 1, marginRight: spacing.s },
  segment: { flexDirection: 'row', borderWidth: 1, borderColor: colors.cardBorder, borderRadius: 8, overflow: 'hidden' },
  segmentBtn: { paddingVertical: spacing.xs, paddingHorizontal: spacing.s },
  segmentBtnActive: { backgroundColor: colors.accentBright },
  segmentText: { color: colors.textDim, fontSize: 12.5, fontWeight: '600' },
  segmentTextActive: { color: '#fff' },
  hint: { color: colors.textDim, fontSize: 13, marginBottom: spacing.s },
  footnote: { color: colors.textDim, fontSize: 12, lineHeight: 17, textAlign: 'center', paddingHorizontal: spacing.m },
  container: { flex: 1 },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: spacing.m,
  },
  backBtn: { paddingRight: spacing.m },
  backBtnText: { color: colors.accentBright, fontSize: 16, fontWeight: '600' },
  title: { flex: 1, color: colors.text, fontSize: 22, fontWeight: '800', textAlign: 'center' },
  addBtn: {
    backgroundColor: colors.accentBright,
    borderRadius: 8,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.m,
  },
  addBtnText: { color: '#fff', fontSize: 14, fontWeight: '700' },
  permWarning: {
    color: colors.warn,
    fontSize: 13,
    marginBottom: spacing.m,
    textAlign: 'center',
  },
  card: {
    backgroundColor: colors.card,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: 12,
    padding: spacing.m,
    marginBottom: spacing.m,
  },
  cardHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.s, marginBottom: spacing.s },
  lineIndicator: { width: 4, borderRadius: 2, alignSelf: 'stretch' },
  cardTitle: { color: colors.text, fontSize: 15, fontWeight: '700' },
  cardSub: { color: colors.textDim, fontSize: 12.5, marginTop: 2 },
  dayRow: { flexDirection: 'row', gap: spacing.xs, marginBottom: spacing.s },
  dayChip: {
    paddingHorizontal: spacing.s,
    paddingVertical: spacing.xs,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.cardBorder,
  },
  dayChipActive: { backgroundColor: colors.accentBright, borderColor: colors.accentBright },
  dayChipText: { color: colors.textDim, fontSize: 12, fontWeight: '600' },
  dayChipTextActive: { color: '#fff' },
  removeBtn: { alignSelf: 'flex-end', paddingVertical: spacing.xs },
  removeBtnText: { color: colors.bad, fontSize: 13, fontWeight: '600' },
  emptyState: { alignItems: 'center', paddingTop: spacing.xl, paddingHorizontal: spacing.l },
  emptyTitle: { color: colors.text, fontSize: 18, fontWeight: '700', marginBottom: spacing.s },
  emptyBody: {
    color: colors.textDim,
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    marginBottom: spacing.m,
  },
  emptyAddBtn: {
    backgroundColor: colors.accentBright,
    borderRadius: 12,
    paddingVertical: spacing.m,
    paddingHorizontal: spacing.l,
  },
  emptyAddBtnText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  // Modal
  modalContainer: { flex: 1, backgroundColor: colors.bg, padding: spacing.l },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.l,
  },
  modalTitle: { color: colors.text, fontSize: 20, fontWeight: '700' },
  modalClose: { color: colors.accentBright, fontSize: 16 },
  lineGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.s },
  lineChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    borderWidth: 2,
    borderRadius: 20,
    paddingVertical: spacing.s,
    paddingHorizontal: spacing.m,
    marginBottom: spacing.xs,
  },
  lineColorDot: { width: 10, height: 10, borderRadius: 5 },
  lineChipText: { color: colors.text, fontSize: 14, fontWeight: '600' },
  // Station picker
  pickerNav: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: spacing.m,
    gap: spacing.s,
  },
  pickerNavBtn: { color: colors.accentBright, fontSize: 16, fontWeight: '600', marginRight: spacing.s },
  pickerNavTitle: { flex: 1, color: colors.text, fontSize: 16, fontWeight: '700' },
  searchInput: {
    backgroundColor: colors.card,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s,
    color: colors.text,
    fontSize: 15,
    marginBottom: spacing.s,
  },
  stationRow: {
    paddingVertical: spacing.s,
    paddingHorizontal: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.cardBorder,
  },
  stationName: { color: colors.text, fontSize: 15, fontWeight: '500' },
  stationFull: { color: colors.textDim, fontSize: 12, marginTop: 1 },
  pickerEmpty: { color: colors.textDim, textAlign: 'center', paddingTop: spacing.xl, fontSize: 14 },
  // Time picker
  confirmBtn: {
    backgroundColor: colors.accentBright,
    borderRadius: 8,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.m,
  },
  confirmBtnText: { color: '#fff', fontSize: 14, fontWeight: '700' },
  timeSlotRow: {
    height: 52,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.m,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.cardBorder,
  },
  timeSlotRowWatched: { backgroundColor: colors.card },
  timeSlotTag: { color: colors.textDim, fontSize: 12, fontWeight: '600' },
  stepLabel: { color: colors.textDim, fontSize: 12, marginTop: 2 },
  summaryCard: {
    backgroundColor: colors.card,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: 12,
    padding: spacing.m,
    marginBottom: spacing.s,
  },
  timeSlotRowSelected: { backgroundColor: colors.accentBright },
  timeSlotText: { color: colors.text, fontSize: 18 },
  timeSlotTextSelected: { color: '#fff', fontWeight: '700' },
});
