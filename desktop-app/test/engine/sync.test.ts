import fs from 'fs';
import os from 'os';
import path from 'path';
import { newToken } from '../../src/engine/auth';
import { VendorGateway } from '../../src/engine/gateway';
import { EngineHost, type CodingPort, type McpPort } from '../../src/engine/hostServer';
import { accountBody, EngineSync, SYNC_ACCOUNT_PATH, SYNC_NOW_PATH, SYNC_STATUS_PATH } from '../../src/engine/sync';
import { engineRequest, type EngineReply, type EngineRequest } from '../../src/engine/unixHttp';
import type { HostIdentity } from '../../src/facade/types';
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
  return new EngineSync({ request: engine.request, identity: () => identity, appVersion: '0.4.2', runnerId: 'r-1', apiOrigin: 'https://api.example', log });
}

describe('the sync client in the sidecar, as the app drives it (UA-630)', () => {
  it('sends who the app is on every identity change, with the app version, the runner and our API origin', async () => {
    const engine = fakeEngine();
    let identity: HostIdentity = { mode: 'signedIn', user: USER };
    const client = new EngineSync({ request: engine.request, identity: () => identity, appVersion: '0.4.2', runnerId: 'r-1', apiOrigin: 'https://api.example', log: jest.fn() });
    await client.identityChanged();
    expect(engine.seen.map((r) => [r.method, r.path])).toEqual([['POST', SYNC_ACCOUNT_PATH]]);
    expect(JSON.parse(String(engine.seen[0].body))).toEqual({
      mode: 'signedIn', partition: 'cus_1', user: { id: 'cus_1', name: 'Ana', email: 'ana@example.com' }, appVersion: '0.4.2', runnerId: 'r-1', apiOrigin: 'https://api.example',
    });
    expect(client.status()).toEqual(STATUS);
    identity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
    await client.identityChanged();
    expect(JSON.parse(String(engine.seen[1].body))).toMatchObject({ mode: 'local', partition: 'local', user: null });
    expect(accountBody({ mode: 'none' }, { appVersion: '1', runnerId: 'r', apiOrigin: 'o' })).toMatchObject({ mode: 'none', partition: null, user: null });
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

describe('the host routes the sync client calls (UA-630)', () => {
  let dir: string;
  let socket: string;
  let host: EngineHost;
  const token = newToken();
  const statuses: Record<string, unknown>[] = [];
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

  it('POST /host/account/token-rejected needs the partition and tells the identity', async () => {
    expect(await call('POST', '/host/account/token-rejected', 'cus_1', {})).toEqual({ status: 200, body: { rejected: true } });
    expect(rejected).toEqual(['cus_1']);
    expect((await call('POST', '/host/account/token-rejected', null, {})).status).toBe(400);
    expect((await call('POST', '/host/account/token-rejected', 'cus_other', {})).status).toBe(403);
  });
});
