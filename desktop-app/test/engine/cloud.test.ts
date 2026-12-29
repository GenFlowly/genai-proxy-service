import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { newToken } from '../../src/engine/auth';
import { AHEAD_HEADER, aheadBy, CALL_TOTAL_MS, CloudGateway, cloudRoutes, MAX_FILE_BYTES } from '../../src/engine/cloud';
import { VendorGateway } from '../../src/engine/gateway';
import { EngineHost, type CodingPort, type McpPort } from '../../src/engine/hostServer';
import { engineRequest, openRequest } from '../../src/engine/unixHttp';
import { onAttachmentOrigin } from '../../src/main/appScheme';
import { MAX_PUSH_BYTES } from '../../src/sync/syncClient';

const RUNNER = '7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const OTHER_RUNNER = '00000000-0000-4000-8000-000000000000';
const UA = `GenflowlyDesktop/0.4.3 runner/${RUNNER}`;
const TOKEN = ['at', 'secret', 'x'.repeat(32)].join('-');
const KEY = 'customers/cus_1/attachments/photo-1';

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer }
type Answer = (seen: Seen, res: http.ServerResponse) => void;

/** A server on loopback that keeps what reaches it. */
async function serve(answer: Answer) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const one = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(one);
      current(one, res);
    });
  });
  let current = answer;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    seen, server, url: `http://127.0.0.1:${port}`, answerWith: (next: Answer) => { current = next; },
    stop: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Answer => (_seen, res) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

