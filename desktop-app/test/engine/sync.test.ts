import fs from 'fs';
import os from 'os';
import path from 'path';
import { newToken } from '../../src/engine/auth';
import { VendorGateway } from '../../src/engine/gateway';
import { EngineHost, type CodingPort, type McpPort } from '../../src/engine/hostServer';
import { accountBody, EngineSync, type EngineSyncDeps, REGISTER_AGAIN_MS, SYNC_ACCOUNT_PATH, SYNC_CHANGED_PATH, SYNC_NOW_PATH, SYNC_STATUS_PATH } from '../../src/engine/sync';
import type { EngineCounts, VendorKeysInCloud } from '../../src/engine/partitions';
import { MemoryVault, STAGED_KEY_SUFFIX, type VendorKeyName, vendorKeysOf } from '../../src/runner/secrets';
import { type AttachableKeys, attachableVendorKeys } from '../../src/sync/attachKeys';
import { SyncError } from '../../src/sync/syncError';
import { engineRequest, type EngineReply, type EngineRequest } from '../../src/engine/unixHttp';
import type { HostIdentity } from '../../src/facade/types';
import type { Account } from '../../src/store/buildStore';
import type { SyncStatus } from '../../src/sync/syncEngine';

const USER = { id: 'cus_1', name: 'Ana', email: 'ana@example.com' };
const STATUS: SyncStatus = {
  account: 'cus_1', phase: 'idle', online: true, lastSyncAt: '2026-12-24T10:00:00.000Z', pendingCount: 0, lastError: null, nextRetryAt: null,
  local: { conversations: 1, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 }, offer: null, detached: false,
};

function fakeEngine(answer: (request: EngineRequest) => { status: number; body?: unknown } = () => ({ status: 200, body: STATUS })) {
  const seen: EngineRequest[] = [];
  let up = true;
  const request = async (req: EngineRequest): Promise<EngineReply> => {
    seen.push(req);
    if (!up) throw new Error('The engine is not running.');
    const reply = answer(req);
    return { status: reply.status, headers: {}, body: Buffer.from(JSON.stringify(reply.body ?? {})) };
  };
  return { seen, request, down: () => { up = false; }, answerWith: (next: typeof answer) => { answer = next; } };
}

function sync(engine: ReturnType<typeof fakeEngine>, identity: HostIdentity, log = jest.fn()) {
  return new EngineSync({ request: engine.request, identity: () => identity, runnerId: 'r-1', deviceName: 'Ana\u2019s Mac', log });
}

