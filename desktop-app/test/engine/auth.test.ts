import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { AUTH_HEADER, authHeaders, mac, NONCE_HEADER, NonceCache, newToken, PARTITION_HEADER, TIME_HEADER, verify } from '../../src/engine/auth';
import { authedServer, closeServer, engineRequest, listenOn } from '../../src/engine/unixHttp';

describe('the token handshake (UA-606), contract v2', () => {
  const token = newToken();
  const NOW = 1_800_000_000_000;
  const now = () => NOW;

  it('is a fresh 32-byte token per launch, base64', () => {
    expect(Buffer.from(token, 'base64')).toHaveLength(32);
    expect(newToken()).not.toBe(token);
  });

  it('signs METHOD, the target with its query, nonce, time and partition with HMAC-SHA256 under the token', () => {
    const nonce = 'ab'.repeat(16);
    const expected = crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(`GET\n/coding/jobs/j1/events?from=3\n${nonce}\n1800000000\ncus_1`).digest('hex');
    expect(mac(token, 'get', '/coding/jobs/j1/events?from=3', nonce, '1800000000', 'cus_1')).toBe(expected);
    expect(authHeaders(token, 'GET', '/coding/jobs/j1/events?from=3', 'cus_1', now, nonce)).toEqual({
      [NONCE_HEADER]: nonce, [TIME_HEADER]: '1800000000', [PARTITION_HEADER]: 'cus_1', [AUTH_HEADER]: expected,
    });
    const none = authHeaders(token, 'GET', '/engine/health', null, now, nonce);
    expect(none[PARTITION_HEADER]).toBeUndefined();
    expect(none[AUTH_HEADER]).toBe(mac(token, 'GET', '/engine/health', nonce, '1800000000', ''));
  });

  it('takes a good request once, with its partition: the same nonce again is a replay', () => {
    const nonces = new NonceCache();
    const headers = authHeaders(token, 'POST', '/vendor/openai/v1/x', 'local', now);
    expect(verify(token, nonces, 'POST', '/vendor/openai/v1/x', headers, now)).toEqual({ ok: true, partition: 'local' });
    expect(verify(token, nonces, 'POST', '/vendor/openai/v1/x', headers, now)).toEqual({ ok: false, reason: 'replay' });
    expect(verify(token, nonces, 'GET', '/engine/health', authHeaders(token, 'GET', '/engine/health', null, now), now)).toEqual({ ok: true, partition: null });
  });

  it('refuses another token, method, query or partition, and records none of them', () => {
    const nonces = new NonceCache();
    const headers = authHeaders(token, 'GET', '/mcp/servers?x=1', 'cus_1', now);
    expect(verify(newToken(), nonces, 'GET', '/mcp/servers?x=1', headers, now).ok).toBe(false);
    expect(verify(token, nonces, 'POST', '/mcp/servers?x=1', headers, now).ok).toBe(false);
    expect(verify(token, nonces, 'GET', '/mcp/servers?x=2', headers, now).ok).toBe(false);
    expect(verify(token, nonces, 'GET', '/mcp/servers', headers, now).ok).toBe(false);
    expect(verify(token, nonces, 'GET', '/mcp/servers?x=1', { ...headers, [PARTITION_HEADER]: 'cus_2' }, now).ok).toBe(false);
    const withoutPartition = Object.fromEntries(Object.entries(headers).filter(([name]) => name !== PARTITION_HEADER));
    expect(verify(token, nonces, 'GET', '/mcp/servers?x=1', withoutPartition, now).ok).toBe(false);
    expect(nonces.size).toBe(0);
    expect(verify(token, nonces, 'GET', '/mcp/servers?x=1', headers, now).ok).toBe(true);
  });

  it('refuses a time more than 300 s off either way, and malformed or non-ASCII headers', () => {
    const nonces = new NonceCache();
    const at = (ms: number) => authHeaders(token, 'GET', '/engine/health', null, () => ms);
    expect(verify(token, nonces, 'GET', '/engine/health', at(NOW - 301_000), now)).toEqual({ ok: false, reason: 'time' });
    expect(verify(token, nonces, 'GET', '/engine/health', at(NOW + 301_000), now)).toEqual({ ok: false, reason: 'time' });
    expect(verify(token, nonces, 'GET', '/engine/health', at(NOW - 299_000), now).ok).toBe(true);
    const good = authHeaders(token, 'GET', '/engine/health', 'caf\u00e9', now);
    expect(verify(token, nonces, 'GET', '/engine/health', good, now)).toEqual({ ok: false, reason: 'malformed' });
    expect(verify(token, nonces, 'GET', '/engine/health', { ...at(NOW), [TIME_HEADER]: '12.5' }, now)).toEqual({ ok: false, reason: 'malformed' });
    expect(verify(token, nonces, 'GET', '/engine/health', { ...at(NOW), [NONCE_HEADER]: 'short' }, now)).toEqual({ ok: false, reason: 'malformed' });
    expect(verify(token, nonces, 'GET', '/engine/health', {}, now)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('keeps each nonce until its signed time plus 300 s, and refuses once full rather than forgetting one', () => {
    let clock = 1_000_000_000_000;
    const nonces = new NonceCache(2, () => clock);
    const signed = clock / 1000;
    expect(nonces.add('a', signed)).toBe(true);
    expect(nonces.add('a', signed)).toBe(false);
    expect(nonces.add('b', signed - 200)).toBe(true);
    expect(nonces.add('c', signed)).toBe(false);
    clock += 101_000;
    expect(nonces.size).toBe(1);
    expect(nonces.add('c', signed)).toBe(true);
    clock += 200_000;
    expect(nonces.add('a', signed)).toBe(true);
  });

  it('holds 200,000 nonces by default: a sustained 17 calls a second is far inside it', () => {
    const nonces = new NonceCache();
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 17 * 600; i++) expect(nonces.add(`n${i}`, now)).toBe(true);
    expect(nonces.size).toBe(17 * 600);
  });
});

describe('an engine socket', () => {
  let dir: string;
  let server: http.Server;
  let socket: string;
  const token = newToken();
  const reached: string[] = [];
  const refused: string[] = [];

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-auth-'));
    socket = path.join(dir, 'host.sock');
    server = authedServer({
      token,
      firstRequestMs: 300,
      onRequest: (req, res) => {
        reached.push(req.url ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      },
      onRefused: ({ reason }) => refused.push(reason),
    });
    await listenOn(server, socket);
  });

  afterAll(async () => {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('listens with mode 0600', () => {
    expect(fs.statSync(socket).mode & 0o777).toBe(0o600);
  });

  it('answers a signed request', async () => {
    const reply = await engineRequest(socket, token, { method: 'GET', path: '/engine/health' });
    expect(reply.status).toBe(200);
    expect(reached).toContain('/engine/health');
  });

  it("a removal's body goes with the call, not after it as a call of its own", async () => {
    const taken: [string | undefined, string | undefined, string][] = [];
    const reading = authedServer({
      token,
      onRequest: (req, res) => {
        let text = '';
        req.on('data', (chunk) => { text += chunk; });
        req.on('end', () => {
          taken.push([req.method, req.headers['content-length'], text]);
          res.end();
        });
      },
    });
    const at = path.join(path.dirname(socket), 'read.sock');
    await listenOn(reading, at);
    try {
      for (const body of ['{"why":"caf\u00e9"}', Buffer.from('{}')]) await engineRequest(at, token, { method: 'DELETE', path: '/api/v1/x', body });
      await engineRequest(at, token, { method: 'DELETE', path: '/api/v1/x' });
    } finally {
      await closeServer(reading);
    }
    expect(taken).toEqual([['DELETE', '15', '{"why":"caf\u00e9"}'], ['DELETE', '2', '{}'], ['DELETE', undefined, '']]);
  });

  it('drops an unauthenticated request with 401 before any route runs, and closes its connection', async () => {
    const before = reached.length;
    const answer = await new Promise<{ status: number; body: string; closed: boolean }>((resolve) => {
      const conn = net.connect(socket);
      let text = '';
      conn.on('data', (chunk) => { text += chunk; });
      conn.on('close', () => resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1]), body: text.split('\r\n\r\n')[1] ?? '', closed: true }));
      conn.write('GET /vendor/openai/v1/models HTTP/1.1\r\nhost: engine\r\n\r\n');
    });
    expect(answer.status).toBe(401);
    expect(JSON.parse(answer.body).code).toBe('ENGINE_UNAUTHORIZED');
    expect(answer.closed).toBe(true);
    expect(reached.length).toBe(before);
    expect(refused).toContain('malformed');
  });

  it("refuses a request signed with another launch's token, and a replay", async () => {
    expect((await engineRequest(socket, newToken(), { method: 'GET', path: '/engine/health' })).status).toBe(401);
    const headers = authHeaders(token, 'GET', '/engine/health');
    const send = () => new Promise<number>((resolve, reject) => {
      const req = http.request({ socketPath: socket, path: '/engine/health', headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(await send()).toBe(200);
    expect(await send()).toBe(401);
  });

  it('drops a connection that sends nothing', async () => {
    const closedAfter = await new Promise<number>((resolve) => {
      const started = Date.now();
      const conn = net.connect(socket);
      conn.on('close', () => resolve(Date.now() - started));
      conn.on('error', () => undefined);
    });
    expect(closedAfter).toBeGreaterThanOrEqual(250);
    expect(closedAfter).toBeLessThan(3_000);
    expect(refused).toContain('idle');
  });

  it('refuses an unauthenticated WebSocket upgrade', async () => {
    const text = await new Promise<string>((resolve) => {
      const conn = net.connect(socket);
      let out = '';
      conn.on('data', (chunk) => { out += chunk; });
      conn.on('close', () => resolve(out));
      conn.write('GET /vendor/openai/v1/realtime HTTP/1.1\r\nhost: engine\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n');
    });
    expect(text).toMatch(/^HTTP\/1\.1 401/);
  });
});
