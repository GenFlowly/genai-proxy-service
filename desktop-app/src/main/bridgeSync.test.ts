import type { HostIdentity } from '../facade/types';
import type { AttachOffer, SyncStatus } from '../sync/syncEngine';
import { ATTACH_OFFER_EVENT, BRIDGE_CHANNELS, sendAttachOffer, sendSyncStatus, settingsBridge, SettingsBridgeDeps, SYNC_STATUS_EVENT } from './bridge';
import { PRELOAD_ATTACH_OFFER_EVENT, PRELOAD_CHANNELS, PRELOAD_SYNC_STATUS_EVENT } from './preload';

const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
const STATUS: SyncStatus = {
  account: 'cus_1', phase: 'idle', online: true, lastSyncAt: '2026-12-22T10:00:00.000Z', pendingCount: 2, lastError: null, nextRetryAt: null,
  local: { conversations: 1, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 }, offer: null, detached: false,
};
const OFFER: AttachOffer = { account: { id: 'cus_1', name: 'Neel K' }, conversations: 3, agents: 1, jobs: 2, instructions: 1, parts: 2, connectors: 2, keys: [{ name: 'GitHub', replaces: false }] };

function setup() {
  const log = jest.fn();
  const sync = {
    status: jest.fn(() => STATUS),
    syncNow: jest.fn(async () => ({ ...STATUS, pendingCount: 0 })),
    offerAttach: jest.fn(async () => undefined),
    attachLocalData: jest.fn(async () => ({ rows: 3 })),
    dismissAttachOffer: jest.fn(),
    removeAccountData: jest.fn(async (id: string) => {
      if (id !== 'cus_1') throw new Error('Not an account on this Mac.');
    }),
    partitions: jest.fn(() => [{ id: 'cus_1', displayName: 'Neel K', attachedAt: null, current: true, counts: { conversations: 1, messages: 2, agents: 0, localAgents: 0, jobs: 0, instructions: 1, parts: 2 } }]),
  };
  const deps = {
    identity: { current: () => LOCAL, signIn: jest.fn(async () => undefined), signOut: { run: jest.fn(async () => ({ keysRemoved: 0 })) } },
    sync,
    confirm: jest.fn(async () => true),
    log,
  } as unknown as SettingsBridgeDeps;
  return { bridge: settingsBridge(deps), sync, log };
}

describe('the sync calls of the bridge (UA-461)', () => {
  it('answers the status, Sync now, the attach, its dismissal and the partitions from the engine, logging each ask', async () => {
    const { bridge, sync, log } = setup();
    expect(await bridge.syncStatus()).toEqual(STATUS);
    expect(await bridge.syncNow()).toMatchObject({ pendingCount: 0 });
    await bridge.offerAttach();
    expect(sync.offerAttach).toHaveBeenCalledTimes(1);
    expect(await bridge.attachLocalData()).toEqual({ rows: 3 });
    await bridge.dismissAttachOffer();
    expect(sync.dismissAttachOffer).toHaveBeenCalledTimes(1);
    expect(await bridge.partitions()).toEqual([expect.objectContaining({ id: 'cus_1', current: true })]);
    expect(log.mock.calls.map(([event]) => event)).toEqual(['sync now asked', 'attach offer asked', 'attach asked']);
  });

  it('removes an account’s data by a checked id, and refuses one that is not a string or not held', async () => {
    const { bridge, sync, log } = setup();
    await bridge.removeAccountData('cus_1');
    expect(sync.removeAccountData).toHaveBeenCalledWith('cus_1');
    expect(log).toHaveBeenCalledWith('remove account data asked', { account: 'cus_1' });
    await expect(bridge.removeAccountData(42)).rejects.toThrow('Not an account.');
    await expect(bridge.removeAccountData('')).rejects.toThrow('Not an account.');
    await expect(bridge.removeAccountData('x'.repeat(500))).rejects.toThrow('Not an account.');
    await expect(bridge.removeAccountData('cus_other')).rejects.toThrow('Not an account on this Mac.');
    expect(sync.removeAccountData).toHaveBeenCalledTimes(2);
  });

  it('sends the status and the attach offer only to the main window showing our site', () => {
    const send = jest.fn();
    const target = (url: string) => ({ isDestroyed: () => false, getURL: () => url, send });
    expect(sendSyncStatus(target('unbiase-app://app/settings/mac-app/account'), STATUS, ['unbiase-app://app'])).toBe(true);
    expect(send).toHaveBeenCalledWith(SYNC_STATUS_EVENT, STATUS);
    expect(sendAttachOffer(target('unbiase-app://app/build'), OFFER, ['unbiase-app://app'])).toBe(true);
    expect(send).toHaveBeenCalledWith(ATTACH_OFFER_EVENT, OFFER);
    expect(sendSyncStatus(target('https://auth.genflowly.com/u/login'), STATUS, ['unbiase-app://app'])).toBe(false);
    expect(sendAttachOffer(null, OFFER, ['unbiase-app://app'])).toBe(false);
  });

  it('the preload carries the same channels and events', () => {
    expect(PRELOAD_CHANNELS).toEqual(BRIDGE_CHANNELS);
    expect(PRELOAD_SYNC_STATUS_EVENT).toBe(SYNC_STATUS_EVENT);
    expect(PRELOAD_ATTACH_OFFER_EVENT).toBe(ATTACH_OFFER_EVENT);
    for (const call of ['syncStatus', 'syncNow', 'offerAttach', 'attachLocalData', 'dismissAttachOffer', 'removeAccountData', 'partitions'] as const) {
      expect(BRIDGE_CHANNELS[call]).toMatch(/^unbiase:/);
    }
  });
});
