// Alert profile model and line catalogue. Pure (no React Native imports) so
// the push service (notify-service/) bundles it alongside evaluate.ts.

export type AlertLevel = 'any' | 'major';

export interface PushSlotProfile {
  id: string;
  /** Primary TfL line ID (e.g. 'jubilee'). Always lines[0] after loadProfiles(). */
  line: string;
  /** Every line this commute uses (interchange journeys have several). */
  lines?: string[];
  origin: string;      // display only
  destination: string; // display only
  /** 30-min slot indices (0–47) representing the usual departure window */
  slots: number[];
  /** ISO days of week: 1=Mon … 7=Sun */
  days: number[];
  enabled: boolean;
  /** Which statuses alert: any disruption, or only major ones. Default 'any'. */
  alertOn?: AlertLevel;
  /** Daily "check before you leave" reminder even when service is good.
   *  Undefined (profiles saved before this field) = true, to keep old behaviour. */
  remind?: boolean;
  /** Where the profile came from — 'suggested' profiles were built from history. */
  source?: 'custom' | 'suggested';
}

/** Every line a profile watches (handles pre-`lines` profiles). */
export function profileLines(p: PushSlotProfile): string[] {
  const ls = p.lines?.filter(Boolean) ?? [];
  if (ls.length) return ls;
  return p.line ? [p.line] : [];
}

/** Normalise a stored profile to the current shape. */
export function normaliseProfile(p: PushSlotProfile): PushSlotProfile {
  const lines = profileLines(p);
  return { ...p, lines, line: lines[0] ?? '', alertOn: p.alertOn ?? 'any' };
}

/** Unique enabled line ids across profiles — the user's "your lines". */
export function enabledLineIds(profiles: PushSlotProfile[]): string[] {
  return [...new Set(profiles.filter(p => p.enabled).flatMap(profileLines))];
}

// --- Line catalogue ---

export const ALL_LINES: { id: string; name: string; color: string }[] = [
  { id: 'bakerloo',         name: 'Bakerloo',          color: '#B36305' },
  { id: 'central',          name: 'Central',            color: '#E32017' },
  { id: 'circle',           name: 'Circle',             color: '#FFD300' },
  { id: 'district',         name: 'District',           color: '#00782A' },
  { id: 'dlr',              name: 'DLR',                color: '#00A4A7' },
  { id: 'elizabeth',        name: 'Elizabeth',          color: '#6950A1' },
  { id: 'hammersmith-city', name: 'Hammersmith & City', color: '#F3A9BB' },
  { id: 'jubilee',          name: 'Jubilee',            color: '#A0A5A9' },
  { id: 'liberty',          name: 'Liberty',            color: '#5D6061' },
  { id: 'lioness',          name: 'Lioness',            color: '#FAA61A' },
  { id: 'metropolitan',     name: 'Metropolitan',       color: '#9B0056' },
  { id: 'mildmay',          name: 'Mildmay',            color: '#0077AD' },
  { id: 'northern',         name: 'Northern',           color: '#000000' },
  { id: 'piccadilly',       name: 'Piccadilly',         color: '#003688' },
  { id: 'suffragette',      name: 'Suffragette',        color: '#5BBD72' },
  { id: 'victoria',         name: 'Victoria',           color: '#0098D4' },
  { id: 'waterloo-city',    name: 'Waterloo & City',    color: '#95CDBA' },
  { id: 'weaver',           name: 'Weaver',             color: '#823A62' },
  { id: 'windrush',         name: 'Windrush',           color: '#ED1B00' },
];

export function lineDisplayName(id: string): string {
  return ALL_LINES.find(l => l.id === id)?.name ?? id;
}
