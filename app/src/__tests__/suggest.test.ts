// ALERT-SUGGEST v2: top commutes from journey history → ready-made alerts.
import { suggestAlerts, suggestionToProfile } from '../disruptions/suggest';
import type { PushSlotProfile } from '../disruptions/push-slots';
import type { StoredJourney } from '../journeys/db';

let nextId = 1;
function j(date: string, tapIn: string, origin: string, dest: string | null): StoredJourney {
  return {
    id: nextId++,
    card: 'TEST',
    date,
    tapInTime: tapIn,
    tapOutTime: null,
    origin,
    destination: dest,
    charge: 2.8,
    incomplete: false,
    rawAction: 'Journey',
    importedAt: '2026-12-01T00:00:00Z',
    cardDisplayId: null,
  } as StoredJourney;
}

const NOW = new Date('2026-12-17T12:00:00Z');
// Weekdays in the 3 weeks before NOW (Mon 30 Nov … Fri 18 Dec 2026).
const WEEKDAYS = [
  '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04',
  '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11',
  '2026-12-14', '2026-12-15', '2026-12-16',
];

function commute(): StoredJourney[] {
  const out: StoredJourney[] = [];
  WEEKDAYS.forEach((d, i) => {
    out.push(j(d, i % 2 ? '08:05' : '08:20', 'Brixton', 'Oxford Circus'));
    out.push(j(d, i % 2 ? '17:40' : '18:05', 'Oxford Circus', 'Brixton'));
  });
  return out;
}

describe('suggestAlerts', () => {
  it('returns nothing for no history', () => {
    expect(suggestAlerts([], { now: NOW })).toEqual([]);
  });

  it('finds the morning and evening commute as separate suggestions', () => {
    const s = suggestAlerts(commute(), { now: NOW });
    expect(s).toHaveLength(2);
    const am = s.find(x => x.origin === 'Brixton')!;
    const pm = s.find(x => x.origin === 'Oxford Circus')!;
    expect(am.lines).toEqual(['victoria']);
    expect(am.days).toEqual([1, 2, 3, 4, 5]);
    expect(am.usualTime).toMatch(/^08:/);
    expect(pm.usualTime).toMatch(/^1[78]:/);
    expect(am.trips).toBe(WEEKDAYS.length);
  });

  it('ignores pairs with fewer than 3 trips and journeys older than the lookback', () => {
    const js = [
      j('2026-12-14', '10:00', 'Brixton', 'Victoria'),
      j('2026-12-15', '10:00', 'Brixton', 'Victoria'),
      j('2026-06-01', '10:00', 'Bank', 'Stratford'),
      j('2026-06-02', '10:00', 'Bank', 'Stratford'),
      j('2026-06-03', '10:00', 'Bank', 'Stratford'),
    ];
    expect(suggestAlerts(js, { now: NOW })).toEqual([]);
  });

  it('caps at max and ranks the most frequent first', () => {
    const js = [
      ...commute(),
      ...['2026-12-05', '2026-12-12', '2026-12-13'].map(d => j(d, '11:00', 'Bank', 'Stratford')),
      ...['2026-12-05', '2026-12-12', '2026-12-13'].map(d => j(d, '13:00', 'Euston', 'Warren Street')),
      ...['2026-12-06', '2026-12-13', '2026-12-14'].map(d => j(d, '15:00', 'Stockwell', 'Vauxhall')),
    ];
    const s = suggestAlerts(js, { now: NOW, max: 3 });
    expect(s).toHaveLength(3);
    expect(s[0].trips).toBe(WEEKDAYS.length);
    expect(s[1].trips).toBe(WEEKDAYS.length);
  });

  it('counts disrupted trips from assessments and uses planner lines for interchange trips', () => {
    // Brixton → Bank has no single line in the tube graph.
    const trips = WEEKDAYS.slice(0, 4).map(d => j(d, '08:10', 'Brixton', 'Bank'));
    const assessments = new Map(
      trips.map((t, i) => [
        t.id,
        {
          plausibleLines: ['victoria', 'northern', ...(i === 0 ? ['jubilee'] : [])],
          disruption: i < 2 ? { line: 'victoria' } : undefined,
        },
      ]),
    );
    const [s] = suggestAlerts(trips, { now: NOW, assessments });
    expect(s.lines.sort()).toEqual(['northern', 'victoria']);
    expect(s.disruptedTrips).toBe(2);
  });

  it('skips commutes an existing alert already covers, and dismissed ones', () => {
    const [am, pm] = suggestAlerts(commute(), { now: NOW });
    const existing: PushSlotProfile[] = [suggestionToProfile(am)];
    const left = suggestAlerts(commute(), { now: NOW, existing });
    expect(left.map(x => x.key)).toEqual([pm.key]);
    expect(suggestAlerts(commute(), { now: NOW, dismissed: [am.key, pm.key] })).toEqual([]);
  });
});

describe('suggestionToProfile', () => {
  it('builds an enabled multi-line profile with the reminder off', () => {
    const [s] = suggestAlerts(commute(), { now: NOW });
    const p = suggestionToProfile(s, 1);
    expect(p).toMatchObject({
      line: 'victoria',
      lines: ['victoria'],
      enabled: true,
      remind: false,
      alertOn: 'any',
      source: 'suggested',
    });
    expect(p.slots).toEqual(s.slots);
  });
});
