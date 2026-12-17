// Shared notification service (notify-service/): registration, generic send,
// TfL watcher. Storage is an in-memory Store.
import { register, runWatchers, sendFromApi } from '../../../notify-service/src/core';
import { APPS } from '../../../notify-service/src/apps';
import { parseProfiles } from '../../../notify-service/src/apps/tfl';
import type { DeviceRow, PushMessage, PushTicket, Store } from '../../../notify-service/src/types';

function memStore(): Store & { rows: Map<string, DeviceRow & { app: string }>; stateWrites: number } {
  const rows = new Map<string, DeviceRow & { app: string }>();
  const runs = new Map<string, { at: string; summary: unknown }>();
  const k = (a: string, i: string) => `${a}|${i}`;
  const of = (a: string) => [...rows.values()].filter(r => r.app === a);
  const s = {
    rows,
    stateWrites: 0,
    async upsertDevice(app: string, id: string, token: string, rules: unknown, topics: string[]) {
      const prev = rows.get(k(app, id));
      rows.set(k(app, id), { app, installId: id, token, rules, topics, state: prev?.state ?? null });
    },
    async deleteDevice(app: string, id: string) { rows.delete(k(app, id)); },
    async listDevices(app: string) { return of(app); },
    async devicesForTopic(app: string, t: string) { return of(app).filter(r => r.topics.includes(t)); },
    async devicesById(app: string, ids: string[]) { return of(app).filter(r => ids.includes(r.installId)); },
    async setState(app: string, id: string, state: unknown) { s.stateWrites++; const r = rows.get(k(app, id)); if (r) r.state = state; },
    async logRun(name: string, at: Date, summary: unknown) { runs.set(name, { at: at.toISOString(), summary }); },
    async runs() { return [...runs].map(([name, v]) => ({ name, ...v })); },
  };
  return s;
}

const TOKEN = 'ExponentPushToken[abcdefghijklmnop]';
const TOKEN2 = 'ExponentPushToken[qrstuvwxyz012345]';
const ID = 'install-0123456789abcdef';
const ID2 = 'install-fedcba9876543210';
const PROFILE = {
  id: 'p1', line: 'victoria', lines: ['victoria', 'northern'], origin: 'Brixton', destination: 'Bank',
  slots: [15, 16, 17, 18, 19], days: [1, 2, 3, 4, 5], enabled: true, alertOn: 'any',
};
const MON_0815 = new Date('2026-12-14T08:15:00Z');
const MON_1300 = new Date('2026-12-14T13:00:00Z');
const TFL_BODY = [
  { id: 'victoria', lineStatuses: [{ statusSeverity: 9, statusSeverityDescription: 'Minor Delays', reason: 'Signal failure' }] },
  { id: 'northern', lineStatuses: [{ statusSeverity: 10, statusSeverityDescription: 'Good Service' }] },
];

const okPush = (sent: PushMessage[][]) => async (m: PushMessage[]): Promise<PushTicket[]> => {
  sent.push(m);
  return m.map(() => ({ status: 'ok' as const }));
};

function watchDeps(store: Store, now: Date, sent: PushMessage[][], opts: { fetched?: string[]; push?: (m: PushMessage[]) => Promise<PushTicket[]> } = {}) {
  return {
    store, apps: APPS, now, env: {},
    sendPushFor: () => opts.push ?? okPush(sent),
    fetchJson: async (url: string) => { opts.fetched?.push(url); return TFL_BODY; },
  };
}

describe('register', () => {
  it('stores TfL rules without station names', async () => {
    const store = memStore();
    expect((await register(store, APPS.tfl, ID, { token: TOKEN, profiles: [PROFILE] }, MON_0815)).status).toBe(204);
    const row = store.rows.get(`tfl|${ID}`)!;
    expect((row.rules as { profiles: { origin: string; lines: string[] }[] }).profiles[0]).toMatchObject({ origin: '', lines: ['victoria', 'northern'] });
  });
  it('rejects bad tokens, ids and profiles', async () => {
    const store = memStore();
    expect((await register(store, APPS.tfl, ID, { token: 'nope', profiles: [] }, MON_0815)).status).toBe(400);
    expect((await register(store, APPS.tfl, 'short', { token: TOKEN, profiles: [] }, MON_0815)).status).toBe(400);
    expect((await register(store, APPS.tfl, ID, { token: TOKEN, profiles: 'x' }, MON_0815)).error).toBe('profiles must be an array');
  });
  it('keeps each app separate', async () => {
    const store = memStore();
    await register(store, APPS.tfl, ID, { token: TOKEN, profiles: [PROFILE] }, MON_0815);
    await register(store, APPS['gluten-safe'], ID, { token: TOKEN, topics: ['recalls'] }, MON_0815);
    expect(await store.listDevices('tfl')).toHaveLength(1);
    expect((await store.listDevices('gluten-safe'))[0].topics).toEqual(['recalls']);
  });
});