describe('the sync client in the sidecar, as the app drives it (UA-630)', () => {
  it('sends who the app is on every identity change, with this Mac\'s runner and name, and no address of ours', async () => {
    const engine = fakeEngine();
    let identity: HostIdentity = { mode: 'signedIn', user: USER };
    const client = new EngineSync({ request: engine.request, identity: () => identity, runnerId: 'r-1', deviceName: 'Ana\u2019s Mac', log: jest.fn() });
    await client.identityChanged();
    expect(engine.seen.map((r) => [r.method, r.path])).toEqual([['POST', SYNC_ACCOUNT_PATH]]);
    expect(JSON.parse(String(engine.seen[0].body))).toEqual({
      mode: 'signedIn', partition: 'cus_1', user: { id: 'cus_1', name: 'Ana', email: 'ana@example.com' }, runnerId: 'r-1', deviceName: 'Ana\u2019s Mac',
    });
    expect(client.status()).toEqual(STATUS);
    identity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
    await client.identityChanged();
    expect(JSON.parse(String(engine.seen[1].body))).toMatchObject({ mode: 'local', partition: 'local', user: null });
    expect(accountBody({ mode: 'none' }, { runnerId: 'r', deviceName: 'd' })).toMatchObject({ mode: 'none', partition: null, user: null });
  });

  it('a sidecar that came up hears the identity again, and Sync now and the status are its routes', async () => {
    const engine = fakeEngine((req) => ({ status: 200, body: req.path === SYNC_NOW_PATH ? { ...STATUS, pendingCount: 3 } : STATUS }));
    const client = sync(engine, { mode: 'signedIn', user: USER });
    await client.engineReady();
    const after = await client.syncNow();
    expect(after.pendingCount).toBe(3);
    expect(await client.fetchStatus()).toEqual(STATUS);
    expect(engine.seen.map((r) => [r.method, r.path])).toEqual([['POST', SYNC_ACCOUNT_PATH], ['POST', SYNC_NOW_PATH], ['GET', SYNC_STATUS_PATH]]);
  });

  it('a status the sidecar posts reaches the listeners; an unreadable one is logged and dropped', () => {
    const log = jest.fn();
    const client = sync(fakeEngine(), { mode: 'signedIn', user: USER }, log);
    const heard: SyncStatus[] = [];
    client.onStatus((status) => heard.push(status));
    client.statusPosted({ ...STATUS, phase: 'offline', online: false });
    client.statusPosted({ nonsense: true });
    expect(heard).toHaveLength(1);
    expect(client.status()).toMatchObject({ phase: 'offline', online: false });
    expect(log).toHaveBeenCalledWith('engine sync status unreadable');
  });

  it('a status that was overtaken on its way, posted or as an answer, is dropped; those of a sidecar that restarted count anew', async () => {
    let answers: SyncStatus = { ...STATUS, seq: 2, phase: 'syncing' };
    const client = sync(fakeEngine(() => ({ status: 200, body: answers })), { mode: 'signedIn', user: USER });
    client.statusPosted({ ...STATUS, seq: 3, phase: 'idle' });
    client.statusPosted({ ...STATUS, seq: 1, phase: 'syncing' });
    expect(client.status().phase).toBe('idle');
    expect((await client.fetchStatus()).phase).toBe('idle');
    client.statusPosted({ ...STATUS, seq: 4, phase: 'offline' });
    expect(client.status().phase).toBe('offline');
    answers = { ...STATUS, seq: 1, phase: 'syncing' };
    await client.engineReady();
    expect(client.status().phase).toBe('syncing');
  });

  it('while the engine is down the calls fail quietly and the last status stands', async () => {
    const engine = fakeEngine();
    const log = jest.fn();
    const client = sync(engine, { mode: 'signedIn', user: USER }, log);
    await client.identityChanged();
    engine.down();
    await client.identityChanged();
    expect(await client.syncNow()).toEqual(STATUS);
    expect(log.mock.calls.filter(([event]) => event === 'engine sync call failed')).toHaveLength(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain('token');
  });
});

describe('the bridge with the engine on: the offer, attach, removal and the accounts go to the sidecar, never the TypeScript engine (UA-630)', () => {
  const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
  const COUNTS: EngineCounts = { onlyHere: null, conversations: 2, projects: 4, agents: 1, jobs: 3, instructions: 0, parts: 0, connectors: 1 };

  function fakes(identity: HostIdentity, more: Partial<EngineSyncDeps> = {}) {
    const calls: string[] = [];
    const accounts = new Map<string, Account>();
    const store = {
      upsertAccount: jest.fn((account: { id: string; kind: 'local' | 'customer'; displayName?: string | null }): Account => {
        const row: Account = { displayName: null, attachedAt: null, detachedAt: null, createdAt: '2026-12-24T00:00:00.000Z', updatedAt: '2026-12-24T00:00:00.000Z', ...accounts.get(account.id), id: account.id, kind: account.kind, ...(account.displayName !== undefined && { displayName: account.displayName }) };
        accounts.set(account.id, row);
        return row;
      }),
      account: jest.fn((id: string) => accounts.get(id) ?? null),
      accounts: jest.fn(() => [...accounts.values()]),
      attachPartition: jest.fn(() => { calls.push('store attach'); return { rows: 2 }; }),
      removePartition: jest.fn((id: string) => { calls.push(`store remove ${id}`); accounts.delete(id); }),
    };
    let counts = COUNTS;
    let refuse: string | null = null;
    const partitions = {
      attach: jest.fn(async (from: string, to: string) => {
        calls.push(`engine attach ${from} ${to}`);
        if (refuse) throw new SyncError(refuse);
        return { rows: 5 };
      }),
      remove: jest.fn(async (partition: string) => { calls.push(`engine remove ${partition}`); if (refuse) throw new SyncError(refuse); }),
      removeLater: jest.fn((partition: string) => { if (refuse === 'ENGINE_FAILED') calls.push(`engine notes ${partition}`); return refuse === 'ENGINE_FAILED'; }),
      counts: jest.fn(async (_partition: string, _withinMs?: number) => counts),
      erased: jest.fn(async () => { calls.push('erased'); }),
      keysQuiet: jest.fn(async () => undefined),
      keySet: jest.fn(async () => undefined),
      keyAddress: jest.fn(async () => null),
    };
    const engine = fakeEngine();
    const signOut = jest.fn(async () => void calls.push('signed out'));
    const log = jest.fn();
    const who = { identity, leaving: null as string | null };
    let cloud: VendorKeysInCloud | null = { keys: [], answered: true };
    const vault = new MemoryVault();
    const vendors = attachableVendorKeys(vault, { quiet: async () => undefined, inCloud: async () => cloud, setHere: async (partition, { vendor }) => void calls.push(`set here ${partition} ${vendor}`) });
    /** One connector of This Mac's that needs no key moved. */
    const connectors: AttachableKeys = { offer: async () => [{ name: 'GitHub', replaces: false }], named: () => [], ofRows: true, inUse: async () => new Set(), text: async () => undefined, copy: async () => true, delete: async () => undefined };
    const attachEnded = jest.fn((account: string) => { calls.push(`ended ${account}`); });
    const client = new EngineSync({
      request: engine.request, identity: () => who.identity, runnerId: 'r-1', deviceName: 'Mac', log,
      partitions, store, signOut, attachEnded,
      leave: (account) => { who.leaving = account; calls.push(`leaving ${account}`); }, leaving: () => who.leaving !== null,
      vendorKeysHere: () => vendorKeysOf(vault, 'local').length,
      attachable: {
        keys: [connectors, {
          ...vendors,
          copy: async (from, to, id, ...rest) => { calls.push(`copy ${id}`); return vendors.copy(from, to, id, ...rest); },
          delete: async (partition, id, only) => { calls.push(`delete ${partition} ${id}`); return vendors.delete(partition, id, only); },
        }],
        addresses: { prune: async () => undefined, copy: () => [], forget: () => undefined },
      },
      ...more,
    });
    return { client, connectors, attachEnded, calls, store, partitions, engine, signOut, log, who, vault, setCounts: (c: typeof COUNTS) => { counts = c; }, refuseWith: (code: string) => { refuse = code; }, cloudHas: (keys: VendorKeyName[], answered: boolean | null = true) => { cloud = { keys, answered }; } };
  }

  it("a sign-in from This Mac raises the offer from the sidecar's counts, carried in the status the page sees, until Not now or the attach", async () => {
    const h = fakes(LOCAL);
    const offers: unknown[] = [];
    const statuses: SyncStatus[] = [];
    h.client.onAttachOffer((offer) => offers.push(offer));
    h.client.onStatus((status) => statuses.push(status));
    await h.client.identityChanged();
    expect(offers).toEqual([]);
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    const offered = { conversations: 2, agents: 1, jobs: 3, instructions: 0, parts: 0, connectors: 1 };
    expect(offers).toEqual([{ account: USER, ...offered, keys: [{ name: 'GitHub', replaces: false }] }]);
    expect(h.client.status().offer).toEqual(offers[0]);
    expect(h.store.upsertAccount).toHaveBeenCalledWith({ id: 'cus_1', kind: 'customer', displayName: 'Ana' });
    expect(h.log).toHaveBeenCalledWith('attach offered', { ...offered, from: 'engine' });
    // The sidecar's own posts keep the offer; the page reads the sidecar's local counts, not the store's.
    h.client.statusPosted({ ...STATUS, local: { ...COUNTS } });
    expect(h.client.status()).toMatchObject({ offer: offers[0], local: COUNTS });
    h.client.dismissAttachOffer();
    expect(h.client.status().offer).toBeNull();
    expect(statuses.at(-1)!.offer).toBeNull();

    // Nothing of This Mac's: no offer; a sidecar restart (engineReady) raises none either.
    h.who.identity = LOCAL;
    await h.client.identityChanged();
    h.setCounts({ onlyHere: null, conversations: 0, projects: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 });
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    expect(offers).toHaveLength(1);
    h.setCounts(COUNTS);
    await h.client.engineReady();
    expect(offers).toHaveLength(1);
  });

  it("Sync attaches the sidecar's rows first, then the store's, answers the offer and never runs the TypeScript engine; a PARTITION_BUSY leaves everything", async () => {
    const h = fakes(LOCAL);
    await h.client.identityChanged();
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    expect(h.client.status().offer).not.toBeNull();
    expect(await h.client.attachLocalData()).toEqual({ rows: 7 });
    expect(h.calls).toEqual(['engine attach local cus_1', 'store attach', 'ended cus_1']);
    expect(h.store.upsertAccount).toHaveBeenCalledWith({ id: 'local', kind: 'local', displayName: 'This Mac' });
    expect(h.client.status().offer).toBeNull();
    // Its rows, and the vendor keys that waited for it, go up at once.
    expect(h.engine.seen.map((r) => r.path)).toEqual([SYNC_ACCOUNT_PATH, SYNC_ACCOUNT_PATH, SYNC_NOW_PATH]);

    // Answered: there is no question to say yes to, until the page asks for it.
    await expect(h.client.attachLocalData()).rejects.toThrow('Nothing is offered to this account.');
    h.refuseWith('PARTITION_BUSY');
    await h.client.offerAttach();
    await expect(h.client.attachLocalData()).rejects.toMatchObject({ code: 'PARTITION_BUSY' });
    expect(h.calls.slice(3)).toEqual(['engine attach local cus_1', 'ended cus_1']);
    expect(h.client.status().offer).not.toBeNull();
  });

  it("nothing of This Mac's moves and no run is asked for before the person said yes: not while the question waits or shows, nor after Not now, and with a yes only once rows and keys moved (UA-663)", async () => {
    const h = fakes(LOCAL);
    await h.vault.set('llm', 'local/openai', 'sk-local');
    h.cloudHas([], null);
    const runs = () => h.engine.seen.filter((r) => r.path === SYNC_NOW_PATH).length;
    const untouched = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      expect([h.calls, runs(), h.vault.names('llm')]).toEqual([[], 0, ['local/openai']]);
    };
    h.client.statusPosted({ ...STATUS, keysAsked: false });
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    await untouched();
    h.cloudHas([]);
    h.client.statusPosted({ ...STATUS, keysAsked: true });
    await untouched();
    expect(h.client.status().offer).not.toBeNull();
    h.client.dismissAttachOffer();
    h.client.statusPosted({ ...STATUS, keysAsked: true });
    await h.client.engineReady();
    await expect(h.client.attachLocalData()).rejects.toThrow('Nothing is offered to this account.');
    await untouched();
    await h.client.offerAttach();
    await untouched();

    const runsWhileMoving: number[] = [];
    for (const move of [h.partitions.attach, h.store.attachPartition, h.attachEnded] as jest.Mock[]) {
      const moves = move.getMockImplementation()!;
      move.mockImplementation((...args: unknown[]) => { runsWhileMoving.push(runs()); return moves(...args) as unknown; });
    }
    await h.client.attachLocalData();
    expect([runsWhileMoving, h.calls.at(-1)]).toEqual([[0, 0, 0], 'ended cus_1']);
    expect([h.vault.names('llm'), runs()]).toEqual([['cus_1/openai'], 1]);
  });

  it("the question of a first sign-in waits until the cloud was asked for the account's keys, and then names the one it replaces (UA-663)", async () => {
    const h = fakes(LOCAL);
    const offers: unknown[] = [];
    h.client.onAttachOffer((offer) => offers.push(offer.keys.map(({ name, replaces }) => [name, replaces])));
    await h.vault.set('llm', 'local/openai', 'sk-local');
    h.cloudHas([], null);
    await h.client.identityChanged();
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    const posted = async (more: Partial<SyncStatus>) => {
      h.client.statusPosted({ ...STATUS, account: USER.id, ...more });
      await new Promise((resolve) => setImmediate(resolve));
    };
    await posted({ keysAsked: false });
    // Pressed before that, the button says that it can't be told yet.
    await expect(h.client.offerAttach()).rejects.toMatchObject({ code: 'ATTACH_KEYS_UNCHECKED' });
    expect([offers, h.partitions.counts.mock.calls.length]).toEqual([[], 2]);

    h.cloudHas([{ namespace: 'llm', vendor: 'openai' }]);
    await posted({ account: 'cus_2', keysAsked: true });
    expect(offers).toEqual([]);
    await posted({ keysAsked: true });
    expect(offers).toEqual([[['GitHub', false], ['OpenAI', true]]]);
    // Asked once: Not now is the answer until the next sign-in.
    h.client.dismissAttachOffer();
    await posted({ keysAsked: true });
    expect([offers.length, h.client.status().offer]).toEqual([1, null]);
  });

  const settled = () => new Promise((resolve) => setImmediate(resolve));

  /** Signed in with a key of This Mac's, to an account whose cloud doesn't know this Mac. */
  async function unregistered(registerAgain: jest.Mock<Promise<boolean>, []>) {
    const h = fakes(LOCAL, { registerAgain });
    const offers: (string | boolean)[][] = [];
    h.client.onAttachOffer((offer) => offers.push(offer.keys.map(({ name, replaces }) => `${name} ${replaces}`)));
    await h.vault.set('llm', 'local/openai', 'sk-local');
    const signIn = async (id = 'cus_1') => {
      h.who.identity = LOCAL;
      await h.client.identityChanged();
      h.cloudHas([], null);
      h.who.identity = { mode: 'signedIn', user: { ...USER, id } };
      await h.client.identityChanged();
    };
    const posted = async (more: Partial<SyncStatus> = {}) => {
      h.cloudHas([], more.unregistered === undefined);
      h.client.statusPosted({ ...STATUS, account: 'cus_1', keysAsked: true, ...more });
      await settled();
    };
    await signIn();
    return { ...h, offers, signIn, posted, changes: () => h.engine.seen.filter((r) => r.path === SYNC_CHANGED_PATH).length };
  }

  it("a Mac the account doesn't know registers again, once, and the question waits for the ask after that (UA-663)", async () => {
    let answer!: (registered: boolean) => void;
    const registerAgain = jest.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const h = await unregistered(registerAgain);
    await h.posted({ unregistered: true });
    await h.posted({ unregistered: true });
    expect([registerAgain.mock.calls.length, h.changes(), h.offers]).toEqual([1, 0, []]);
    answer(true);
    await settled();
    expect([h.changes(), h.offers]).toEqual([1, []]);
    await h.posted();
    expect(h.offers).toEqual([['GitHub false', 'OpenAI false']]);

    // Refused all the same: no second try, which would never end.
    await h.signIn();
    await h.posted({ unregistered: true });
    answer(true);
    await settled();
    await h.posted({ unregistered: true });
    expect([registerAgain.mock.calls.length, h.changes(), h.offers.at(-1)]).toEqual([2, 2, ['GitHub false', 'OpenAI true']]);
  });

  it("where it can't be registered the question comes all the same, saying of each key that it replaces, and a later run tries again (UA-663)", async () => {
    const registerAgain = jest.fn(async () => false);
    const h = await unregistered(registerAgain);
    await h.posted({ unregistered: true });
    expect([h.offers, h.changes()]).toEqual([[['GitHub false', 'OpenAI true']], 0]);
    registerAgain.mockRejectedValueOnce(new Error('no')).mockResolvedValue(true);
    const now = jest.spyOn(Date, 'now');
    try {
      // Not with every status of a run.
      await h.posted({ unregistered: true });
      expect(registerAgain).toHaveBeenCalledTimes(1);
      for (const [minutes, tries, changes] of [[1, 2, 0], [2, 3, 1], [60, 3, 1]]) {
        now.mockReturnValue(Date.parse('2099-01-01T00:00:00Z') + minutes * REGISTER_AGAIN_MS);
        await h.posted({ unregistered: true });
        expect([registerAgain.mock.calls.length, h.offers.length, h.changes()]).toEqual([tries, 1, changes]);
      }
    } finally {
      now.mockRestore();
    }
  });

  it("a status that was overtaken doesn't ask the question (UA-663)", async () => {
    const h = await unregistered(jest.fn(async () => true));
    await h.posted({ keysAsked: false, seq: 5 });
    await h.posted({ seq: 4 });
    expect(h.offers).toEqual([]);
    await h.posted({ seq: 6 });
    expect(h.offers).toHaveLength(1);
  });

  it('a registration that ends after the person left does nothing for whoever is here then (UA-663)', async () => {
    let answer!: (registered: boolean) => void;
    const h = await unregistered(jest.fn(() => new Promise<boolean>((resolve) => { answer ??= resolve; })));
    await h.posted({ unregistered: true });
    await h.signIn('cus_2');
    answer(true);
    await settled();
    expect([h.changes(), h.offers]).toEqual([0, []]);
  });

  it("vendor keys a stopped Sync left under This Mac without data are counted, asked about when the person presses the button, never by themselves (UA-663)", async () => {
    const h = fakes(LOCAL);
    h.setCounts({ onlyHere: null, conversations: 0, projects: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 });
    h.connectors.offer = async () => [];
    await h.client.identityChanged();
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    await h.client.offerAttach();
    expect([h.client.status().local.vendorKeys, h.client.status().offer]).toEqual([0, null]);

    await h.vault.set('llm', 'local/openai', 'sk-local');
    h.who.identity = LOCAL;
    await h.client.identityChanged();
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    expect([h.client.status().local.vendorKeys, h.client.status().offer]).toEqual([1, null]);
    await h.client.offerAttach();
    expect(h.client.status().offer?.keys.map(({ name }) => name)).toEqual(['OpenAI']);
    await h.client.attachLocalData();
    expect([h.client.status().local.vendorKeys, h.vault.names('llm')]).toEqual([0, ['cus_1/openai']]);
  });

  it('a question that still waits goes with the sign-out, or once the button asked it (UA-663)', async () => {
    const h = fakes(LOCAL);
    const offers: string[] = [];
    h.client.onAttachOffer((offer) => offers.push(offer.account.id));
    const signIn = async (id: string) => {
      h.who.identity = LOCAL;
      await h.client.identityChanged();
      h.partitions.counts.mockRejectedValueOnce(new SyncError('ENGINE_STARTING'));
      h.who.identity = { mode: 'signedIn', user: { ...USER, id } };
      await h.client.identityChanged();
    };
    const posted = async (account: string) => {
      h.client.statusPosted({ ...STATUS, account, keysAsked: true });
      await new Promise((resolve) => setImmediate(resolve));
    };
    await signIn('cus_1');
    h.who.identity = LOCAL;
    await h.client.identityChanged();
    await posted('cus_1');
    expect(offers).toEqual([]);
    await signIn('cus_2');
    await h.client.offerAttach();
    h.client.dismissAttachOffer();
    await posted('cus_2');
    expect(offers).toEqual(['cus_2']);
  });

  it("nothing is asked while the sidecar can't say what is here: the button says so, a sign-in goes on without, and a refused Sync keeps its own reason (UA-663)", async () => {
    const h = fakes(LOCAL);
    await h.client.identityChanged();
    h.partitions.counts.mockRejectedValue(new SyncError('ENGINE_STARTING'));
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    expect(h.client.status().offer).toBeNull();
    expect(h.log).toHaveBeenCalledWith('attach not offered yet', { error: expect.stringContaining('(ENGINE_STARTING)') });
    await expect(h.client.offerAttach()).rejects.toMatchObject({ code: 'ENGINE_STARTING' });
    // The accounts' list does without the numbers.
    expect((await h.client.partitions()).map((p) => [p.id, p.counts])).toEqual([['cus_1', null]]);

    h.partitions.counts.mockResolvedValue(COUNTS);
    await h.vault.set('llm', 'local/openai', 'sk-local');
    await h.client.offerAttach();
    await h.vault.set('llm', 'cus_1/openai', 'sk-account');
    h.partitions.counts.mockRejectedValue(new SyncError('ENGINE_STARTING'));
    await expect(h.client.attachLocalData()).rejects.toMatchObject({ code: 'ATTACH_KEYS_CHANGED' });
  });

  it('a yes counts only for the account the question was about (UA-663)', async () => {
    const h = fakes({ mode: 'signedIn', user: USER });
    await h.client.identityChanged();
    await h.client.offerAttach();
    h.who.identity = { mode: 'signedIn', user: { ...USER, id: 'cus_2' } };
    await h.client.identityChanged();
    await expect(h.client.attachLocalData()).rejects.toThrow('Nothing is offered to this account.');
    expect(h.calls).toEqual([]);
  });

  it("This Mac's vendor keys are named in the offer after the connectors', moved once the sidecar's rows did, each with its row; a refusal or Not now moves none (UA-666)", async () => {
    const h = fakes(LOCAL);
    await h.vault.set('llm', 'local/openai', 'sk-local-openai');
    await h.vault.set('llm', `local/openai${STAGED_KEY_SUFFIX}`, 'sk-local-staged');
    await h.vault.set('vectordb', 'local/zilliz', 'zilliz-local');
    await h.vault.set('llm', 'cus_1/openai', 'sk-account-openai');
    await h.client.identityChanged();
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    expect(h.client.status().offer?.keys).toEqual([
      { name: 'GitHub', replaces: false },
      { name: 'OpenAI', replaces: true, vendorKey: { namespace: 'llm', vendor: 'openai' } },
      { name: 'Zilliz', replaces: false, vendorKey: { namespace: 'vectordb', vendor: 'zilliz' } },
    ]);

    h.client.dismissAttachOffer();
    expect(h.calls).toEqual([]);
    expect(h.vault.names('llm').sort()).toEqual(['cus_1/openai', 'local/openai', `local/openai${STAGED_KEY_SUFFIX}`]);

    h.who.identity = LOCAL;
    await h.client.identityChanged();
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    h.refuseWith('PARTITION_BUSY');
    await expect(h.client.attachLocalData()).rejects.toMatchObject({ code: 'PARTITION_BUSY' });
    expect(h.calls).toEqual(['engine attach local cus_1', 'ended cus_1']);
    expect([h.vault.names('vectordb'), await h.vault.get('llm', 'cus_1/openai')]).toEqual([['local/zilliz'], 'sk-account-openai']);
    h.calls.length = 0;

    h.refuseWith('');
    await h.client.attachLocalData();
    expect(h.calls).toEqual([
      'engine attach local cus_1', 'store attach', 'copy llm/openai', 'set here cus_1 openai', 'delete local llm/openai',
      `copy llm/openai${STAGED_KEY_SUFFIX}`, `delete local llm/openai${STAGED_KEY_SUFFIX}`, 'copy vectordb/zilliz', 'set here cus_1 zilliz', 'delete local vectordb/zilliz', 'ended cus_1',
    ]);
    expect(h.vault.names('llm').sort()).toEqual(['cus_1/openai', `cus_1/openai${STAGED_KEY_SUFFIX}`]);
    // The offer flagged OpenAI as replaced, which the dialog had confirmed before Sync: this Mac's key wins.
    expect(await h.vault.get('llm', 'cus_1/openai')).toBe('sk-local-openai');
    expect(h.vault.names('vectordb')).toEqual(['cus_1/zilliz']);
    expect(h.log).toHaveBeenCalledWith('local data attached', { account: 'cus_1', rows: 7, keys: 3 });
  });

  it('a slow sidecar that is still at it holds up nobody who signs out: the sidecar hears of it at once (UA-663)', async () => {
    const h = fakes({ mode: 'signedIn', user: USER });
    await h.client.identityChanged();
    await h.client.offerAttach();
    let done!: () => void;
    h.partitions.attach.mockImplementationOnce(() => new Promise((resolve) => { done = () => resolve({ rows: 5 }); }));
    const sync = h.client.attachLocalData().catch((error: Error) => error.message);
    await new Promise((resolve) => setImmediate(resolve));
    h.who.identity = LOCAL;
    await h.client.identityChanged();
    expect(h.engine.seen.map((r) => JSON.parse(String(r.body)).mode)).toEqual(['signedIn', 'local']);
    done();
    // The rows are the account's all the same, and there was no key to go with them.
    expect(await sync).toEqual({ rows: 7 });
    expect([h.calls, h.client.status().offer]).toEqual([['store attach', 'ended cus_1'], null]);
  });

  it('an account that is gone from the server is offered nothing and gets nothing (UA-663)', async () => {
    const h = fakes(LOCAL, { detached: () => true });
    await h.client.identityChanged();
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    expect(h.client.status().offer).toBeNull();
    await h.client.offerAttach();
    await expect(h.client.attachLocalData()).rejects.toThrow('Nothing is offered to this account.');
    expect(h.calls).toEqual([]);
  });

  it("the accounts with data on this Mac carry the sidecar's counts; Remove goes to the sidecar first, signs the account in use out, then clears the store", async () => {
    const h = fakes({ mode: 'signedIn', user: USER });
    await h.client.identityChanged();
    h.store.upsertAccount({ id: 'cus_2', kind: 'customer', displayName: 'Bo' });
    h.store.upsertAccount({ id: 'local', kind: 'local', displayName: 'This Mac' });
    const listed = await h.client.partitions();
    expect(listed.map((p) => [p.id, p.current, p.counts?.conversations, p.counts?.projects, p.counts?.jobs, p.counts?.connectors])).toEqual([['cus_1', true, 2, 4, 3, 1], ['cus_2', false, 2, 4, 3, 1]]);

    expect(await h.client.removeAccountData('cus_2')).toEqual({ later: false });
    expect(h.calls).toEqual(['engine remove cus_2', 'store remove cus_2']);
    expect(h.signOut).not.toHaveBeenCalled();
    await h.client.removeAccountData('cus_1');
    expect(h.signOut).toHaveBeenCalledTimes(1);
    // Before the wait for the file: until then the sidecar has to refuse the account the app says it is (UA-840).
    await h.client.erased();
    expect(h.calls.slice(2)).toEqual(['engine remove cus_1', 'leaving cus_1', 'signed out', 'store remove cus_1', 'erased']);
    await expect(h.client.removeAccountData('nobody')).rejects.toThrow('Not an account on this Mac.');
    h.refuseWith('PARTITION_BUSY');
    h.store.upsertAccount({ id: 'cus_3', kind: 'customer' });
    await expect(h.client.removeAccountData('cus_3')).rejects.toMatchObject({ code: 'PARTITION_BUSY' });
    expect(h.store.removePartition).not.toHaveBeenCalledWith('cus_3');
  });

  it("with a sidecar that can't run, the account in use goes all the same: noted for its next start, off the store before the sign-out (UA-833)", async () => {
    const h = fakes({ mode: 'signedIn', user: USER });
    await h.client.identityChanged();
    h.calls.length = 0;
    h.refuseWith('ENGINE_FAILED');
    expect(await h.client.removeAccountData('cus_1')).toEqual({ later: true });
    expect(h.calls.slice(0, 4)).toEqual(['engine notes cus_1', 'store remove cus_1', 'leaving cus_1', 'signed out']);
    expect(h.partitions.remove).not.toHaveBeenCalled();
    expect(h.store.account('cus_1')).toBeNull();
  });

  it('an account noted for removal is held back until the app is signed out of it, and can be removed again where that fails (UA-833)', async () => {
    const h = fakes({ mode: 'signedIn', user: USER });
    await h.client.identityChanged();
    h.refuseWith('ENGINE_FAILED');
    const told = () => (JSON.parse(String(h.engine.seen.filter((r) => r.path === SYNC_ACCOUNT_PATH).at(-1)!.body)) as { leaving?: true }).leaving;
    expect(told()).toBeUndefined();
    h.signOut.mockRejectedValueOnce(new Error('no keychain'));
    await expect(h.client.removeAccountData('cus_1')).rejects.toThrow('no keychain');
    expect((await h.client.partitions()).map((p) => [p.id, p.displayName])).toEqual([['cus_1', 'Ana']]);

    let during: unknown;
    h.signOut.mockImplementationOnce(async () => {
      // The sidecar starts, and a new token comes, while the sign-out waits.
      await h.client.engineReady();
      during = told();
      throw new Error('no keychain');
    });
    await expect(h.client.removeAccountData('cus_1')).rejects.toThrow('no keychain');
    expect(during).toBe(true);
    await h.client.identityChanged();
    expect(told()).toBe(true);

    h.signOut.mockImplementationOnce(async () => {
      h.who.identity = LOCAL;
      await h.client.identityChanged();
      expect(told()).toBeUndefined();
      h.who.leaving = null;
    });
    expect(await h.client.removeAccountData('cus_1')).toEqual({ later: true });
    expect([told(), h.store.account('cus_1')]).toEqual([undefined, null]);
    h.who.identity = { mode: 'signedIn', user: USER };
    h.store.upsertAccount({ id: 'cus_2', kind: 'customer' });
    h.store.upsertAccount({ id: 'local', kind: 'local' });
    await h.client.identityChanged();
    expect(told()).toBeUndefined();
    // The sidecar tells by them whether it holds rows of an account the app has no line for.
    expect(JSON.parse(String(h.engine.seen.at(-1)!.body)).accounts).toEqual(['cus_2', 'cus_1']);
  });

  it('how much exists only on this Mac is what the sidecar counted, of any account; with no answer neither that nor what the account has here is known (UA-829)', async () => {
    const h = fakes({ mode: 'signedIn', user: USER });
    h.store.upsertAccount({ id: 'cus_1', kind: 'customer', displayName: 'Ana' });
    h.store.upsertAccount({ id: 'cus_2', kind: 'customer', displayName: 'Bo' });
    h.partitions.counts.mockImplementation(async (partition) => ({ ...COUNTS, onlyHere: partition === 'cus_1' ? 25 : 0 }));
    expect((await h.client.partitions()).map((p) => p.unsynced)).toEqual([25, 0]);
    // The status says that nothing waits: a row the cloud refused doesn't wait either.
    expect(h.client.status().pendingCount).toBe(0);
    h.partitions.counts.mockImplementation(async () => COUNTS);
    expect((await h.client.partitions()).map((p) => [p.unsynced, p.counts?.conversations])).toEqual([[null, 2], [null, 2]]);
    h.partitions.counts.mockRejectedValue(new SyncError('ENGINE_STARTING'));
    expect((await h.client.partitions(3_000)).map((p) => [p.unsynced, p.counts])).toEqual([[null, null], [null, null]]);
    expect(h.partitions.counts).toHaveBeenLastCalledWith('cus_2', 3_000);
  });

  it("what a run left for the vault reaches the keys listener; a Mac-run server's secret kept here tells the sidecar to run", () => {
    const h = fakes({ mode: 'signedIn', user: USER });
    const heard: unknown[] = [];
    h.client.onKeys((posted) => heard.push(posted));
    h.client.keysPosted({ account: 'cus_1', removedKeys: ['LINEAR', 7], removedServers: [{ id: 'lms_1', secretNames: ['TOKEN'] }, { nope: true }] });
    h.client.keysPosted({ nonsense: true });
    expect(heard).toEqual([{ account: 'cus_1', removedKeys: ['LINEAR'], removedServers: [{ id: 'lms_1', secretNames: ['TOKEN'] }] }]);
    expect(h.log).toHaveBeenCalledWith('engine sync keys unreadable');
    h.client.localChanged();
    expect(h.engine.seen.map((r) => [r.method, r.path])).toEqual([['POST', SYNC_CHANGED_PATH]]);
  });
});

