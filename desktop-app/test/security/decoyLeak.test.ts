import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { CloudGateway } from '../../src/engine/cloud';
import { LOG_MARK } from '../../src/engine/contract';
import { engineOutput } from '../../src/engine/engineLog';
import { VendorGateway, vendorBases } from '../../src/engine/gateway';
import { EngineHost } from '../../src/engine/hostServer';
import { vaultKeysPort } from '../../src/engine/ports';
import { sandboxed } from '../../src/engine/sandbox';
import { EngineSupervisor } from '../../src/engine/supervisor';
import { RunnerLog } from '../../src/runner/log';
import { mcpSecrets, MemoryVault, vendorKeys } from '../../src/runner/secrets';
import { connectorKeys } from '../helpers/connectorKeys';
import { Decoys, plant, scan } from '../helpers/secretScan';
import { FakeSyncServer } from '../sync/fakeSyncServer';

/**
 * The decoy-leak test (UA-645, I-9 rule 44): fake keys of every kind are planted where the real
 * app keeps them, the real sidecar runs a turn that the vendor refuses while quoting the key and
 * the prompt back, then pushes the conversation and its photo to a fake of our sync route and of our
 * bucket (UA-829), and everything that
 * was written or sent is scanned for the decoys: the sidecar's SQLite file (runs, run_events,
 * the DBOS tables and the LangGraph checkpoints, WAL included), the sync push bodies, the Sentry
 * envelopes the sidecar posted to Electron, the sidecar's own output and Electron's engine log.
 * Only the prompt may turn up, and only in the database and the sync body, as content.
 *
 * Electron's side is the real one: the supervisor, the sidecar's sandbox, the host socket, the vendor
 * gateway over a vault, the way to our API, the keys port and the engine log. The vendor is a fake on this Mac's loopback that the
 * gateway reaches as an unpackaged app may. The sidecar is the genai-engine tree beside this
 * checkout (GENFLOWLY_ENGINE_SOURCE), on its Mac venv or GENFLOWLY_ENGINE_PYTHON.
 *
 * Opt-in (DECOY_LEAK=1): Desktop CI's engine job sets it, where the Mac venv's packages are
 * installed; the unit run has no Python tree to start.
 */
const ENABLED = process.env.DECOY_LEAK === '1';
const ENGINE_SOURCE = process.env.GENFLOWLY_ENGINE_SOURCE ? path.resolve(process.env.GENFLOWLY_ENGINE_SOURCE) : path.join(__dirname, '..', '..', '..', 'genai-engine');
const PYTHON = process.env.GENFLOWLY_ENGINE_PYTHON ? path.resolve(process.env.GENFLOWLY_ENGINE_PYTHON) : path.join(ENGINE_SOURCE, '.venv-mac', 'bin', 'python');
const READY_MS = 150_000;
const WAIT_MS = 45_000;

const P = '11111111-1111-4111-8111-111111111111';
const USER = { id: P, name: 'Ana', email: 'ana@example.com' };
const RUNNER = '99999999-9999-4999-8999-999999999999';
const IDENTITY = JSON.stringify({ mode: 'signedIn', partition: P, user: USER });

/** A photo the prompt carries: one red pixel. */
const PHOTO = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');

interface VendorCall {
  path: string;
  authorization: string | undefined;
  body: string;
}