describe("the sidecar's way to our API and our bucket (UA-829)", () => {
  let dir: string;
  let socket: string;
  let host: EngineHost;
  let api: Awaited<ReturnType<typeof serve>>;
  let bucket: Awaited<ReturnType<typeof serve>>;
  const engineToken = newToken();
  const lines: string[] = [];
  const asked: string[] = [];
  const rejected: string[] = [];
  let reachable = 0;
  let token: string | null = TOKEN;
  /** The account the app is signed in to, and what happens while a token is read. */
  let account: string | null = 'cus_1';
  let meanwhile = (): void => undefined;
  let fileOrigins: string[] = [];
  let allowLoopbackHttp = true;
  let limits: { idle?: number; total?: number; file?: number } = {};
  let engineVersion = '0.1.1';

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-cloud-'));
    socket = path.join(dir, 'host.sock');
    for (const list of [lines, asked, rejected]) list.length = 0;
    reachable = 0;
    token = TOKEN;
    account = 'cus_1';
    meanwhile = () => undefined;
    api = await serve(json(200, { ok: true }));
    bucket = await serve((_seen, res) => res.writeHead(200).end());
    fileOrigins = ['https://*.s3.amazonaws.com'];
    allowLoopbackHttp = true;
    limits = {};
    engineVersion = '0.1.1';
    host = newHost();
    await host.start(socket, engineToken);
  });

  const newHost = (): EngineHost => {
    const stub = <T>() => ({}) as T;
    return new EngineHost({
      gateway: new VendorGateway({ key: async () => null, log: () => undefined }),
      coding: stub<CodingPort>(),
      mcp: stub<McpPort>(),
      cloud: new CloudGateway({
        apiOrigin: api.url,
        runnerId: RUNNER,
        engineVersion,
        userAgent: UA,
        token: async (partition) => {
          asked.push(partition);
          meanwhile();
          return token;
        },
        signedIn: (partition) => partition === account,
        tokenRejected: (refused) => void rejected.push(refused),
        reachable: () => { reachable++; },
        fetch: (url, init) => fetch(url, init),
        get fileOrigins() { return fileOrigins; },
        log: (event, fields) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`),
        get allowLoopbackHttp() { return allowLoopbackHttp; },
        get callIdleMs() { return limits.idle; },
        get callTotalMs() { return limits.total; },
        get fileIdleMs() { return limits.file; },
      }),
      runActive: () => undefined,
      knownPartition: (p) => ['local', 'cus_1', 'cus_2'].includes(p),
      log: () => undefined,
    });
  };

  /** The app again, paired with another engine. */
  const restart = async (version: string) => {
    await host.stop();
    engineVersion = version;
    host = newHost();
    await host.start(socket, engineToken);
  };

  afterEach(async () => {
    await host.stop();
    await api.stop();
    await bucket.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const call = async (method: string, urlPath: string, options: { body?: string | Buffer; partition?: string | null; headers?: Record<string, string> } = {}) => {
    const { partition = 'cus_1', body, headers = {} } = options;
    const reply = await engineRequest(socket, engineToken, { method, path: urlPath, partition, ...(body !== undefined && { body }), headers });
    const text = reply.body.toString();
    return { status: reply.status, headers: reply.headers, bytes: reply.body, body: text.startsWith('{') ? JSON.parse(text) : text };
  };

  /** Where the sidecar asks for a file by its name. */
  const file = (name: string) => `/cloud/file?name=${encodeURIComponent(name)}`;

  /** Our API's answer to the files route, and what the sidecar gets for it. */
  const names = async (answer: { put?: Record<string, string>; get?: Record<string, string> }) => {
    api.answerWith(json(200, { put: {}, get: {}, missing: [], expiresAt: 'soon', ...answer }));
    return call('POST', '/cloud/api/v1/sync/blobs', { body: '{}' });
  };

  it.each(cloudRoutes(RUNNER).map((r) => [r.method, r.path] as const))("sends %s %s on to our API with the account's token and the desktop marker, and its answer back", async (method, route) => {
    api.answerWith(json(200, { hello: 'sidecar' }, { 'set-cookie': 'a=b' }));
    const answer = await call(method, `/cloud${route}?since=12&limit=5`, { ...(method === 'POST' && { body: '{"rows":[1]}' }), headers: { authorization: 'Bearer mine', cookie: 'c=d', 'x-other': 'e' } });
    expect(answer.status).toBe(200);
    if (!route.endsWith('/blobs')) expect(answer.body).toEqual({ hello: 'sidecar' });
    expect(answer.headers['set-cookie']).toBeUndefined();
    const [seen] = api.seen;
    expect([seen.method, seen.url]).toEqual([method, `${route}?since=12&limit=5`]);
    expect(seen.headers.authorization).toBe(route === '/health' ? undefined : `Bearer ${TOKEN}`);
    expect(seen.headers['user-agent']).toBe(UA);
    expect([seen.headers.cookie, seen.headers['x-other'], seen.headers['x-engine-auth'], seen.headers['x-engine-partition']]).toEqual([undefined, undefined, undefined, undefined]);
    if (method === 'POST') expect(seen.body.toString()).toBe('{"rows":[1]}');
  });

  it.each([
    ['GET', '/cloud/api/v1/onboard'],
    ['POST', '/cloud/api/v1/onboard'],
    ['DELETE', '/cloud/api/v1/sync/build'],
    ['PUT', '/cloud/api/v1/sync/blobs'],
    ['POST', '/cloud/health'],
    ['GET', '/cloud/api/v1/sync/build/'],
    ['GET', '/cloud/api/v1/sync/build/../../tools'],
    ['GET', '/cloud/api/v1/sync%2Fbuild'],
    ['GET', '/cloud//evil.example/api/v1/sync/build'],
    ['GET', '/cloud/https://evil.example/health'],
    ['GET', `/cloud/api/v1/devices/${OTHER_RUNNER}/keys`],
    ['POST', `/cloud/api/v1/devices/${RUNNER}/keys`],
    ['GET', '/cloud/'],
  ])('refuses %s %s, which is not on the list, and sends nothing', async (method, route) => {
    const answer = await call(method, route);
    expect(answer).toMatchObject({ status: 403, body: { code: 'CLOUD_NOT_ALLOWED' } });
    expect(api.seen).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('wants a partition this Mac knows, and a token for it: This Mac and an account the app is not signed in to get none', async () => {
    expect((await call('GET', '/cloud/api/v1/sync/build', { partition: null })).body.code).toBe('PARTITION_REQUIRED');
    expect((await call('GET', '/cloud/api/v1/sync/build', { partition: 'cus_stranger' })).body.code).toBe('PARTITION_UNKNOWN');
    expect(await call('GET', '/cloud/api/v1/sync/build', { partition: 'local' })).toMatchObject({ status: 401, body: { code: 'ACCOUNT_NOT_SIGNED_IN' } });
    expect(asked).toEqual([]);
    token = null;
    expect(await call('GET', '/cloud/api/v1/sync/build', { partition: 'cus_2' })).toMatchObject({ status: 401, body: { code: 'ACCOUNT_NOT_SIGNED_IN' } });
    expect(asked).toEqual(['cus_2']);
    expect(api.seen).toEqual([]);
    expect(rejected).toEqual([]);
  });

  it('drops the token our API refuses, and passes its other answers on as they are', async () => {
    api.answerWith(json(401, { code: 'UNAUTHORIZED' }));
    expect(await call('GET', '/cloud/api/v1/sync/build')).toMatchObject({ status: 401, body: { code: 'UNAUTHORIZED' } });
    expect(rejected).toEqual([TOKEN]);
    api.answerWith(json(426, { code: 'DESKTOP_UPDATE_REQUIRED', params: { minimumVersion: '2.0.0' } }));
    expect(await call('POST', '/cloud/api/v1/sync/build', { body: '{}' })).toMatchObject({ status: 426, body: { params: { minimumVersion: '2.0.0' } } });
    expect(rejected).toEqual([TOKEN]);
  });

  it.each(cloudRoutes(RUNNER).filter((r) => r.path !== '/health').map((r) => [r.method, r.path] as const))('sends no %s %s for an account once somebody else has signed in, not even with a token that was just read (UA-840)', async (method, route) => {
    const body = method === 'POST' ? { body: '{}' } : {};
    for (const next of ['cus_2', null]) {
      account = 'cus_1';
      meanwhile = () => { account = next; };
      expect(await call(method, `/cloud${route}`, body)).toMatchObject({ status: 401, body: { code: 'ACCOUNT_NOT_SIGNED_IN' } });
    }
    expect(asked).toEqual(['cus_1', 'cus_1']);
    // It says nothing of the token of whoever is signed in now.
    expect([api.seen, rejected]).toEqual([[], []]);
    account = 'cus_2';
    meanwhile = () => undefined;
    expect((await call(method, `/cloud${route}`, { ...body, partition: 'cus_2' })).status).not.toBe(401);
    expect(api.seen).toHaveLength(1);
  });

  it("moves no file of an account once somebody else has signed in, and gives the file's name to nobody (UA-840)", async () => {
    const answer = await names({ put: { [KEY]: `${bucket.url}/up` }, get: { a: `${bucket.url}/down` } });
    const up = file(answer.body.put[KEY]);
    const down = file(answer.body.get.a);
    account = 'cus_2';
    expect(await call('GET', down, { partition: 'cus_2' })).toMatchObject({ status: 404, body: { code: 'CLOUD_FILE_UNKNOWN' } });
    expect(await call('GET', down)).toMatchObject({ status: 401, body: { code: 'ACCOUNT_NOT_SIGNED_IN' } });
    expect(await call('PUT', up, { body: 'pixels', headers: { 'content-length': '6' } })).toMatchObject({ status: 401, body: { code: 'ACCOUNT_NOT_SIGNED_IN' } });
    account = 'cus_1';
    expect((await call('GET', down)).status).toBe(404);
    expect(bucket.seen).toEqual([]);
  });

  it("says with each answer how far our API's clock is ahead of this Mac's, by the answer's own date", async () => {
    for (const off of [3_600_000, -3_600_000, 0]) {
      api.answerWith((seen, res) => json(200, {}, { date: new Date(Date.now() + off).toUTCString() })(seen, res));
      const said = Number((await call('GET', '/cloud/api/v1/sync/build')).headers[AHEAD_HEADER]);
      expect(Math.abs(said - off)).toBeLessThan(3_000);
    }
    api.answerWith((seen, res) => { res.sendDate = false; json(200, {})(seen, res); });
    expect((await call('GET', '/cloud/api/v1/sync/build')).headers[AHEAD_HEADER]).toBeUndefined();
    token = null;
    expect((await call('GET', '/cloud/api/v1/sync/build')).headers[AHEAD_HEADER]).toBeUndefined();
  });

  it('an answer that took long, or during which the clock was set, says nothing of it', () => {
    const [date, at] = ['Mon, 28 Dec 2026 12:00:00 GMT', Date.UTC(2026, 11, 28, 12)];
    expect(aheadBy(date, at - 3_600_000, at - 3_599_000)).toBe(3_600_000);
    expect(aheadBy(date, at, at + 5_000)).toBe(-2_000);
    for (const now of [at + 5_001, at + 3_600_000, at - 1]) expect(aheadBy(date, at, now)).toBeNull();
    expect([aheadBy(null, at, at), aheadBy('soon', at, at)]).toEqual([null, null]);
  });

  it('follows no redirect and says no address', async () => {
    api.answerWith((_seen, res) => res.writeHead(302, { location: `${bucket.url}/stolen` }).end());
    const answer = await call('GET', '/cloud/api/v1/sync/build');
    expect(answer.status).toBe(302);
    expect(answer.headers.location).toBeUndefined();
    expect(bucket.seen).toEqual([]);
  });

  it.each(['0.1.2', '0.1.10', '0.2.0', '1.0.0'])("refuses the vectors of engine %s: a later engine's stay on the Mac", async (version) => {
    await restart(version);
    for (const path of ['/api/v1/sync/vectors', '/api/v1/sync/vectors/delete']) {
      expect(await call('POST', `/cloud${path}`, { body: '{}' })).toMatchObject({ status: 403, body: { code: 'CLOUD_NOT_ALLOWED' } });
    }
    expect(api.seen).toEqual([]);
    expect((await call('GET', '/cloud/api/v1/sync/build')).status).toBe(200);
  });

  it.each(['0.1.0', '0.1.1'])("lets engine %s push and delete an account's vectors", async (version) => {
    await restart(version);
    for (const path of ['/api/v1/sync/vectors', '/api/v1/sync/vectors/delete']) {
      expect((await call('POST', `/cloud${path}`, { body: '{}' })).status).toBe(200);
      expect(await call('POST', `/cloud${path}`, { partition: 'local', body: '{}' })).toMatchObject({ status: 401 });
    }
  });

  it('takes a push up to the size our API takes, and answers a bigger one as our API does', async () => {
    expect((await call('POST', '/cloud/api/v1/sync/build', { body: 'x'.repeat(MAX_PUSH_BYTES) })).status).toBe(200);
    expect(api.seen[0].body.length).toBe(MAX_PUSH_BYTES);
    expect(await call('POST', '/cloud/api/v1/sync/build', { body: 'x'.repeat(MAX_PUSH_BYTES + 1) })).toMatchObject({ status: 413, body: { code: 'SYNC_TOO_LARGE' } });
    expect(api.seen).toHaveLength(1);
  });

  it('says when our API gives no answer, and when it answers the probe again', async () => {
    api.answerWith((_seen, res) => res.destroy());
    expect(await call('GET', '/cloud/health')).toMatchObject({ status: 502, body: { code: 'CLOUD_UNREACHABLE' } });
    expect(await call('GET', '/cloud/api/v1/sync/build')).toMatchObject({ status: 502, body: { code: 'CLOUD_UNREACHABLE' } });
    api.answerWith(json(503, {}));
    expect((await call('GET', '/cloud/health')).status).toBe(503);
    expect(reachable).toBe(0);
    api.answerWith(json(200, {}));
    token = null;
    expect((await call('GET', '/cloud/health')).status).toBe(200);
    expect(reachable).toBe(1);
    expect(api.seen.some((s) => s.url === '/health' && s.headers.authorization)).toBe(false);
  });

  /** Our API sends its answer in pieces, one every `everyMs`, and ends it after `count` of them. */
  const inPieces = (count: number, everyMs: number): Answer => (_seen, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    let sent = 0;
    const timer = setInterval(() => {
      res.write(`${sent}`.padEnd(8));
      sent += 1;
      if (sent === count) res.end();
    }, everyMs);
    res.on('close', () => clearInterval(timer));
  };

  it('waits for a page that arrives slowly, however long it takes in all', async () => {
    limits = { idle: 400 };
    api.answerWith(inPieces(12, 100));
    const answer = await call('GET', '/cloud/api/v1/sync/build');
    expect([answer.status, answer.bytes.length]).toEqual([200, 96]);
  });

  it('gives up on an answer that stands still, before its first byte or halfway, and on one past the longest a call may take', async () => {
    limits = { idle: 300 };
    api.answerWith(() => undefined);
    expect(await call('GET', '/cloud/api/v1/sync/build')).toMatchObject({ status: 502, body: { code: 'CLOUD_UNREACHABLE' } });
    const closed: string[] = [];
    api.answerWith((_seen, res) => {
      res.on('close', () => closed.push('halfway'));
      res.writeHead(200, { 'content-type': 'application/json' }).write('{"a":');
    });
    await expect(call('GET', '/cloud/api/v1/sync/build')).rejects.toThrow();
    limits = { idle: 300, total: 700 };
    api.answerWith((seen, res) => {
      res.on('close', () => closed.push('too long'));
      inPieces(1_000, 50)(seen, res);
    });
    await expect(call('GET', '/cloud/api/v1/sync/build')).rejects.toThrow();
    while (closed.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closed).toEqual(['halfway', 'too long']);
    // The sidecar waits longer than the app does, so what it hears is the app's word.
    const wire = fs.readFileSync(path.join(__dirname, '../../../genai-engine/hosts/mac/sync/wire.py'), 'utf8');
    expect(Number(/^TIMEOUT_S = env_float\("ENGINE_SYNC_TIMEOUT_S", ([\d.]+)\)$/m.exec(wire)?.[1]) * 1_000).toBeGreaterThan(CALL_TOTAL_MS);
  });

  it('waits longer for the answer to a big push, whose way up a slow line takes', async () => {
    limits = { idle: 300 };
    const late: Answer = (_seen, res) => void setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'), 700);
    api.answerWith(late);
    expect((await call('POST', '/cloud/api/v1/sync/build', { body: '{}' })).status).toBe(502);
    expect((await call('POST', '/cloud/api/v1/sync/build', { body: JSON.stringify({ rows: 'x'.repeat(16_000) }) })).status).toBe(200);
  });

  it('ends the call to our API when the sidecar hangs up', async () => {
    let left: () => void = () => undefined;
    const ended = new Promise<void>((resolve) => { left = resolve; });
    let started: () => void = () => undefined;
    const arrived = new Promise<void>((resolve) => { started = resolve; });
    api.answerWith((_seen, res) => {
      res.on('close', left);
      started();
    });
    const request = openRequest(socket, engineToken, { method: 'GET', path: '/cloud/api/v1/sync/build', partition: 'cus_1' }, () => undefined);
    request.on('error', () => undefined);
    request.end();
    await arrived;
    request.destroy();
    await ended;
  });

  it("gives a name for each file in place of its address, good for one transfer, in one direction, by the account it is for", async () => {
    const photo = crypto.randomBytes(3 * 1024 * 1024);
    const signed = `${bucket.url}/${KEY}?X-Amz-Signature=signature`;
    const answer = await names({ put: { [KEY]: signed }, get: { 'customers/cus_1/attachments/scan-2': signed } });
    expect(answer.body).toMatchObject({ missing: [], expiresAt: 'soon' });
    expect(JSON.stringify(answer.body)).not.toContain('signature');
    expect(answer.body.put[KEY]).toMatch(/^[0-9a-f-]{36}$/);
    const up = file(answer.body.put[KEY]);
    const down = file(answer.body.get['customers/cus_1/attachments/scan-2']);

    expect(await call('PUT', up, { partition: 'cus_2', body: photo })).toMatchObject({ status: 404, body: { code: 'CLOUD_FILE_UNKNOWN' } });
    expect(await call('GET', up)).toMatchObject({ status: 404, body: { code: 'CLOUD_FILE_UNKNOWN' } });
    expect(await call('PUT', down, { body: photo })).toMatchObject({ status: 404, body: { code: 'CLOUD_FILE_UNKNOWN' } });
    for (const none of ['/cloud/file', file('another'), file(signed)]) expect(await call('GET', none)).toMatchObject({ status: 404, body: { code: 'CLOUD_FILE_UNKNOWN' } });
    expect(bucket.seen).toEqual([]);

    expect((await call('PUT', up, { body: photo, headers: { 'content-type': 'image/png', 'content-length': String(photo.length), cookie: 'c=d' } })).status).toBe(200);
    const [sent] = bucket.seen;
    expect([sent.method, sent.url]).toEqual(['PUT', `/${KEY}?X-Amz-Signature=signature`]);
    expect([sent.headers['content-type'], sent.headers['content-length'], sent.headers.cookie, sent.headers.authorization, sent.headers['x-engine-auth']]).toEqual(['image/png', String(photo.length), undefined, undefined, undefined]);
    expect(sent.body.equals(photo)).toBe(true);
    expect((await call('PUT', up, { body: photo, headers: { 'content-length': String(photo.length) } })).status).toBe(404);

    bucket.answerWith((_seen, res) => res.writeHead(200, { 'content-type': 'text/html', 'x-amz-id-2': 'id' }).end(photo));
    const got = await call('GET', down);
    expect([got.status, got.headers['content-type'], got.headers['x-amz-id-2']]).toEqual([200, 'application/octet-stream', undefined]);
    expect(got.bytes.equals(photo)).toBe(true);
    expect((await call('GET', down)).status).toBe(404);
  });

  it.each([
    ['another host', 'https://evil.example/photo'],
    ['a host that only ends like ours', 'https://bucket.s3.amazonaws.com.evil.example/photo'],
    ['our host over http', 'http://bucket.s3.amazonaws.com/photo'],
    ['another port', 'https://bucket.s3.amazonaws.com:8443/photo'],
    ['a sign-in in the address', 'https://user:word@bucket.s3.amazonaws.com/photo'],
    ['loopback by its name', 'http://localhost:9/photo'],
    ['a file here', 'file:///etc/passwd'],
    ['no address', 7],
  ])('refuses the whole answer when it names %s', async (_what, address) => {
    const answer = await names({ put: { [KEY]: `${bucket.url}/ok`, other: address as string } });
    expect(answer).toMatchObject({ status: 502, body: { code: 'CLOUD_FILE_NOT_OURS' } });
    expect(answer.body.put).toBeUndefined();
  });

  it('refuses a file on this Mac over http in a release', async () => {
    allowLoopbackHttp = false;
    for (const answer of [{ put: { a: `${bucket.url}/a` } }, { get: { a: `${bucket.url}/a` } }]) expect(await names(answer)).toMatchObject({ status: 502, body: { code: 'CLOUD_FILE_NOT_OURS' } });
    expect(bucket.seen).toEqual([]);
  });

  it("our bucket is the one the page's own uploads may go to", () => {
    const ours = (address: string, origins = ['https://*.s3.amazonaws.com']) => onAttachmentOrigin(new URL(address), origins);
    expect(ours('https://attachments.s3.amazonaws.com/a?b=c')).toBe(true);
    expect(ours('https://attachments.s3.amazonaws.com/a', ['https://attachments.s3.amazonaws.com'])).toBe(true);
    expect(ours('https://other.s3.amazonaws.com/a', ['https://attachments.s3.amazonaws.com'])).toBe(false);
    expect(ours('https://s3.amazonaws.com/a')).toBe(false);
    expect(ours('https://xs3.amazonaws.com/a')).toBe(false);
  });

  it('follows no redirect of the bucket, and passes its refusals on without their words', async () => {
    const answer = await names({ get: { a: `${bucket.url}/a`, b: `${bucket.url}/b` } });
    bucket.answerWith((_seen, res) => res.writeHead(307, { location: `${api.url}/stolen` }).end('moved'));
    const asked = api.seen.length;
    const moved = await call('GET', file(answer.body.get.a));
    expect([moved.status, moved.headers.location, moved.body]).toEqual([307, undefined, {}]);
    expect(api.seen).toHaveLength(asked);
    bucket.answerWith((_seen, res) => res.writeHead(403).end('<Error><BucketName>b</BucketName></Error>'));
    expect(await call('GET', file(answer.body.get.b))).toMatchObject({ status: 403, body: {} });
  });

  it('takes no file over the limit: one that says so, one that turns out so, and none without a length', async () => {
    const answer = await names({ put: { a: `${bucket.url}/a`, b: `${bucket.url}/b` }, get: { c: `${bucket.url}/c`, d: `${bucket.url}/d` } });
    const long = { 'content-length': String(MAX_FILE_BYTES + 1) };
    const over = Buffer.alloc(MAX_FILE_BYTES + 1);
    expect(await call('PUT', file(answer.body.put.a), { body: over, headers: long })).toMatchObject({ status: 413, body: { code: 'CLOUD_FILE_TOO_LARGE' } });
    expect(await call('PUT', file(answer.body.put.b), { headers: { 'transfer-encoding': 'chunked' } })).toMatchObject({ status: 413 });
    expect(bucket.seen).toEqual([]);
    bucket.answerWith((_seen, res) => res.writeHead(200, long).write('x'));
    expect(await call('GET', file(answer.body.get.c))).toMatchObject({ status: 413, body: { code: 'CLOUD_FILE_TOO_LARGE' } });
    bucket.answerWith((_seen, res) => res.writeHead(200).end(over));
    await expect(call('GET', file(answer.body.get.d))).rejects.toThrow();
  });

  it('streams: the first bytes of a file are at the other end before the last ones are sent', async () => {
    const answer = await names({ put: { a: `${bucket.url}/a` }, get: { b: `${bucket.url}/b` } });
    let first: (value: string) => void = () => undefined;
    const arrived = new Promise<string>((resolve) => { first = resolve; });
    bucket.server.prependOnceListener('request', (req: http.IncomingMessage) => req.once('data', (chunk: Buffer) => first(chunk.toString())));
    const uploaded = new Promise<number>((resolve, reject) => {
      const request = openRequest(socket, engineToken, { method: 'PUT', path: file(answer.body.put.a), partition: 'cus_1', headers: { 'content-length': '10' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      request.on('error', reject);
      request.write('first');
      void arrived.then(() => request.end('final'));
    });
    expect(await arrived).toBe('first');
    expect(await uploaded).toBe(200);
    expect(bucket.seen[0].body.toString()).toBe('firstfinal');

    let more: () => void = () => undefined;
    bucket.answerWith((_seen, res) => {
      res.writeHead(200).write('first');
      more = () => res.end('final');
    });
    const text = await new Promise<string>((resolve, reject) => {
      const request = openRequest(socket, engineToken, { method: 'GET', path: file(answer.body.get.b), partition: 'cus_1' }, (res) => {
        let got = '';
        res.on('data', (chunk: Buffer) => {
          got += chunk;
          if (got === 'first') more();
        });
        res.on('end', () => resolve(got));
      });
      request.on('error', reject);
      request.end();
    });
    expect(text).toBe('firstfinal');
  });

  it('gives up on a bucket that stands still, before its first byte or halfway, and on one that breaks off', async () => {
    const answer = await names({ get: { a: `${bucket.url}/a`, b: `${bucket.url}/b`, c: `${bucket.url}/c` } });
    limits = { file: 300 };
    bucket.answerWith(() => undefined);
    expect(await call('GET', file(answer.body.get.a))).toMatchObject({ status: 502, body: { code: 'CLOUD_UNREACHABLE' } });
    bucket.answerWith((_seen, res) => void res.writeHead(200, { 'content-length': '100' }).write('half'));
    await expect(call('GET', file(answer.body.get.c))).rejects.toThrow();
    bucket.answerWith((_seen, res) => {
      res.writeHead(200, { 'content-length': '100' }).write('half');
      setTimeout(() => res.destroy(), 50);
    });
    await expect(call('GET', file(answer.body.get.b))).rejects.toThrow();
  });

  it('logs the call, never the token, a query, an address, a key or a body', async () => {
    const answer = await names({ put: { [KEY]: `${bucket.url}/${KEY}?X-Amz-Signature=signature` } });
    await call('PUT', file(answer.body.put[KEY]), { body: 'pixels', headers: { 'content-length': '6' } });
    await call('GET', `/cloud/api/v1/devices/${RUNNER}/keys?since=cursor`);
    await call('GET', '/cloud/api/v1/private?q=words');
    const text = lines.join('\n');
    expect(text).toContain('"route":"/api/v1/devices/{device}/keys"');
    expect(text).toContain('"bytes":6');
    expect(text).toContain('"code":"CLOUD_NOT_ALLOWED"');
    for (const secret of [TOKEN, 'signature', KEY, 'cursor', 'words', 'private', 'pixels', bucket.url, api.url, RUNNER]) expect(text).not.toContain(secret);
  });
});
