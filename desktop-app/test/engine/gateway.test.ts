import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import { authHeaders, newToken } from '../../src/engine/auth';
import { ConnectorCallError } from '../../src/connectors/mcpRemote';
import { ConnectorTarget, namespaceFor, targetUrl, VendorGateway, VENDORS, vendorBases } from '../../src/engine/gateway';
import { operationOrigins } from '../../src/connectors/origins';
import { CodingPort, EngineHost, McpPort, vendorRoute } from '../../src/engine/hostServer';
import { engineRequest, openRequest } from '../../src/engine/unixHttp';

/** Fake keys, made of repeats so no secret scanner takes them for real ones. */
const KEY = `sk-test-${'a'.repeat(24)}`;
const OTHER_KEY = `sk-other-${'b'.repeat(24)}`;
const CONNECTOR_KEY = `ck-connector-${'c'.repeat(20)}`;

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const noCoding: CodingPort = {
  start: () => ({ status: 400, code: 'INVALID_INPUT' }), get: () => null, events: () => null, ended: () => null, questions: () => [], watch: () => () => undefined, answer: () => false, stop: () => false,
};
const noMcp: McpPort = { servers: async () => [], call: async () => null };

/** A vendor on this Mac's loopback: records each call, streams SSE, fails with the key echoed, and upgrades /v1/realtime. */
const upgraded = new Set<{ destroy(): void }>();

