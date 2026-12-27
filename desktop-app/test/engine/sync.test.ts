import fs from 'fs';
import os from 'os';
import path from 'path';
import { newToken } from '../../src/engine/auth';
import { VendorGateway } from '../../src/engine/gateway';
import { EngineHost, type CodingPort, type McpPort } from '../../src/engine/hostServer';
import { accountBody, EngineSync, type EngineSyncDeps, SYNC_ACCOUNT_PATH, SYNC_CHANGED_PATH, SYNC_NOW_PATH, SYNC_STATUS_PATH } from '../../src/engine/sync';
import { attachableVendorKeys, MemoryVault, STAGED_KEY_SUFFIX } from '../../src/runner/secrets';
import { attachNotes } from '../helpers/attachNotes';
import type { AttachableConnectors, AttachNote } from '../../src/sync/attach';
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
  return { seen, request, down: () => { up = false; } };
}

function sync(engine: ReturnType<typeof fakeEngine>, identity: HostIdentity, log = jest.fn()) {
  return new EngineSync({ attachNotes: attachNotes(), request: engine.request, identity: () => identity, appVersion: '0.4.2', runnerId: 'r-1', deviceName: 'Ana\u2019s Mac', apiOrigin: 'https://api.example', log });
}

describe('the sync client in the sidecar, as the app drives it (UA-630)', () => {
  it('sends who the app is on every identity change, with the app version, the runner and our API origin', async () => {
    const engine = fakeEngine();
    let identity: HostIdentity = { mode: 'signedIn', user: USER };
    const client = new EngineSync({ attachNotes: attachNotes(), request: engine.request, identity: () => identity, appVersion: '0.4.2', runnerId: 'r-1', deviceName: 'Ana\u2019s Mac', apiOrigin: 'https://api.example', log: jest.fn() });
    await client.identityChanged();
    expect(engine.seen.map((r) => [r.method, r.path])).toEqual([['POST', SYNC_ACCOUNT_PATH]]);
    expect(JSON.parse(String(engine.seen[0].body))).toEqual({
      mode: 'signedIn', partition: 'cus_1', user: { id: 'cus_1', name: 'Ana', email: 'ana@example.com' }, appVersion: '0.4.2', runnerId: 'r-1', deviceName: 'Ana\u2019s Mac', apiOrigin: 'https://api.example',
    });
    expect(client.status()).toEqual(STATUS);
    identity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
    await client.identityChanged();
    expect(JSON.parse(String(engine.seen[1].body))).toMatchObject({ mode: 'local', partition: 'local', user: null });
    expect(accountBody({ mode: 'none' }, { appVersion: '1', runnerId: 'r', deviceName: 'd', apiOrigin: 'o' })).toMatchObject({ mode: 'none', partition: null, user: null });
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
  const COUNTS = { conversations: 2, agents: 1, jobs: 3, instructions: 0, parts: 0, connectors: 1 };

  function fakes(identity: HostIdentity, connectorKeys: Partial<EngineSyncDeps> = {}) {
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
      counts: jest.fn(async () => counts),
    };
    const engine = fakeEngine();
    const signOut = jest.fn(async () => undefined);
    const log = jest.fn();
    const who = { identity };
    const vault = new MemoryVault();
    const vendorKeys = attachableVendorKeys(vault);
    const client = new EngineSync({
      attachNotes: attachNotes(), request: engine.request, identity: () => who.identity, appVersion: '0.4.2', runnerId: 'r-1', deviceName: 'Mac', apiOrigin: 'https://api.example', log,
      partitions, store, signOut, attachKeys: async () => [{ name: 'GitHub', replaces: false }],
      vendorKeys: { ...vendorKeys, move: async (from, to, keys) => { calls.push(`vault move ${from} ${to}`); return vendorKeys.move(from, to, keys); } },
      ...connectorKeys,
    });
    return { client, calls, store, partitions, engine, signOut, log, who, vault, setCounts: (c: typeof COUNTS) => { counts = c; }, refuseWith: (code: string) => { refuse = code; } };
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
    expect(offers).toEqual([{ account: USER, ...COUNTS, keys: [{ name: 'GitHub', replaces: false }] }]);
    expect(h.client.status().offer).toEqual(offers[0]);
    expect(h.store.upsertAccount).toHaveBeenCalledWith({ id: 'cus_1', kind: 'customer', displayName: 'Ana' });
    expect(h.log).toHaveBeenCalledWith('attach offered', { ...COUNTS, from: 'engine' });
    // The sidecar's own posts keep the offer; the page reads the sidecar's local counts, not the store's.
    h.client.statusPosted({ ...STATUS, local: { ...COUNTS } });
    expect(h.client.status()).toMatchObject({ offer: offers[0], local: COUNTS });
    h.client.dismissAttachOffer();
    expect(h.client.status().offer).toBeNull();
    expect(statuses.at(-1)!.offer).toBeNull();

    // Nothing of This Mac's: no offer; a sidecar restart (engineReady) raises none either.
    h.who.identity = LOCAL;
    await h.client.identityChanged();
    h.setCounts({ conversations: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 });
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
    expect(h.calls).toEqual(['engine attach local cus_1', 'store attach', 'vault move local cus_1']);
    expect(h.store.upsertAccount).toHaveBeenCalledWith({ id: 'local', kind: 'local', displayName: 'This Mac' });
    expect(h.client.status().offer).toBeNull();
    expect(h.engine.seen.map((r) => r.path)).toEqual([SYNC_ACCOUNT_PATH, SYNC_ACCOUNT_PATH]);

    h.refuseWith('PARTITION_BUSY');
    await expect(h.client.attachLocalData()).rejects.toMatchObject({ code: 'PARTITION_BUSY' });
    expect(h.calls).toEqual(['engine attach local cus_1', 'store attach', 'vault move local cus_1', 'engine attach local cus_1']);
  });

  it("This Mac's vendor keys are named in the offer after the connectors' and move to the account right after the sidecar's rows; a refusal or Not now moves none (UA-666)", async () => {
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
    expect(h.calls).toEqual(['engine attach local cus_1']);
    expect(h.vault.names('vectordb')).toEqual(['local/zilliz']);

    h.refuseWith('');
    await h.client.attachLocalData();
    expect(h.calls).toEqual(['engine attach local cus_1', 'engine attach local cus_1', 'store attach', 'vault move local cus_1']);
    expect(h.vault.names('llm').sort()).toEqual(['cus_1/openai', `cus_1/openai${STAGED_KEY_SUFFIX}`]);
    // The offer flagged OpenAI as replaced, which the dialog had confirmed before Sync: this Mac's key wins.
    expect(await h.vault.get('llm', 'cus_1/openai')).toBe('sk-local-openai');
    expect(h.vault.names('vectordb')).toEqual(['cus_1/zilliz']);
    expect(h.log).toHaveBeenCalledWith('local data attached', { account: 'cus_1', rows: 7, keys: 3 });
  });

  it("This Mac's connector keys are looked up for the account that signed in and move with the attach, replacing only what the offer flagged (UA-663)", async () => {
    const attachKeys = jest.fn(async () => [{ name: 'Wiki', replaces: true, connectorKey: 'WIKI' }, { name: 'GitHub', replaces: false, connectorKey: 'GITHUB' }]);
    const attachConnectors = attachable();
    const h = fakes(LOCAL, { attachKeys, attachConnectors });
    await h.client.identityChanged();
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    expect(attachKeys.mock.calls).toEqual([['cus_1']]);
    h.refuseWith('PARTITION_BUSY');
    await expect(h.client.attachLocalData()).rejects.toMatchObject({ code: 'PARTITION_BUSY' });
    expect(attachConnectors.move).not.toHaveBeenCalled();
    h.refuseWith('');
    await h.client.attachLocalData();
    expect(attachConnectors.move.mock.calls).toEqual([['local', 'cus_1', { keys: { WIKI: { from: 'w', to: 'theirs', replace: true }, GITHUB: { from: 'g', to: null, replace: false } }, addresses: { nas: '2026-12-27' } }]]);
    expect(h.log).toHaveBeenCalledWith('local data attached', expect.objectContaining({ connectorKeys: 1 }));
  });

  /** The connectors' keys as an attach finds them, and what it is told to move. */
  const attachable = () => ({
    present: jest.fn(() => ({ keys: { WIKI: { from: 'w', to: 'theirs' }, GITHUB: { from: 'g', to: null } }, addresses: { nas: '2026-12-27' } })),
    move: jest.fn(async (_from: string, _to: string, _noted: Parameters<AttachableConnectors['move']>[2]) => ({ moved: 1, kept: 0 })),
  });
  const NOTE: AttachNote = {
    version: 1, from: 'local', to: 'cus_1', rowsMoved: true, vendorKeys: {},
    connectorKeys: { WIKI: { from: 'w', to: 'theirs', replace: true }, GITHUB: { from: 'g', to: null, replace: false } }, addresses: { nas: '2026-12-27' },
  };

  it('an attach that stopped after the rows is finished once its account is in use, without the sidecar; one it may not have moved waits for it, and comes before the account is told (UA-663)', async () => {
    const notes = attachNotes();
    const attachConnectors = attachable();
    attachConnectors.move.mockRejectedValueOnce(new Error('the Keychain is locked'));
    const h = fakes(LOCAL, { attachConnectors, attachNotes: notes, attachKeys: async () => [{ name: 'Wiki', replaces: true, connectorKey: 'WIKI' }] });
    await h.client.identityChanged();
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    await expect(h.client.attachLocalData()).rejects.toThrow('the Keychain is locked');
    // It is answered: what is left isn't asked again.
    expect([notes.read(), h.client.status().offer]).toEqual([NOTE, null]);

    // The next launch: nobody yet, then the account the app remembers. Its keys are there before the sidecar hears of it.
    const next = fakes({ mode: 'none' }, { attachConnectors, attachNotes: notes });
    await next.client.identityChanged();
    expect(notes.read()).toEqual(NOTE);
    let told: string[] | null = null;
    next.client.onStatus(() => { told ??= [...next.calls]; });
    next.who.identity = { mode: 'cached', user: USER };
    await next.client.identityChanged();
    expect([next.calls, told, notes.read()]).toEqual([['vault move local cus_1'], ['vault move local cus_1'], null]);
    expect(attachConnectors.move.mock.calls.at(-1)).toEqual(['local', 'cus_1', { keys: NOTE.connectorKeys, addresses: NOTE.addresses }]);

    notes.write({ ...NOTE, rowsMoved: false });
    const last = fakes({ mode: 'signedIn', user: USER }, { attachConnectors, attachNotes: notes });
    await last.client.identityChanged();
    expect(last.calls).toEqual([]);
    let toldAfter: string[] | null = null;
    last.client.onStatus(() => { toldAfter ??= [...last.calls]; });
    await last.client.engineReady();
    expect([toldAfter, notes.read()]).toEqual([['engine attach local cus_1', 'store attach', 'vault move local cus_1'], null]);
  });

  it('a slow sidecar that is still at it holds up nobody who signs out: the sidecar hears of it at once (UA-663)', async () => {
    const notes = attachNotes();
    const h = fakes({ mode: 'signedIn', user: USER }, { attachNotes: notes });
    await h.client.identityChanged();
    let done!: () => void;
    h.partitions.attach.mockImplementationOnce(() => new Promise((resolve) => { done = () => resolve({ rows: 5 }); }));
    const sync = h.client.attachLocalData().catch((error: Error) => error.message);
    await new Promise((resolve) => setImmediate(resolve));
    h.who.identity = LOCAL;
    await h.client.identityChanged();
    expect(h.engine.seen.map((r) => JSON.parse(String(r.body)).mode)).toEqual(['signedIn', 'local']);
    done();
    expect(await sync).toBe('Not signed in.');
    expect([h.calls, notes.read()]).toEqual([['store attach'], expect.objectContaining({ to: 'cus_1', rowsMoved: true })]);
  });

  it('an account that is gone from the server is offered nothing and gets nothing (UA-663)', async () => {
    const notes = attachNotes();
    const h = fakes(LOCAL, { attachNotes: notes, detached: () => true });
    await h.client.identityChanged();
    h.who.identity = { mode: 'signedIn', user: USER };
    await h.client.identityChanged();
    expect(h.client.status().offer).toBeNull();
    await expect(h.client.attachLocalData()).rejects.toThrow('Not signed in.');
    expect([h.calls, notes.read()]).toEqual([[], null]);
  });

  it("the account's data removed, an attach to it that stopped is forgotten with it", async () => {
    const notes = attachNotes();
    const h = fakes({ mode: 'signedIn', user: USER }, { attachNotes: notes });
    await h.client.identityChanged();
    notes.write(NOTE);
    await h.client.removeAccountData('cus_1');
    expect(notes.read()).toBeNull();
  });

  it("the accounts with data on this Mac carry the sidecar's counts; Remove goes to the sidecar first, signs the account in use out, then clears the store", async () => {
    const h = fakes({ mode: 'signedIn', user: USER });
    await h.client.identityChanged();
    h.store.upsertAccount({ id: 'cus_2', kind: 'customer', displayName: 'Bo' });
    h.store.upsertAccount({ id: 'local', kind: 'local', displayName: 'This Mac' });
    const listed = await h.client.partitions();
    expect(listed.map((p) => [p.id, p.current, p.counts.conversations, p.counts.jobs, p.counts.connectors])).toEqual([['cus_1', true, 2, 3, 1], ['cus_2', false, 2, 3, 1]]);

    await h.client.removeAccountData('cus_2');
    expect(h.calls).toEqual(['engine remove cus_2', 'store remove cus_2']);
    expect(h.signOut).not.toHaveBeenCalled();
    await h.client.removeAccountData('cus_1');
    expect(h.signOut).toHaveBeenCalledTimes(1);
    expect(h.calls.at(-1)).toBe('store remove cus_1');
    await expect(h.client.removeAccountData('nobody')).rejects.toThrow('Not an account on this Mac.');
    h.refuseWith('PARTITION_BUSY');
    h.store.upsertAccount({ id: 'cus_3', kind: 'customer' });
    await expect(h.client.removeAccountData('cus_3')).rejects.toMatchObject({ code: 'PARTITION_BUSY' });
    expect(h.store.removePartition).not.toHaveBeenCalledWith('cus_3');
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
  const rejected: string[] = [];
  const stub = <T>() => new Proxy({}, { get: () => () => { throw new Error('not in this test'); } }) as T;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-sync-'));
    socket = path.join(dir, 'host.sock');
    host = new EngineHost({
      gateway: new VendorGateway({ key: async () => null, connector: async () => null, log: () => undefined }),
      coding: stub<CodingPort>(),
      mcp: stub<McpPort>(),
      tokenRejected: (partition) => void rejected.push(partition),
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
    rejected.length = 0;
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

  it('POST /host/account/token-rejected needs the partition and tells the identity', async () => {
    expect(await call('POST', '/host/account/token-rejected', 'cus_1', {})).toEqual({ status: 200, body: { rejected: true } });
    expect(rejected).toEqual(['cus_1']);
    expect((await call('POST', '/host/account/token-rejected', null, {})).status).toBe(400);
    expect((await call('POST', '/host/account/token-rejected', 'cus_other', {})).status).toBe(403);
  });
});
