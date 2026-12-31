import type { HostIdentity } from '../facade/types';
import type { AttachOffer, PartitionInfo, SyncStatus } from '../sync/syncEngine';
import { ATTACH_OFFER_EVENT, BRIDGE_CHANNELS, NOT_CONFIRMED, sendAttachOffer, sendSyncStatus, settingsBridge, SettingsBridgeDeps, SYNC_STATUS_EVENT } from './bridge';
import type { ConfirmRequest } from './jobDialogs';
import { named } from './page';
import { PRELOAD_ATTACH_OFFER_EVENT, PRELOAD_CHANNELS, PRELOAD_SYNC_STATUS_EVENT } from './preload';

const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
const STATUS: SyncStatus = {
  account: 'cus_1', phase: 'idle', online: true, lastSyncAt: '2026-12-22T10:00:00.000Z', pendingCount: 2, lastError: null, nextRetryAt: null,
  local: { conversations: 1, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 }, offer: null, detached: false,
};
const OFFER: AttachOffer = { account: { id: 'cus_1', name: 'Neel K' }, conversations: 3, agents: 1, jobs: 2, instructions: 1, parts: 2, connectors: 2, keys: [{ name: 'GitHub', replaces: false }] };

function setup(more: object = {}) {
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
    erased: jest.fn(async (): Promise<void> => undefined),
    partitions: jest.fn((_withinMs?: number): PartitionInfo[] => [{ id: 'cus_1', displayName: 'Neel K', attachedAt: null, current: true, counts: { conversations: 1, projects: 2, messages: 2, agents: 3, localAgents: 3, jobs: 0, instructions: 1, parts: 2, connectors: 4 }, unsynced: 0 }]),
  };
  const confirm = jest.fn(async (_request: ConfirmRequest) => true);
  const deps = {
    identity: { current: () => LOCAL, signIn: jest.fn(async () => undefined), signOut: { run: jest.fn(async () => ({ keysRemoved: 0 })) } },
    sync,
    confirm,
    log,
    ...more,
  } as unknown as SettingsBridgeDeps;
  const [account] = sync.partitions();
  const unsynced = (...counts: (number | null)[]) => {
    for (const count of counts) sync.partitions.mockReturnValueOnce([{ ...account, unsynced: count }]);
  };
  return { bridge: settingsBridge(deps), sync, log, confirm, unsynced };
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

  it("waits for the removed rows to leave the engine's file last: the account is signed out by then, its keys are gone, and nothing is held up (UA-841)", async () => {
    const done: string[] = [];
    const step = (what: string) => async () => { done.push(what); };
    const { bridge, sync } = setup({
      apart: async (run: () => Promise<unknown>) => { await run(); done.push('apart ended'); },
      addresses: { list: () => [], forget: () => true, forgetPartition: step('keys') },
    });
    sync.removeAccountData.mockImplementation(step('rows, signed out'));
    sync.erased.mockImplementation(step('erased'));
    await bridge.removeAccountData('cus_1');
    expect(done).toEqual(['rows, signed out', 'keys', 'apart ended', 'erased']);
  });

  it('says what of an account exists only on this Mac before it is removed, and asks for that apart (UA-830)', async () => {
    const { bridge, sync, log, confirm, unsynced } = setup();
    const goes = 'Its 1 conversations, 2 projects, 3 agents, 0 coding jobs, 1 instructions and 4 connectors on this Mac are deleted.';
    await bridge.removeAccountData('cus_1');
    expect(confirm.mock.calls).toEqual([[{ title: `Remove ${named('Neel K')}'s data from this Mac?`, message: `${goes} What is in Unbiase AI's cloud stays. You are signed out.`, action: 'Remove' }]]);

    const asked = async (...counts: (number | null)[]) => {
      confirm.mockClear();
      unsynced(...counts);
      await bridge.removeAccountData('cus_1');
      return confirm.mock.calls.map(([request]) => [request.message, request.loss]);
    };
    const choice = "Also delete what exists only on this Mac. It can't be brought back.";
    const only = `${goes} Only what is in Unbiase AI's cloud stays. You are signed out.`;
    expect(await asked(25)).toEqual([[only, {
      warning: "At least 25 changes exist only on this Mac: they never reached Unbiase AI's cloud.", choice,
    }]]);
    expect(await asked(1)).toEqual([[only, {
      warning: "At least 1 change exists only on this Mac: it never reached Unbiase AI's cloud.", choice,
    }]]);
    expect(await asked(null)).toEqual([[only, {
      warning: "This Mac can't tell whether all of it is in Unbiase AI's cloud.", choice,
    }]]);
    expect(log).toHaveBeenCalledWith('account data removal confirmed', { account: 'cus_1', unsynced: 'unknown', keys: 0 });
    // Written while the window was open: what was agreed to had a copy in the cloud, this doesn't.
    expect((await asked(0, 2)).map(([, loss]) => !!loss)).toEqual([false, true]);

    sync.removeAccountData.mockClear();
    unsynced(25);
    confirm.mockResolvedValueOnce(false);
    await expect(bridge.removeAccountData('cus_1')).rejects.toThrow(NOT_CONFIRMED);
    unsynced(0, 2);
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(bridge.removeAccountData('cus_1')).rejects.toThrow(NOT_CONFIRMED);
    expect(sync.removeAccountData).not.toHaveBeenCalled();
  });

  it('names no numbers when this Mac cannot say what the account has here, and asks within a few seconds (UA-829)', async () => {
    const { bridge, sync, confirm } = setup();
    const [account] = sync.partitions();
    sync.partitions.mockClear();
    sync.partitions.mockReturnValueOnce([{ ...account, current: false, counts: null, unsynced: null }]);
    await bridge.removeAccountData('cus_1');
    expect(confirm.mock.calls[0][0]).toMatchObject({
      message: "All of its data on this Mac is deleted. Only what is in Unbiase AI's cloud stays.",
      loss: { warning: "This Mac can't tell whether all of it is in Unbiase AI's cloud." },
    });
    expect(sync.partitions.mock.calls).toEqual([[3_000]]);
    // The list on the page may wait for an engine that is starting.
    await bridge.partitions();
    expect(sync.partitions).toHaveBeenLastCalledWith();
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