function fakeVendor(seen: Seen[]): http.Server {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'set-cookie': 'tracking=1' });
        let n = 0;
        const tick = setInterval(() => {
          n += 1;
          res.write(`data: {"n":${n}}\n\n`);
          if (n === 3) {
            clearInterval(tick);
            res.end('data: [DONE]\n\n');
          }
        }, 30);
        return;
      }
      if ((req.url ?? '').startsWith('/v1/fail')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${String(req.headers.authorization).replace('Bearer ', '')}` } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    });
  });
  server.on('upgrade', (req, socket) => {
    seen.push({ method: 'UPGRADE', url: req.url ?? '', headers: req.headers, body: '' });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: fake\r\n\r\n');
    socket.on('data', (chunk) => socket.write(Buffer.concat([Buffer.from('echo:'), chunk])));
    socket.on('error', () => undefined);
    upgraded.add(socket);
  });
  return server;
}

function listen(server: http.Server | https.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
}

describe('the vendor gateway (UA-607)', () => {
  let dir: string;
  let socket: string;
  let vendor: http.Server;
  let port: number;
  let host: EngineHost;
  let gateway: VendorGateway;
  let partition: string | null = 'local';
  const token = newToken();
  const seen: Seen[] = [];
  const lines: string[] = [];
  const keys = new Map<string, string>();
  let connector: ConnectorTarget | null;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-gw-'));
    socket = path.join(dir, 'host.sock');
    vendor = fakeVendor(seen);
    port = await listen(vendor);
    const base = new URL(`http://127.0.0.1:${port}`);
    gateway = new VendorGateway({
      key: async (namespace, part, name) => keys.get(`${namespace}:${part}/${name}`) ?? null,
      connector: async (_part, id) => (id === 'notion' ? connector : null),
      log: (event, fields) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`),
      bases: { ...vendorBases({}, false), openai: base, voyage: base, anthropic: base, google: base },
      allowLoopbackHttp: true,
    });
    host = new EngineHost({ gateway, coding: noCoding, mcp: noMcp, runActive: () => undefined, knownPartition: (p) => ['local', 'acct-2', 'acct-3'].includes(p), log: (event, fields) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`) });
    await host.start(socket, token);
  });

  beforeEach(() => {
    partition = 'local';
    keys.clear();
    keys.set('llm:local/openai', KEY);
    keys.set('llm:acct-2/openai', OTHER_KEY);
    keys.set('llm:local/anthropic', KEY);
    keys.set('llm:local/google', KEY);
    seen.length = 0;
    lines.length = 0;
    connector = { base: new URL(`http://127.0.0.1:${port}/mcp`), origins: [`http://127.0.0.1:${port}`], headers: { 'x-mcp-auth': CONNECTOR_KEY }, credentials: { token: CONNECTOR_KEY }, reach: async () => ['127.0.0.1'] };
  });

  afterAll(async () => {
    await host.stop();
    gateway.close();
    for (const one of upgraded) one.destroy();
    vendor.closeAllConnections();
    vendor.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const call = (method: string, urlPath: string, body?: string, headers: Record<string, string> = {}) =>
    engineRequest(socket, token, { method, path: urlPath, body, partition, headers: { 'content-type': 'application/json', ...headers } });

  it('lists every vendor of the contract, each on its own https host', () => {
    expect(Object.keys(VENDORS).sort()).toEqual(['anthropic', 'cohere', 'deepseek', 'fireworks_ai', 'google', 'groq', 'mistral', 'nvidia_nim', 'openai', 'perplexity', 'tavily', 'together_ai', 'voyage', 'xai']);
    for (const spec of Object.values(VENDORS)) expect(new URL(spec.base).protocol).toBe('https:');
    expect(vendorBases({ GENFLOWLY_GATEWAY_OPENAI_URL: 'http://127.0.0.1:1' }, false).openai.toString()).toBe('https://api.openai.com/');
    expect(vendorBases({ GENFLOWLY_GATEWAY_OPENAI_URL: 'http://127.0.0.1:1' }, true).openai.toString()).toBe('http://127.0.0.1:1/');
  });

  it("adds the partition's key and forwards to the vendor's host, the sidecar's own auth and our headers dropped", async () => {
    const reply = await call('GET', '/vendor/openai/v1/models?limit=2', undefined, { authorization: 'Bearer sidecar-has-none', 'x-identity': '{}', cookie: 'a=b' });
    expect(reply.status).toBe(200);
    expect(seen[0].url).toBe('/v1/models?limit=2');
    expect(seen[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0].headers.host).toBe(`127.0.0.1:${port}`);
    expect(seen[0].headers['x-identity']).toBeUndefined();
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(seen[0].headers['x-engine-auth']).toBeUndefined();
    partition = 'acct-2';
    await call('GET', '/vendor/openai/v1/models');
    expect(seen[1].headers.authorization).toBe(`Bearer ${OTHER_KEY}`);
  });

  it("takes the key of the partition the call names, never whoever the app is now: a run of account A parked and answered after a switch to B still goes out on A's key", async () => {
    partition = 'local';
    await call('GET', '/vendor/openai/v1/models');
    partition = 'acct-2';
    await call('GET', '/vendor/openai/v1/models');
    partition = 'acct-3';
    const none = await call('GET', '/vendor/openai/v1/models');
    expect(seen.map((s) => s.headers.authorization)).toEqual([`Bearer ${KEY}`, `Bearer ${OTHER_KEY}`]);
    expect(none.status).toBe(401);
    expect(JSON.parse(none.body.toString()).code).toBe('VENDOR_KEY_MISSING');
  });

  it('refuses a partition this Mac does not have', async () => {
    partition = 'cus_stranger';
    const reply = await call('GET', '/vendor/openai/v1/models');
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body.toString()).code).toBe('PARTITION_UNKNOWN');
    expect(seen).toHaveLength(0);
  });

  it("asks every vendor for an unencoded answer, so an error's key can be taken out", async () => {
    await call('GET', '/vendor/openai/v1/models', undefined, { 'accept-encoding': 'gzip, br' });
    expect(seen[0].headers['accept-encoding']).toBe('identity');
  });

  it("sends Google's key in x-goog-api-key only, never a key= the sidecar's SDK put in the query", async () => {
    await call('POST', '/vendor/google/v1beta/models/gemini:generateContent?key=gateway&alt=sse', '{}');
    expect(seen[0].url).toBe('/v1beta/models/gemini:generateContent?alt=sse');
    expect(seen[0].headers['x-goog-api-key']).toBe(KEY);
  });

  it("puts a vendor's key in its own header", async () => {
    await call('POST', '/vendor/anthropic/v1/messages', '{}');
    expect(seen[0].headers['x-api-key']).toBe(KEY);
    expect(seen[0].headers.authorization).toBeUndefined();
  });

  it('takes an embedding call\'s key from the embedding namespace, the chat key when there is none', async () => {
    expect(namespaceFor('openai', '/v1/embeddings')).toBe('embedding');
    expect(namespaceFor('openai', '/v1/chat/completions')).toBe('llm');
    expect(namespaceFor('google', '/v1beta/models/text-embedding-004:batchEmbedContents')).toBe('embedding');
    expect(namespaceFor('voyage', '/v1/embeddings')).toBe('embedding');
    expect(namespaceFor('tavily', '/search')).toBe('search');
    await call('POST', '/vendor/openai/v1/embeddings', '{}');
    expect(seen[0].headers.authorization).toBe(`Bearer ${KEY}`);
    keys.set('embedding:local/openai', `sk-embedding-${'d'.repeat(20)}`);
    await call('POST', '/vendor/openai/v1/embeddings', '{}');
    expect(seen[1].headers.authorization).toBe(`Bearer sk-embedding-${'d'.repeat(20)}`);
  });

  it("sends a call marked staged on the staged key only, with no fallback to the key in use (UA-615)", async () => {
    keys.set('llm:local/openai#staged', OTHER_KEY);
    await call('GET', '/vendor/openai/v1/models', undefined, { 'x-engine-key-slot': 'staged' });
    expect(seen[0].headers.authorization).toBe(`Bearer ${OTHER_KEY}`);
    expect(seen[0].headers['x-engine-key-slot']).toBeUndefined();
    const none = await call('GET', '/vendor/anthropic/v1/models', undefined, { 'x-engine-key-slot': 'staged' });
    expect(none.status).toBe(401);
    expect(JSON.parse(none.body.toString()).code).toBe('VENDOR_KEY_MISSING');
    expect(seen).toHaveLength(1);
  });

  it('refuses a vendor without a key, an unknown vendor and a call that names no partition, with codes', async () => {
    const missing = await call('POST', '/vendor/voyage/v1/embeddings', '{}');
    expect(missing.status).toBe(401);
    expect(JSON.parse(missing.body.toString()).code).toBe('VENDOR_KEY_MISSING');
    expect(JSON.parse((await call('GET', '/vendor/evil/x')).body.toString()).code).toBe('VENDOR_UNKNOWN');
    partition = null;
    expect(JSON.parse((await call('GET', '/vendor/openai/v1/models')).body.toString()).code).toBe('PARTITION_REQUIRED');
    expect(seen).toHaveLength(0);
  });

  it("goes to the vendor's host only, whatever the path", () => {
    const base = new URL('https://api.openai.com');
    expect(targetUrl(base, '//evil.example/x', '').toString()).toBe('https://api.openai.com/evil.example/x');
    expect(targetUrl(base, '../../x', '').host).toBe('api.openai.com');
    expect(targetUrl(new URL('https://api.groq.com/openai'), 'v1/chat', '?a=1').toString()).toBe('https://api.groq.com/openai/v1/chat?a=1');
    expect(targetUrl(base, '@evil.example', '').host).toBe('api.openai.com');
    expect(vendorRoute('/vendor/connector%3Anotion/mcp')).toEqual({ vendor: 'connector:notion', rest: 'mcp' });
  });

  it('streams SSE through as it comes, without the vendor\'s cookies', async () => {
    const times: number[] = [];
    const text = await new Promise<string>((resolve, reject) => {
      const req = openRequest(socket, token, { method: 'POST', path: '/vendor/openai/v1/chat/completions', partition: 'local', headers: { 'content-type': 'application/json' } }, (res) => {
        expect(res.headers['content-type']).toBe('text/event-stream');
        expect(res.headers['set-cookie']).toBeUndefined();
        let out = '';
        res.on('data', (chunk) => {
          times.push(Date.now());
          out += chunk;
        });
        res.on('end', () => resolve(out));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ stream: true }));
    });
    expect(text).toBe('data: {"n":1}\n\ndata: {"n":2}\n\ndata: {"n":3}\n\ndata: [DONE]\n\n');
    expect(times.length).toBeGreaterThanOrEqual(3);
    expect(times[times.length - 1] - times[0]).toBeGreaterThanOrEqual(40);
    expect(seen[0].body).toBe('{"stream":true}');
  });

  it("takes the key out of a vendor's error, and logs counts and codes, never a path, a query or a key", async () => {
    const reply = await call('POST', '/vendor/openai/v1/fail?secret=q', '{}');
    expect(reply.status).toBe(401);
    expect(reply.body.toString()).not.toContain(KEY);
    expect(reply.body.toString()).toContain('[key]');
    const log = lines.join('\n');
    expect(log).toContain('"vendor":"openai"');
    expect(log).toContain('"status":401');
    expect(log).not.toContain(KEY);
    expect(log).not.toContain('/v1/fail');
    expect(log).not.toContain('secret=q');
    expect(gateway.keysSeen()).toContain(KEY);
  });

  it("a connector's call goes to its own address with its headers, and {{credential.x}} filled in", async () => {
    await call('POST', '/vendor/connector:notion/tools?key={{credential.token}}', '{}', { 'x-extra': 'Bearer {{credential.token}}' });
    expect(seen[0].url).toBe(`/mcp/tools?key=${CONNECTOR_KEY}`);
    expect(seen[0].headers['x-mcp-auth']).toBe(CONNECTOR_KEY);
    expect(seen[0].headers['x-extra']).toBe(`Bearer ${CONNECTOR_KEY}`);
    const elsewhere = await call('GET', '/vendor/connector:notion/x', undefined, { 'x-engine-origin': 'https://evil.example' });
    expect(JSON.parse(elsewhere.body.toString()).code).toBe('VENDOR_NOT_ALLOWED');
    expect(JSON.parse((await call('GET', '/vendor/connector:gone/x')).body.toString()).code).toBe('VENDOR_KEY_MISSING');
    expect(JSON.parse((await call('GET', '/vendor/connector:notion/x', undefined, { 'x-a': '{{credential.nope}}' })).body.toString()).code).toBe('VENDOR_KEY_MISSING');
    expect(lines.join('\n')).not.toContain(CONNECTOR_KEY);
  });

  it("a connector's call opens only to the addresses that were checked, and none is made when it may not be reached (UA-801)", async () => {
    connector!.base = new URL(`http://localhost:${port}/mcp`);
    connector!.origins = [connector!.base.origin];
    const reached: string[] = [];
    connector!.reach = async (origin) => {
      reached.push(origin.origin);
      return ['::1'];
    };
    // Nothing listens on ::1 there: with the name looked up again the call would have found 127.0.0.1.
    expect(JSON.parse((await call('GET', '/vendor/connector:notion/x')).body.toString()).code).toBe('VENDOR_UNREACHABLE');
    connector!.reach = async () => ['127.0.0.1'];
    expect((await call('GET', '/vendor/connector:notion/x')).status).toBe(200);
    expect(reached).toEqual([`http://localhost:${port}`]);
    seen.length = 0;
    connector!.reach = async () => { throw new ConnectorCallError('CONNECTOR_ADDRESS_NOT_ALLOWED', { address: 'https://nas.local' }); };
    const refused = await call('GET', '/vendor/connector:notion/x');
    expect([refused.status, JSON.parse(refused.body.toString()).code]).toEqual([403, 'CONNECTOR_ADDRESS_NOT_ALLOWED']);
    expect(seen).toEqual([]);
  });

  it("keeps a connector's auth header that names a credential, filled in, and drops one that names none", async () => {
    connector = { base: new URL(`http://127.0.0.1:${port}/api`), origins: [`http://127.0.0.1:${port}`], headers: {}, credentials: { token: CONNECTOR_KEY }, reach: async () => ['127.0.0.1'] };
    await call('GET', '/vendor/connector:notion/items', undefined, { authorization: 'Bearer {{credential.token}}', 'x-api-key': 'typed-by-the-sidecar', cookie: 'a=b' });
    expect(seen[0].headers.authorization).toBe(`Bearer ${CONNECTOR_KEY}`);
    expect(seen[0].headers['x-api-key']).toBeUndefined();
    expect(seen[0].headers.cookie).toBeUndefined();
  });

  it('survives a sidecar that hangs up in the middle of an upgrade', async () => {
    const slow = new VendorGateway({
      key: () => new Promise((resolve) => setTimeout(() => resolve(KEY), 100)), connector: async () => null, log: () => undefined,
      bases: { ...vendorBases({}, false), openai: new URL(`http://127.0.0.1:${port}`) }, allowLoopbackHttp: true,
    });
    const slowSocket = path.join(dir, 'slow.sock');
    const slowHost = new EngineHost({ gateway: slow, coding: noCoding, mcp: noMcp, runActive: () => undefined, knownPartition: () => true, log: () => undefined });
    await slowHost.start(slowSocket, token);
    try {
      const conn = net.connect(slowSocket);
      const headers = authHeaders(token, 'GET', '/vendor/openai/v1/realtime', 'local');
      conn.write(`GET /vendor/openai/v1/realtime HTTP/1.1\r\nhost: engine\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-key: abc\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      conn.destroy();
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      await slowHost.stop();
      slow.close();
    }
  });

  it('reads the origins an OpenAPI connector may call from its operations', () => {
    expect(operationOrigins([
      { request: JSON.stringify({ url: 'https://api.example.com/v1/{{args.id}}' }) },
      { request: { url: 'https://other.example.com/x' } },
      { request: { url: '{{args.base}}/x' } },
      { request: { url: 'http://plain.example.com/x' } },
    ])).toEqual(['https://api.example.com', 'https://other.example.com']);
  });

  it('upgrades the realtime path to a WebSocket, the key added, and pipes both ways', async () => {
    const echoed = await new Promise<string>((resolve, reject) => {
      const conn = net.connect(socket);
      const headers = authHeaders(token, 'GET', '/vendor/openai/v1/realtime?model=gpt-realtime', 'local');
      conn.write(`GET /vendor/openai/v1/realtime?model=gpt-realtime HTTP/1.1\r\nhost: engine\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-key: abc\r\nsec-websocket-version: 13\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
      let text = '';
      conn.on('data', (chunk) => {
        text += chunk;
        if (text.includes('\r\n\r\n') && !text.includes('echo:')) conn.write('hello');
        if (text.includes('echo:hello')) {
          conn.destroy();
          resolve(text);
        }
      });
      conn.on('error', reject);
    });
    expect(echoed).toMatch(/^HTTP\/1\.1 101/);
    const upgrade = seen.find((s) => s.method === 'UPGRADE')!;
    expect(upgrade.url).toBe('/v1/realtime?model=gpt-realtime');
    expect(upgrade.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(upgrade.headers['sec-websocket-key']).toBe('abc');
  });

  it("passes the voice endpoints through with the key (UA-621): the client secret's mint and the WebRTC offer, multipart and all", async () => {
    const minted = await call('POST', '/vendor/openai/v1/realtime/client_secrets', JSON.stringify({ session: { type: 'realtime', model: 'gpt-realtime' } }), { authorization: 'Bearer gateway' });
    expect(minted.status).toBe(200);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/realtime/client_secrets', body: '{"session":{"type":"realtime","model":"gpt-realtime"}}' });
    expect(seen[0].headers.authorization).toBe(`Bearer ${KEY}`);
    const form = '--b\r\ncontent-disposition: form-data; name="sdp"\r\n\r\nv=0\r\n--b--\r\n';
    const offer = await call('POST', '/vendor/openai/v1/realtime/calls', form, { authorization: 'Bearer gateway', 'content-type': 'multipart/form-data; boundary=b' });
    expect(offer.status).toBe(200);
    expect(seen[1]).toMatchObject({ url: '/v1/realtime/calls', body: form });
    expect(seen[1].headers['content-type']).toBe('multipart/form-data; boundary=b');
    expect(seen[1].headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('refuses an upgrade anywhere but a realtime path', async () => {
    const text = await new Promise<string>((resolve) => {
      const conn = net.connect(socket);
      const headers = authHeaders(token, 'GET', '/vendor/openai/v1/models', 'local');
      conn.write(`GET /vendor/openai/v1/models HTTP/1.1\r\nhost: engine\r\nconnection: Upgrade\r\nupgrade: websocket\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
      let out = '';
      conn.on('data', (chunk) => { out += chunk; });
      conn.on('close', () => resolve(out));
    });
    expect(text).toMatch(/^HTTP\/1\.1 403/);
  });

  it('answers /host/run-active and refuses what it has no route for', async () => {
    expect((await call('POST', '/host/run-active', '{"active":"yes"}')).status).toBe(400);
    expect((await call('GET', '/keys')).status).toBe(404);
  });
});

describe("the vendor gateway's TLS", () => {
  let dir: string;
  let server: https.Server;
  let port: number;
  let cert: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-tls-'));
    execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'),
      '-subj', '/CN=127.0.0.1', '-days', '1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
    cert = fs.readFileSync(path.join(dir, 'c.pem'), 'utf8');
    server = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"tls":true}');
    });
    port = await listen(server);
  });

  afterAll(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function through(ca?: string): Promise<{ status: number; body: string }> {
    const socket = path.join(dir, `h-${Math.random().toString(16).slice(2, 8)}.sock`);
    const token = newToken();
    const gateway = new VendorGateway({
      key: async () => KEY, connector: async () => null, log: () => undefined,
      bases: { ...vendorBases({}, false), openai: new URL(`https://127.0.0.1:${port}`) }, ...(ca && { ca }),
    });
    const host = new EngineHost({ gateway, coding: noCoding, mcp: noMcp, runActive: () => undefined, knownPartition: () => true, log: () => undefined });
    await host.start(socket, token);
    try {
      const reply = await engineRequest(socket, token, { method: 'GET', path: '/vendor/openai/v1/models', partition: 'local' });
      return { status: reply.status, body: reply.body.toString() };
    } finally {
      await host.stop();
      gateway.close();
    }
  }

  it('refuses a vendor whose certificate it can\'t verify', async () => {
    const reply = await through();
    expect(reply.status).toBe(502);
    expect(JSON.parse(reply.body).code).toBe('VENDOR_TLS');
  });

  it('goes through once the certificate is trusted', async () => {
    expect(await through(cert)).toEqual({ status: 200, body: '{"tls":true}' });
  });
});