describe('the host routes the sync client calls (UA-630)', () => {
  let dir: string;
  let socket: string;
  let host: EngineHost;
  const token = newToken();
  const statuses: Record<string, unknown>[] = [];
  const keys: Record<string, unknown>[] = [];
  const stub = <T>() => new Proxy({}, { get: () => () => { throw new Error('not in this test'); } }) as T;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-sync-'));
    socket = path.join(dir, 'host.sock');
    host = new EngineHost({
      gateway: new VendorGateway({ key: async () => null, log: () => undefined }),
      coding: stub<CodingPort>(),
      mcp: stub<McpPort>(),
      syncStatus: (status) => void statuses.push(status),
      syncKeys: (body) => void keys.push(body),
      macKeys: async (_partition, servers) => servers.filter((s) => s.secretNames.every((name) => name === 'TOKEN')).map((s) => s.id),
      runActive: () => undefined,
      knownPartition: (p) => p === 'local' || p === 'cus_1',
      log: () => undefined,
    });
    await host.start(socket, token);
  });

  afterEach(async () => {
    await host.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    statuses.length = 0;
    keys.length = 0;
  });

  const call = async (method: string, urlPath: string, partition: string | null, body?: unknown) => {
    const reply = await engineRequest(socket, token, { method, path: urlPath, partition, ...(body !== undefined && { body: JSON.stringify(body) }), headers: { 'content-type': 'application/json' } });
    return { status: reply.status, body: JSON.parse(reply.body.toString() || 'null') };
  };

  it('POST /host/sync-status hands the status on, and refuses what is not an object', async () => {
    expect(await call('POST', '/host/sync-status', 'cus_1', STATUS)).toEqual({ status: 200, body: {} });
    expect(statuses).toEqual([STATUS]);
    expect((await call('POST', '/host/sync-status', null, [1])).status).toBe(400);
  });

  it("POST /host/sync-keys hands a run's leftovers on under the partition; POST /host/mac-keys says which servers' secrets this Mac holds", async () => {
    expect(await call('POST', '/host/sync-keys', 'cus_1', { removedKeys: ['LINEAR'], removedServers: [] })).toEqual({ status: 200, body: {} });
    expect(keys).toEqual([{ removedKeys: ['LINEAR'], removedServers: [], account: 'cus_1' }]);
    expect((await call('POST', '/host/sync-keys', null, {})).status).toBe(400);
    const servers = [{ id: 'lms_a', secretNames: ['TOKEN'] }, { id: 'lms_b', secretNames: ['TOKEN', 'OTHER'] }, { id: 'lms_c', secretNames: [] }];
    expect(await call('POST', '/host/mac-keys', 'cus_1', { servers })).toEqual({ status: 200, body: { held: ['lms_a', 'lms_c'] } });
    expect((await call('POST', '/host/mac-keys', 'cus_1', { servers: 'no' })).status).toBe(400);
    expect((await call('POST', '/host/mac-keys', 'cus_other', { servers })).status).toBe(403);
  });

});
