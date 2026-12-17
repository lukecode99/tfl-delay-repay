// Push service core (push-worker/src/core.ts): registration + 5-minute run.
import { parseRegistration, register, runOnce, type Kv, type PushMessage, type PushTicket } from '../../../push-worker/src/core';

function memKv(): Kv & { data: Map<string, string>; writes: number } {
  const data = new Map<string, string>();
  const kv = {
    data,
    writes: 0,
    get: async (k: string) => data.get(k) ?? null,
    put: async (k: string, v: string) => { kv.writes++; data.set(k, v); },
    delete: async (k: string) => { data.delete(k); },
    list: async (p: string) => [...data.keys()].filter(k => k.startsWith(p)),
  };
  return kv;
}

const TOKEN = 'ExponentPushToken[abcdefghijklmnop]';
const ID = 'install-0123456789abcdef';
const PROFILE = {
  id: 'p1', line: 'victoria', lines: ['victoria', 'northern'], origin: 'Brixton', destination: 'Bank',
  slots: [15, 16, 17, 18, 19], days: [1, 2, 3, 4, 5], enabled: true, alertOn: 'any',
};
const MON_0815 = new Date('2026-12-14T08:15:00Z');
const MON_1300 = new Date('2026-12-14T13:00:00Z');
const minor = { line: 'victoria', severity: 9, description: 'Minor Delays', reason: 'Signal failure' };
const good = { line: 'northern', severity: 10, description: 'Good Service' };

describe('parseRegistration', () => {
  it('keeps only what alerting needs (no station names)', () => {
    const r = parseRegistration({ token: TOKEN, profiles: [PROFILE] });
    expect(typeof r).toBe('object');
    const { profiles } = r as Exclude<typeof r, string>;
    expect(profiles[0]).toMatchObject({ lines: ['victoria', 'northern'], origin: '', destination: '', days: [1, 2, 3, 4, 5] });
  });
  it('rejects bad tokens and junk', () => {
    expect(parseRegistration({ token: 'nope', profiles: [] })).toBe('bad token');
    expect(parseRegistration({ token: TOKEN, profiles: 'x' })).toBe('profiles must be an array');
    expect(parseRegistration(null)).toBe('body must be an object');
  });
});

describe('runOnce', () => {
  async function setup() {
    const kv = memKv();
    expect(await register(kv, ID, { token: TOKEN, profiles: [PROFILE] }, MON_0815)).toBe(204);
    return kv;
  }
  const okPush = (sent: PushMessage[][]) => async (m: PushMessage[]): Promise<PushTicket[]> => {
    sent.push(m);
    return m.map(() => ({ status: 'ok' as const }));
  };

  it('pushes a new disruption once, then stays quiet', async () => {
    const kv = await setup();
    const sent: PushMessage[][] = [];
    const deps = { kv, now: MON_0815, fetchStatuses: async () => [minor, good], sendPush: okPush(sent) };
    expect((await runOnce(deps)).sent).toBe(1);
    expect(sent[0][0]).toMatchObject({ to: TOKEN, title: 'Victoria line: Minor Delays', data: { kind: 'disruption', line: 'victoria' } });
    expect((await runOnce(deps)).sent).toBe(0);
  });

  it('does not call TfL when nobody is in a travel window', async () => {
    const kv = await setup();
    let called = false;
    const r = await runOnce({ kv, now: MON_1300, fetchStatuses: async () => { called = true; return []; }, sendPush: okPush([]) });
    expect(called).toBe(false);
    expect(r.checked).toBe(false);
  });

  it('writes to KV only when state changes', async () => {
    const kv = await setup();
    const deps = { kv, now: MON_0815, fetchStatuses: async () => [minor], sendPush: okPush([]) };
    await runOnce(deps);
    const before = kv.writes;
    await runOnce(deps);
    expect(kv.writes).toBe(before);
  });

  it('forgets a phone Expo says is no longer registered', async () => {
    const kv = await setup();
    const r = await runOnce({
      kv, now: MON_0815, fetchStatuses: async () => [minor],
      sendPush: async m => m.map(() => ({ status: 'error' as const, details: { error: 'DeviceNotRegistered' } })),
    });
    expect(r.removed).toBe(1);
    expect(kv.data.has(`dev:${ID}`)).toBe(false);
  });

  it('keeps dedupe state when the phone re-registers', async () => {
    const kv = await setup();
    const sent: PushMessage[][] = [];
    const deps = { kv, now: MON_0815, fetchStatuses: async () => [minor], sendPush: okPush(sent) };
    await runOnce(deps);
    await register(kv, ID, { token: TOKEN, profiles: [PROFILE] }, MON_0815);
    await runOnce(deps);
    expect(sent).toHaveLength(1);
  });
});