describe('sendFromApi (other apps, e.g. Gluten Safe)', () => {
  it('sends to a topic and forgets dead phones', async () => {
    const store = memStore();
    await register(store, APPS['gluten-safe'], ID, { token: TOKEN, topics: ['recalls'] }, MON_0815);
    await register(store, APPS['gluten-safe'], ID2, { token: TOKEN2, topics: ['recalls', 'news'] }, MON_0815);
    const r = await sendFromApi(store, 'gluten-safe', async m => m.map(x =>
      x.to === TOKEN2 ? { status: 'error' as const, details: { error: 'DeviceNotRegistered' } } : { status: 'ok' as const }),
      { topic: 'recalls', title: 'Product recall', body: 'Brand X bread' });
    expect(r.result).toEqual({ sent: 1, removed: 1, targeted: 2 });
    expect(await store.listDevices('gluten-safe')).toHaveLength(1);
  });
  it('sends to install ids, and validates input', async () => {
    const store = memStore();
    await register(store, APPS['gluten-safe'], ID, { token: TOKEN }, MON_0815);
    const sent: PushMessage[][] = [];
    expect((await sendFromApi(store, 'gluten-safe', okPush(sent), { to: [ID], title: 'Hi', body: 'x' })).result?.sent).toBe(1);
    expect((await sendFromApi(store, 'gluten-safe', okPush(sent), { title: 'Hi', body: 'x' })).status).toBe(400);
  });
});

describe('TfL watcher', () => {
  async function setup() {
    const store = memStore();
    await register(store, APPS.tfl, ID, { token: TOKEN, profiles: [PROFILE] }, MON_0815);
    return store;
  }

  it('pushes a new disruption once, then stays quiet', async () => {
    const store = await setup();
    const sent: PushMessage[][] = [];
    const r1 = await runWatchers(watchDeps(store, MON_0815, sent));
    expect(r1.tfl).toMatchObject({ ok: true, sent: 1, checked: true });
    expect(sent[0][0]).toMatchObject({ to: TOKEN, title: 'Victoria line: Minor Delays', data: { kind: 'disruption', line: 'victoria' } });
    await runWatchers(watchDeps(store, MON_0815, sent));
    expect(sent).toHaveLength(1);
  });

  it('does not call TfL when nobody is in a travel window', async () => {
    const store = await setup();
    const fetched: string[] = [];
    const r = await runWatchers(watchDeps(store, MON_1300, [], { fetched }));
    expect(fetched).toEqual([]);
    expect(r.tfl).toMatchObject({ checked: false });
  });

  it('writes state only when it changes', async () => {
    const store = await setup();
    await runWatchers(watchDeps(store, MON_0815, []));
    const before = store.stateWrites;
    await runWatchers(watchDeps(store, MON_0815, []));
    expect(store.stateWrites).toBe(before);
  });

  it('keeps dedupe state across re-registration', async () => {
    const store = await setup();
    const sent: PushMessage[][] = [];
    await runWatchers(watchDeps(store, MON_0815, sent));
    await register(store, APPS.tfl, ID, { token: TOKEN, profiles: [PROFILE] }, MON_0815);
    await runWatchers(watchDeps(store, MON_0815, sent));
    expect(sent).toHaveLength(1);
  });

  it('records a failed run without throwing', async () => {
    const store = await setup();
    const r = await runWatchers({ ...watchDeps(store, MON_0815, []), fetchJson: async () => { throw new Error('TfL down'); } });
    expect(r.tfl).toMatchObject({ ok: false });
    expect((await store.runs())[0].name).toBe('tfl');
  });
});

describe('parseProfiles', () => {
  it('caps and cleans', () => {
    expect(parseProfiles(Array(21).fill(PROFILE))).toBe('at most 20 profiles');
    expect(parseProfiles([{ ...PROFILE, lines: ['DROP TABLE'] }])).toEqual([]);
  });
});
