import { RunnerApi } from '../runner/api';
import { Runner } from '../runner/runner';
import { Harness, harness, settle, synced, USER, waitFor } from '../../test/sync/harness';
import { offlineLine } from '../main/menu';
import { PROBE_MS } from './syncEngine';
import { PUSHED_TABLES } from '../store/buildStore';

const P = USER.id;
const CACHED = { mode: 'cached' as const, user: USER };

describe('signed in but offline: the cached account (UA-460)', () => {
  let h: Harness;
  afterEach(() => {
    h?.cleanup();
    h = undefined as unknown as Harness;
  });

  it('the runner polls no server jobs under a cached account: without a token its calls never reach the network and it signs itself out', async () => {
    const fetchImpl = jest.fn();
    const api = new RunnerApi('https://api.example', () => null, { fetch: fetchImpl });
    const timers = { setTimeout: jest.fn(() => 1), clearTimeout: jest.fn() };
    const states: string[] = [];
    const runner = new Runner({ api, runnerId: 'r1', deviceName: 'mac', appVersion: '0.4.0', adapters: async () => [], log: jest.fn(), timers });
    runner.onState((state) => states.push(state.kind));

    runner.signIn();
    await settle();

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await api.nextJob('r1', 1)).toEqual({ status: 401, body: null });
    expect(states).toEqual(['connecting', 'signed-out']);
    expect(timers.setTimeout).not.toHaveBeenCalled();
  });

  it('probes the origin every 30 s while cached, asks the identity to reconnect once it answers, then syncs as signed in', async () => {
    h = await harness({ identity: CACHED });
    h.online.value = false;
    const mine = h.store.createConversation(P, { title: 'Written offline' });
    h.engine.start();
    await waitFor(() => h.timers.pending().includes(PROBE_MS), 'the first probe to be due');

    expect(h.engine.status()).toMatchObject({ account: P, phase: 'offline', online: false, pendingCount: 1 });
    await h.timers.advance(PROBE_MS);
    await waitFor(() => h.timers.pending().includes(PROBE_MS), 'the next probe to be due');
    expect(h.identity.reconnect).not.toHaveBeenCalled();

    h.online.value = true;
    await h.timers.advance(PROBE_MS);
    await synced(h);

    expect(h.identity.reconnect).toHaveBeenCalledTimes(1);
    expect(h.identity.state().mode).toBe('signedIn');
    expect(h.server.conversations.get(mine.id)?.title).toBe('Written offline');
    expect(h.engine.status()).toMatchObject({ phase: 'idle', online: true, pendingCount: 0 });
    expect(h.timers.pending()).not.toContain(PROBE_MS);
  });

  it('keeps probing when the identity stays cached after a reachable probe', async () => {
    h = await harness({ identity: CACHED });
    h.identity.reconnect.mockImplementation(async () => undefined);
    h.engine.start();
    await waitFor(() => h.timers.pending().includes(PROBE_MS), 'the first probe to be due');
    await h.timers.advance(PROBE_MS);
    await waitFor(() => h.timers.pending().includes(PROBE_MS), 'the next probe to be due');
    expect(h.identity.reconnect).toHaveBeenCalledTimes(1);
    expect(h.server.pushes).toHaveLength(0);
    expect(h.server.pulls).toHaveLength(0);
  });

  it('a signed-in account that goes cached stops syncing and shows offline with what waits', async () => {
    h = await harness({ identity: { mode: 'signedIn', user: USER } });
    h.engine.start();
    await synced(h);
    h.identity.set(CACHED);
    h.store.createConversation(P, { title: 'Offline edit' });
    h.store.createConversation(P, { title: 'Another offline edit' });
    await settle();

    const status = h.engine.status();
    expect(status).toMatchObject({ phase: 'offline', online: false, pendingCount: 2 });
    expect(offlineLine(status.pendingCount)).toBe('Offline: 2 changes waiting to sync');
    expect(h.timers.pending()).not.toContain(10_000);
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(2);
  });
});
