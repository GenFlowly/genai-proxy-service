import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { AUTH_HEADER, authHeaders, mac, NONCE_HEADER, NonceCache, newToken, signedPath, verify } from '../../src/engine/auth';
import { authedServer, closeServer, engineRequest, listenOn } from '../../src/engine/unixHttp';

describe('the token handshake (UA-606)', () => {
  const token = newToken();

  it('is a fresh 32-byte token per launch, base64', () => {
    expect(Buffer.from(token, 'base64')).toHaveLength(32);
    expect(newToken()).not.toBe(token);
  });

  it('signs method, path without the query, and nonce with HMAC-SHA256 under the token', () => {
    const nonce = 'ab'.repeat(16);
    const expected = crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(`GET\n/coding/jobs/j1/events\n${nonce}`).digest('hex');
    expect(mac(token, 'get', '/coding/jobs/j1/events', nonce)).toBe(expected);
    expect(authHeaders(token, 'GET', '/coding/jobs/j1/events?from=3', nonce)).toEqual({ [NONCE_HEADER]: nonce, [AUTH_HEADER]: expected });
    expect(signedPath('/a/b?c=d')).toBe('/a/b');
  });

  it('takes a good request once: the same nonce again is a replay', () => {
    const nonces = new NonceCache();
    const headers = authHeaders(token, 'POST', '/host/run-active');
    expect(verify(token, nonces, 'POST', '/host/run-active', headers)).toBe(true);
    expect(verify(token, nonces, 'POST', '/host/run-active', headers)).toBe(false);
  });

  it('refuses another token, another method or path, and malformed headers, and records none of them', () => {
    const nonces = new NonceCache();
    const headers = authHeaders(token, 'GET', '/engine/health');
    expect(verify(newToken(), nonces, 'GET', '/engine/health', headers)).toBe(false);
    expect(verify(token, nonces, 'POST', '/engine/health', headers)).toBe(false);
    expect(verify(token, nonces, 'GET', '/engine/version', headers)).toBe(false);
    expect(verify(token, nonces, 'GET', '/engine/health', { [NONCE_HEADER]: 'short', [AUTH_HEADER]: headers[AUTH_HEADER] })).toBe(false);
    expect(verify(token, nonces, 'GET', '/engine/health', {})).toBe(false);
    expect(nonces.size).toBe(0);
    expect(verify(token, nonces, 'GET', '/engine/health', headers)).toBe(true);
  });

  it('keeps the last 10,000 nonces for ten minutes', () => {
    let now = 0;
    const nonces = new NonceCache(3, 600_000, () => now);
    expect(nonces.add('a')).toBe(true);
    expect(nonces.add('a')).toBe(false);
    now = 600_001;
    expect(nonces.add('a')).toBe(true);
    nonces.add('b');
    nonces.add('c');
    nonces.add('d');
    expect(nonces.size).toBe(3);
    expect(nonces.add('b')).toBe(true);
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
    expect(refused).toContain('unauthenticated');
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
