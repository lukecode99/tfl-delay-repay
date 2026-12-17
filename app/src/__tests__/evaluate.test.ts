// ALERT-EVAL: shared foreground/background alert decision.
import { evaluateAlerts, isProfileActive, linesToCheck, londonDate, londonParts } from '../disruptions/evaluate';
import type { PushSlotProfile } from '../disruptions/push-slots';

// December: London time = UTC.
const MON_0815 = new Date('2026-12-14T08:15:00Z'); // Mon 14 Dec 2026 08:15
const MON_1300 = new Date('2026-12-14T13:00:00Z');
const TUE_0815 = new Date('2026-12-15T08:15:00Z');

function profile(over: Partial<PushSlotProfile> = {}): PushSlotProfile {
  return {
    id: 'p1',
    line: 'victoria',
    lines: ['victoria', 'northern'],
    origin: 'Brixton',
    destination: 'Bank',
    slots: [15, 16, 17, 18, 19], // 07:30–10:00
    days: [1, 2, 3, 4, 5],
    enabled: true,
    alertOn: 'any',
    ...over,
  };
}

const minor = (line: string) => ({ line, severity: 9, description: 'Minor Delays', reason: 'Signal failure' });
const severe = (line: string) => ({ line, severity: 6, description: 'Severe Delays', reason: null });
const good = (line: string) => ({ line, severity: 10, description: 'Good Service' });

describe('isProfileActive / linesToCheck', () => {
  it('is active in the window, on its days, when enabled', () => {
    expect(isProfileActive(profile(), MON_0815)).toBe(true);
    expect(isProfileActive(profile(), MON_1300)).toBe(false);
    expect(isProfileActive(profile({ days: [6, 7] }), MON_0815)).toBe(false);
    expect(isProfileActive(profile({ enabled: false }), MON_0815)).toBe(false);
  });
  it('lists every line of active profiles once', () => {
    expect(linesToCheck([profile(), profile({ id: 'p2' })], MON_0815).sort()).toEqual(['northern', 'victoria']);
  });
});

describe('evaluateAlerts', () => {
  it('alerts once per line, not once per status text', () => {
    const r1 = evaluateAlerts([profile()], [minor('victoria'), minor('northern')], MON_0815, null);
    expect(r1.alerts.map(a => a.line).sort()).toEqual(['northern', 'victoria']);
    expect(r1.alerts[0].data).toEqual({ kind: 'disruption', line: r1.alerts[0].line });
    const r2 = evaluateAlerts([profile()], [minor('victoria'), minor('northern')], MON_0815, r1.state);
    expect(r2.alerts).toHaveLength(0);
  });

  it('alerts again for a new episode after the line recovered', () => {
    const r1 = evaluateAlerts([profile()], [minor('victoria')], MON_0815, null);
    const r2 = evaluateAlerts([profile()], [good('victoria')], MON_0815, r1.state);
    const r3 = evaluateAlerts([profile()], [minor('victoria')], MON_0815, r2.state);
    expect(r3.alerts).toHaveLength(1);
  });

  it('alerts when things get worse, not when they get better', () => {
    const r1 = evaluateAlerts([profile()], [minor('victoria')], MON_0815, null);
    const r2 = evaluateAlerts([profile()], [severe('victoria')], MON_0815, r1.state);
    expect(r2.alerts.map(a => a.title)).toEqual(['Victoria line: Severe Delays']);
    const fresh = evaluateAlerts([profile()], [severe('victoria')], MON_0815, null);
    const better = evaluateAlerts([profile()], [minor('victoria')], MON_0815, fresh.state);
    expect(better.alerts).toHaveLength(0);
  });

  it('respects "major only"', () => {
    const p = profile({ alertOn: 'major' });
    expect(evaluateAlerts([p], [minor('victoria')], MON_0815, null).alerts).toHaveLength(0);
    expect(evaluateAlerts([p], [severe('victoria')], MON_0815, null).alerts).toHaveLength(1);
  });

  it('holds an alert until the travel window, then fires it', () => {
    const out = evaluateAlerts([profile()], [minor('victoria')], MON_1300, null);
    expect(out.alerts).toHaveLength(0);
    const tue = evaluateAlerts([profile()], [minor('victoria')], TUE_0815, out.state);
    expect(tue.alerts).toHaveLength(1);
  });

  it('resets state on a new London day', () => {
    const r1 = evaluateAlerts([profile()], [minor('victoria')], MON_0815, null);
    expect(r1.state.date).toBe('2026-12-14');
    const r2 = evaluateAlerts([profile()], [minor('victoria')], TUE_0815, r1.state);
    expect(r2.alerts).toHaveLength(1);
  });

  it('ignores informational statuses', () => {
    const info = { line: 'victoria', severity: 19, description: 'Information' };
    expect(evaluateAlerts([profile()], [info], MON_0815, null).alerts).toHaveLength(0);
  });
});

describe('londonParts', () => {
  it('uses London wall-clock time in summer (BST = UTC+1)', () => {
    // 07:15 UTC on Mon 13 Jul 2026 is 08:15 in London.
    expect(londonParts(new Date('2026-07-13T07:15:00Z'))).toEqual({ date: '2026-07-13', dow: 1, mins: 8 * 60 + 15 });
    expect(isProfileActive(profile(), new Date('2026-07-13T07:15:00Z'))).toBe(true);
  });
});

describe('londonDate', () => {
  it('uses the London date, not UTC, just after midnight in BST', () => {
    // 00:30 BST on 1 Jul is still 30 Jun in UTC.
    expect(londonDate(new Date('2026-06-30T23:30:00Z'))).toBe('2026-07-01');
  });
});
