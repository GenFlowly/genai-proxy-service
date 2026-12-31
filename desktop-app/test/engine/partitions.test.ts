import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { newToken } from '../../src/engine/auth';
import { BUILD_IMPORT_DIR, BUILD_IMPORT_FILE } from '../../src/engine/buildImport';
import { enginePartitions, PARTITION_READY_MS, vendorKeysInCloud } from '../../src/engine/partitions';
import { REMOVALS_FILE } from '../../src/engine/removals';
import { authedServer, closeServer, engineRequest, listenOn, requestPartition } from '../../src/engine/unixHttp';
import { SyncError, UnsureError } from '../../src/sync/syncError';

/** What the fake sidecar saw: the method, the path, the body, and the partition header (none is expected). */
interface Seen {
  method: string;
  path: string;
  body: unknown;
  partition: string | null;
}

describe("the sidecar's partition routes as the sync engine calls them (UA-630)", () => {
  let dir: string;
  let socket: string;
  let server: http.Server;
  const token = newToken();
  const seen: Seen[] = [];
  const log = jest.fn();
  let answer: (seen: Seen) => { status: number; body: unknown } = () => ({ status: 200, body: {} });
  let ready = true;
  let gate: { code: 'ENGINE_STARTING' | 'ENGINE_FAILED'; retryAfterMs: number | null } | null = null;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-parts-'));
    socket = path.join(dir, 'api.sock');
    seen.length = 0;
    log.mockClear();
    ready = true;
    gate = null;
    answer = () => ({ status: 200, body: {} });
    server = authedServer({
      token,
      onRequest: (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const call = { method: req.method ?? '', path: req.url ?? '', body: text ? JSON.parse(text) : null, partition: requestPartition(req) };
          seen.push(call);
          const reply = answer(call);
          res.writeHead(reply.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(reply.body));
        });
      },
    });
    await listenOn(server, socket);
  });

  afterEach(async () => {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const partitions = () => enginePartitions({
    link: { ready: async () => ready, gate: () => gate },
    request: (request) => engineRequest(socket, token, request),
    log,
    dataDir: path.join(dir, 'engine-data'),
  });
  const note = () => path.join(dir, 'engine-data', REMOVALS_FILE);
  const copy = () => path.join(dir, 'engine-data', BUILD_IMPORT_DIR, BUILD_IMPORT_FILE);
  const unread = () => { fs.mkdirSync(path.dirname(copy()), { recursive: true }); fs.writeFileSync(copy(), 'rows'); };

  it('leaves a removal to the next start of a sidecar that cannot run, each account once, and at no other time (UA-833)', async () => {
    const engine = partitions();
    for (const other of [null, { code: 'ENGINE_STARTING' as const, retryAfterMs: 1_000 }]) {
      gate = other;
      unread();
      expect([engine.removeLater('cus_1'), fs.existsSync(note()), fs.existsSync(copy())]).toEqual([false, false, true]);
    }
    gate = { code: 'ENGINE_FAILED', retryAfterMs: null };
    const now = jest.spyOn(Date, 'now');
    try {
      for (const [at, account] of [[1_000, 'cus_1'], [2_000, 'cus_2'], [3_000, 'cus_1']] as const) {
        now.mockReturnValue(at);
        expect(engine.removeLater(account)).toBe(true);
      }
    } finally {
      now.mockRestore();
    }
    // What the account has here by its last removal goes.
    expect(JSON.parse(fs.readFileSync(note(), 'utf8'))).toEqual([{ account: 'cus_2', at: 2_000 }, { account: 'cus_1', at: 3_000 }]);
    expect(fs.statSync(note()).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(note()))).toEqual([REMOVALS_FILE]);
    expect(seen).toEqual([]);
  });

  it("refuses a removal while the note can't be read, and leaves the note and the copy as they are (UA-833)", () => {
    gate = { code: 'ENGINE_FAILED', retryAfterMs: null };
    unread();
    for (const damaged of ['', '[{"account": "cus_1"', '{"cus_1": 1}']) {
      fs.writeFileSync(note(), damaged);
      expect(() => partitions().removeLater('cus_2')).toThrow(new SyncError('REMOVALS_UNREADABLE'));
      expect([fs.readFileSync(note(), 'utf8'), fs.existsSync(copy())]).toEqual([damaged, true]);
    }
    fs.rmSync(note());
    fs.mkdirSync(note());
    expect(() => partitions().removeLater('cus_2')).toThrow(new SyncError('REMOVALS_UNREADABLE'));
  });

  it("a removed account does not come back with the Build store's copy: one the sidecar has not read yet goes, and a refused removal keeps it (UA-833)", async () => {
    const engine = partitions();
    unread();
    answer = () => ({ status: 409, body: { code: 'PARTITION_BUSY' } });
    await expect(engine.remove('cus_1')).rejects.toBeInstanceOf(SyncError);
    expect(fs.existsSync(copy())).toBe(true);
    answer = () => ({ status: 200, body: {} });
    await engine.remove('cus_1');
    expect(fs.existsSync(path.dirname(copy()))).toBe(false);
    // One that was read stays read: without its folder the next launch would make another.
    fs.mkdirSync(path.dirname(copy()));
    await engine.remove('cus_2');
    expect(fs.existsSync(path.dirname(copy()))).toBe(true);
  });

  it('attaches with {from, to}, removes by id, and reads the counts, each as the sidecar expects', async () => {
    answer = (call) => (call.path.endsWith('/counts') ? { status: 200, body: { conversations: 3, projects: 6, agents: 1, instructions: 2, parts: 4, connectors: 1, onlyHere: 25, extra: 'ignored' } } : { status: 200, body: { items: 12 } });
    const engine = partitions();
    expect(await engine.attach('local', 'cus_1')).toEqual({ rows: 12 });
    await engine.remove('cus_1');
    expect(await engine.counts('local')).toEqual({ conversations: 3, projects: 6, agents: 1, jobs: 0, instructions: 2, parts: 4, connectors: 1, onlyHere: 25 });
    await engine.keysQuiet('cus_1');
    await engine.keySet('cus_1', { namespace: 'llm', vendor: 'openai' });
    answer = () => ({ status: 200, body: { address: 'https://z.example' } });
    expect(await engine.keyAddress('cus_1', 'zilliz')).toBe('https://z.example');
    answer = () => ({ status: 200, body: { address: null } });
    expect(await engine.keyAddress('cus_1', 'other')).toBeNull();
    expect(seen).toEqual([
      { method: 'POST', path: '/engine/partitions/attach', body: { from: 'local', to: 'cus_1' }, partition: null },
      { method: 'DELETE', path: '/engine/partitions/cus_1', body: null, partition: null },
      { method: 'GET', path: '/engine/partitions/local/counts', body: null, partition: null },
      { method: 'POST', path: '/engine/partitions/cus_1/keys-quiet', body: null, partition: null },
      { method: 'POST', path: '/engine/partitions/cus_1/key-set', body: { namespace: 'llm', vendor: 'openai' }, partition: null },
      { method: 'GET', path: '/engine/partitions/cus_1/key-address/zilliz', body: null, partition: null },
      { method: 'GET', path: '/engine/partitions/cus_1/key-address/other', body: null, partition: null },
    ]);
    expect(log.mock.calls.map(([event]) => event)).toEqual(['engine partition attached', 'engine partition removed']);
  });

  it('waits until what was removed left the file; a sidecar that gives up, fails or is too old for it holds nothing up', async () => {
    for (const [reply, logged] of [
      [{ status: 200, body: { erased: true } }, []], [{ status: 200, body: { erased: false } }, ['engine partition not erased yet']],
      [{ status: 404, body: { detail: 'Not Found' } }, ['engine partition call refused', 'engine partition not erased yet']],
    ] as const) {
      log.mockClear();
      answer = () => reply;
      await partitions().erased();
      expect(log.mock.calls.map(([event]) => event)).toEqual(logged);
    }
    expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual(Array(3).fill('GET /engine/partitions/erased'));
  });

  it('a 409 PARTITION_BUSY is a coded failure that may be tried again; a missing count is zero, but what is only on this Mac is then unknown', async () => {
    answer = (call) => (call.method === 'GET' ? { status: 200, body: { conversations: 2, agents: -1 } } : { status: 409, body: { code: 'PARTITION_BUSY' } });
    const engine = partitions();
    const attach = engine.attach('local', 'cus_1').catch((e: SyncError) => e);
    expect(await attach).toMatchObject({ code: 'PARTITION_BUSY', retry: true });
    expect(await engine.remove('cus_1').catch((e: SyncError) => e)).toBeInstanceOf(SyncError);
    expect(await engine.counts('cus_1')).toEqual({ conversations: 2, projects: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0, onlyHere: null });
    for (const onlyHere of [null, -1, 0.5, '0', false]) {
      answer = () => ({ status: 200, body: { conversations: 2, onlyHere } });
      expect([onlyHere, (await engine.counts('cus_1')).onlyHere]).toEqual([onlyHere, null]);
    }
    expect(log).toHaveBeenCalledWith('engine partition call refused', { what: 'attach', status: 409, code: 'PARTITION_BUSY' });
  });

  it("waits for a starting sidecar, then fails with the engine's gate when it doesn't come; nothing is sent", async () => {
    ready = false;
    gate = { code: 'ENGINE_STARTING', retryAfterMs: 1_000 };
    expect(await partitions().attach('local', 'cus_1').catch((e: SyncError) => e)).toMatchObject({ code: 'ENGINE_STARTING', retry: true });
    gate = { code: 'ENGINE_FAILED', retryAfterMs: null };
    expect(await partitions().counts('local').catch((e: SyncError) => e)).toMatchObject({ code: 'ENGINE_FAILED', retry: false });
    expect(seen).toEqual([]);
    expect(PARTITION_READY_MS).toBeGreaterThanOrEqual(10_000);
  });

  it('a count asked for within a few seconds fails by then, whether the sidecar is starting or has stopped answering', async () => {
    let waited = 0;
    const frozen = enginePartitions({
      link: { ready: async (ms) => { waited = ms; return true; }, gate: () => null },
      request: () => new Promise(() => undefined),
      log,
      dataDir: dir,
    });
    const started = Date.now();
    expect(await frozen.counts('cus_1', 200).catch((e: SyncError) => e)).toMatchObject({ code: 'ENGINE_STARTING' });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(waited).toBe(200);
  });

  it('a sidecar that cannot be reached, or answers without a code, is a coded failure too', async () => {
    await closeServer(server);
    expect(await partitions().remove('cus_1').catch((e: SyncError) => e)).toMatchObject({ code: 'ENGINE_STARTING' });
    expect(await partitions().attach('local', 'cus_1').catch((e: SyncError) => e)).toBeInstanceOf(UnsureError);
    await listenOn(server, socket);
    answer = () => ({ status: 500, body: { detail: 'boom' } });
    expect(await partitions().attach('local', 'cus_1').catch((e: SyncError) => e)).toMatchObject({ code: 'ENGINE_FAILED' });
  });

  it('a refusal says that nothing was done; no answer or a failure of the sidecar leaves that open', async () => {
    const refused = async (status: number, body: unknown) => {
      answer = () => ({ status, body });
      return (await partitions().attach('local', 'cus_1').catch((e: SyncError) => e)) instanceof UnsureError;
    };
    expect(await refused(409, { code: 'PARTITION_BUSY' })).toBe(false);
    expect(await refused(400, { code: 'INVALID_BODY' })).toBe(false);
    expect(await refused(503, { code: 'ENGINE_STARTING' })).toBe(false);
    expect(await refused(500, { detail: 'boom' })).toBe(true);
  });

  it("names the partition's vendor keys in the cloud and whether that was asked; an older sidecar, a failing one or one that isn't up can't tell", async () => {
    const inCloud = vendorKeysInCloud({ link: { gate: () => gate, ready: async () => ready }, request: (request) => engineRequest(socket, token, request), log });
    const keys = [{ namespace: 'llm', vendor: 'openai' }];
    for (const [answered, told] of [[true, true], [false, false], [null, null], [undefined, false]]) {
      answer = () => ({ status: 200, body: { answered, keys: [...keys, { namespace: 'llm' }, null] } });
      expect(await inCloud('cus_1')).toEqual({ keys, answered: told });
    }
    expect(seen.at(-1)).toMatchObject({ method: 'GET', path: '/engine/partitions/cus_1/keys-in-cloud' });
    await inCloud('cus_1', true);
    expect(seen.at(-1)).toMatchObject({ method: 'GET', path: '/engine/partitions/cus_1/keys-in-cloud?ask=1' });
    for (const reply of [{ status: 404, body: { detail: 'Not Found' } }, { status: 503, body: { code: 'ENGINE_STARTING' } }, { status: 200, body: { keys: 'none' } }]) {
      answer = () => reply;
      expect(await inCloud('cus_1')).toBeNull();
    }
    const asked = seen.length;
    gate = { code: 'ENGINE_STARTING', retryAfterMs: 1_000 };
    expect([await inCloud('cus_1'), seen.length]).toEqual([null, asked]);
    gate = null;
    await closeServer(server);
    expect(await inCloud('cus_1')).toBeNull();
    await listenOn(server, socket);
  });
});