/** The fake vendor on loopback: it takes the key that was planted and quotes any other back, with the prompt, as vendors do. */
function fakeVendor(accepted: string, calls: VendorCall[]): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const authorization = req.headers.authorization;
      calls.push({ path: req.url ?? '', authorization, body });
      const bearer = authorization?.replace(/^Bearer /, '') ?? '';
      if (req.url === '/v1/models' && bearer === accepted) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-test' }] }));
        return;
      }
      const asked = (() => {
        try {
          const messages = (JSON.parse(body) as { messages?: { role: string; content: unknown }[] }).messages ?? [];
          const last = [...messages].reverse().find((m) => m.role === 'user');
          return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
        } catch {
          return '';
        }
      })();
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${bearer}. You asked: ${asked}`, type: 'invalid_request_error', code: 'invalid_api_key' } }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/** The fake bucket on loopback: what was put, by path. */
function fakeBucket(files: Map<string, Buffer>): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'PUT') files.set(req.url ?? '', Buffer.concat(chunks));
      res.writeHead(200).end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function waitFor(check: () => boolean, what: string, timeoutMs = WAIT_MS): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const runnable = ENABLED && fs.existsSync(PYTHON) && fs.existsSync(path.join(ENGINE_SOURCE, 'hosts', 'mac', 'VERSION'));

(runnable ? describe : describe.skip)('the decoy-leak test against the real sidecar (UA-645, I-9 rule 44)', () => {
  jest.setTimeout(READY_MS + 4 * WAIT_MS);

  let root: string;
  let userData: string;
  let dataDir: string;
  let logsDir: string;
  let vendor: http.Server;
  let bucket: http.Server;
  let sync: FakeSyncServer;
  let supervisor: EngineSupervisor;
  let host: EngineHost;
  let gateway: VendorGateway;
  const vault = new MemoryVault();
  const vendorCalls: VendorCall[] = [];
  const files = new Map<string, Buffer>();
  const envelopes: string[] = [];
  const sidecarOutput: string[] = [];
  const statuses: Record<string, unknown>[] = [];
  const vaultSet = plant('vault');
  const connectorSet = plant('connector');
  const accountSet = plant('account');
  const typed = plant('typed');
  const everyDecoy: Decoys[] = [vaultSet, connectorSet, accountSet, typed];

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'decoy-')));
    userData = path.join(root, 'ud');
    dataDir = path.join(userData, 'engine-data');
    logsDir = path.join(root, 'logs');
    fs.mkdirSync(path.join(root, 'models'), { recursive: true });
    vendor = await fakeVendor(vaultSet.key, vendorCalls);
    bucket = await fakeBucket(files);
    sync = await new FakeSyncServer().start();
    const version = fs.readFileSync(path.join(ENGINE_SOURCE, 'hosts', 'mac', 'VERSION'), 'utf8').trim();

    // Every kind of key, where the app keeps it: the embedding, vector DB and web-search keys in
    // the vault's namespaces, a connector's credential, a Mac-run server's secret. The LLM key
    // goes in through the sidecar's own route below, so the sidecar handles its value once.
    await vault.set('embedding', `${P}/voyage`, vaultSet.token);
    await vault.set('vectordb', `${P}/zilliz`, vaultSet.password);
    await vault.set('search', `${P}/tavily`, connectorSet.password);
    await connectorKeys(vault).set(P, 'notion_key', { api_key: connectorSet.key });
    await mcpSecrets(vault).set('files', 'FILES_TOKEN', connectorSet.token);

    const keys = vendorKeys(vault);
    const secrets = (): string[] => [supervisor?.token, accountSet.token, ...gateway.keysSeen()].filter((s): s is string => !!s);
    const engineLog = new RunnerLog(path.join(logsDir, 'engine.log'), secrets);
    const log = (event: string, fields?: Record<string, string | number | boolean | null | undefined>) => engineLog.write(event, fields);
    gateway = new VendorGateway({
      key: (namespace, partition, name) => keys.get(namespace, partition, name),
      log,
      bases: { ...vendorBases({}, false), openai: new URL(`http://127.0.0.1:${(vendor.address() as AddressInfo).port}`) },
      allowLoopbackHttp: true,
    });
    host = new EngineHost({
      gateway,
      coding: {
        start: () => ({ status: 503, code: 'CODING_UNAVAILABLE' }),
        get: () => null,
        events: () => null,
        ended: () => null,
        questions: () => [],
        watch: () => () => undefined,
        answer: () => false,
        stop: () => false,
      },
      mcp: {
        call: async () => ({ content: [{ type: 'text', text: 'contents' }], isError: false }),
        connector: async () => null,
      },
      keys: vaultKeysPort(vault, (value) => gateway.scrubAlso(value)),
      cloud: new CloudGateway({
        apiOrigin: sync.url,
        runnerId: RUNNER,
        engineVersion: '0.1.1',
        userAgent: `GenflowlyDesktop/0.4.0 runner/${RUNNER}`,
        token: async (partition) => (partition === P ? accountSet.token : null),
        signedIn: (partition) => partition === P,
        tokenRejected: () => undefined,
        // Our API's files route, whose addresses carry a signature: the account's password stands in for one.
        fetch: async (url, init) => {
          if (new URL(url).pathname !== '/api/v1/sync/blobs') return fetch(url, init);
          const { put } = JSON.parse(init.body ?? '{}') as { put: string[] };
          const base = `http://127.0.0.1:${(bucket.address() as AddressInfo).port}`;
          return Response.json({ put: Object.fromEntries(put.map((key) => [key, `${base}/${key}?signature=${accountSet.password}`])), get: {}, missing: [], expiresAt: new Date().toISOString() });
        },
        fileOrigins: [],
        allowLoopbackHttp: true,
        log,
      }),
      syncStatus: (status) => statuses.push(status),
      syncKeys: () => undefined,
      macKeys: async () => [],
      runActive: (active) => supervisor?.runActive(active),
      crashReport: (envelope) => envelopes.push(envelope),
      knownPartition: (partition) => partition === 'local' || partition === P,
      log,
    });
    supervisor = new EngineSupervisor({
      version,
      userData,
      dataDir,
      modelsDir: path.join(root, 'models'),
      prepare: async () => ({ root: ENGINE_SOURCE, packaged: false, python: PYTHON }),
      host,
      sandbox: (spec, sockets, engine) => sandboxed(spec, { home: os.homedir(), engineRoot: engine.root, dataDir, modelsDirs: [path.join(root, 'models')], socketDir: sockets.dir }),
      powerSave: { start: () => 1, stop: () => undefined },
      log,
      output: (stream, line) => {
        sidecarOutput.push(line);
        engineLog.write('engine output', engineOutput(stream, line));
      },
      crashReports: () => true,
      startTimeoutMs: READY_MS,
      maxRestarts: 0,
    });
    await supervisor.start();
    const ready = await supervisor.whenReady(READY_MS);
    if (!ready) throw new Error(`The sidecar did not start: ${JSON.stringify(supervisor.state)}\n${sidecarOutput.slice(-40).join('\n')}`);
  });

  afterAll(async () => {
    await supervisor?.stop();
    gateway?.close();
    sync?.stop();
    vendor?.closeAllConnections();
    vendor?.close();
    bucket?.closeAllConnections();
    bucket?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const call = async (method: string, apiPath: string, body?: unknown) => {
    const reply = await supervisor.request({ method, path: apiPath, partition: P, headers: { 'x-identity': IDENTITY, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), timeoutMs: WAIT_MS });
    return { status: reply.status, text: reply.body.toString('utf8') };
  };

  it('keeps every decoy out of the database, the sync body, the Sentry envelopes, the sidecar output and the engine log; only the prompt reaches the database and the sync body', async () => {
    // The LLM key, through the sidecar: staged, checked with the vendor, promoted. A key the vendor refuses is dropped from the staged slot.
    const refused = JSON.parse((await call('POST', '/api/v1/store-api-key', { aiVendor: 'OPENAI', apiKey: accountSet.key })).text) as { apiKeyStatus: { updateSuccessful: boolean; code?: string } };
    expect(refused.apiKeyStatus.updateSuccessful).toBe(false);
    expect(refused.apiKeyStatus.code).toBe('KEY_REJECTED');
    expect(vault.names('llm')).toEqual([]);
    const stored = JSON.parse((await call('POST', '/api/v1/store-api-key', { aiVendor: 'OPENAI', apiKey: vaultSet.key })).text) as { apiKeyStatus: { updateSuccessful: boolean } };
    expect(stored.apiKeyStatus.updateSuccessful).toBe(true);
    expect(vault.names('llm')).toEqual([`${P}/openai`]);

    // The photo the prompt carries, kept by the sidecar.
    const attached = JSON.parse((await call('POST', '/api/v1/attachments', { fileName: 'photo.png', mediaType: 'image/png', sizeBytes: PHOTO.length })).text) as { attachmentId: string; s3Key: string; uploadUrl: string };
    const kept = await supervisor.request({ method: 'PUT', path: attached.uploadUrl, partition: P, headers: { 'x-identity': IDENTITY, 'content-type': 'image/png' }, body: PHOTO, timeoutMs: WAIT_MS });
    expect(kept.status).toBe(200);

    // The failing turn: the vendor refuses the key and quotes it and the prompt back.
    const prompt = `BOOM use ${typed.token} and ${typed.key}, password ${typed.password}`;
    const turn = await call('POST', '/api/v1/generate-text-stream', {
      aiConfig: { aiVendor: 'OPENAI', model: 'gpt-test' },
      prompt: { prompt, instructionId: '', instructionVersion: '', attachments: [{ attachmentId: attached.attachmentId, s3Key: attached.s3Key, mediaType: 'image/png', filename: 'photo.png' }] },
      selectedResponseId: '', conversationId: '', client: 'mac', generationId: 'gen-decoy',
    });
    expect(turn.status).toBe(200);
    const frames = turn.text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as { t: string; status?: string });
    expect(frames.find((frame) => frame.t === 'done')?.status).toBe('error');
    const chat = vendorCalls.filter((c) => c.path === '/v1/chat/completions');
    expect(chat.length).toBeGreaterThan(0);
    expect(chat.every((c) => c.authorization === `Bearer ${vaultSet.key}`)).toBe(true);

    // The sync push and the photo, against the fakes of our route and our bucket, on the account's token.
    const account = await call('POST', '/engine/sync/account', { mode: 'signedIn', partition: P, user: USER, runnerId: RUNNER, deviceName: 'Test Mac' });
    expect(account.status).toBe(200);
    await call('POST', '/engine/sync/now');
    await waitFor(() => sync.pushes.some((push) => Array.isArray((push as { messages?: unknown[] }).messages) && (push as { messages: unknown[] }).messages.length > 0), 'the sync push of the turn');
    await waitFor(() => files.size > 0, 'the photo');
    expect([...files.entries()].map(([url, bytes]) => [url, bytes.equals(PHOTO)])).toEqual([[`/${attached.s3Key}?signature=${accountSet.password}`, true]]);
    await waitFor(() => envelopes.length > 0, 'the crash report of the failed turn');
    await waitFor(() => statuses.some((status) => status.phase === 'idle'), 'the sync to settle');

    // The sidecar stops first, so its last writes and its last lines are on disk.
    await supervisor.stop();

    const database = path.join(dataDir, 'engine.sqlite');
    expect(fs.existsSync(database)).toBe(true);
    const engineLog = path.join(logsDir, 'engine.log');
    const captures = {
      ...Object.fromEntries(sync.pushes.map((push, i) => [`sync push ${i + 1}`, JSON.stringify(push)])),
      ...Object.fromEntries(envelopes.map((envelope, i) => [`crash report ${i + 1}`, envelope])),
      'sidecar output': sidecarOutput.join('\n'),
    };
    expect(sync.plainKeys).toEqual([]);
    // engine.log keeps the lines of the real sidecar's log.
    const logged = sidecarOutput.filter((line) => line.startsWith(LOG_MARK));
    expect(logged.length).toBeGreaterThan(3);
    expect(fs.readFileSync(engineLog, 'utf8')).toContain(JSON.stringify(logged[0].slice(LOG_MARK.length)).slice(1, -1));

    // The scan sees content: the prompt is in the database and in the sync body, as it should be.
    expect(scan(typed, { files: [database] }).map((hit) => hit.kind).sort()).toEqual(['key', 'password', 'token']);
    expect(scan(typed, { captures }).filter((hit) => hit.where.startsWith('sync push')).length).toBeGreaterThan(0);

    // A line that carries a decoy is shown whole: the fix is in whatever logged it.
    const values = everyDecoy.flatMap((set) => [set.key, set.token, set.password]);
    expect(sidecarOutput.filter((line) => values.some((value) => line.includes(value)))).toEqual([]);

    const hits = scan(everyDecoy, {
      files: [database, engineLog],
      captures,
      allow: [{ decoy: 'typed', where: /engine\.sqlite/ }, { decoy: 'typed', where: /^sync push \d+$/ }],
    });
    expect(hits).toEqual([]);

    // The crash report is an error event that names where it failed and nothing of what was said.
    expect(envelopes.some((envelope) => envelope.includes('"type":"event"'))).toBe(true);
    expect(envelopes.join('\n')).not.toContain(prompt);
  });
});
