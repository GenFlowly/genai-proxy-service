import fs from 'fs';
import http from 'http';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { ADDRESS_DENIED, ConnectorCallError, KEY_DENIED, KEY_NOT_ALLOWED, MAX_ANSWER_BYTES } from '../../src/connectors/mcpRemote';
import { newToken } from '../../src/engine/auth';
import { ConnectorTarget, VendorGateway } from '../../src/engine/gateway';
import { CodingPort, EngineHost, McpPort } from '../../src/engine/hostServer';
import { engineRequest, openRequest } from '../../src/engine/unixHttp';
import { deniedText } from '../../src/runner/mcp-bridge/questions';
import { certificateFor } from '../helpers/privateServer';

const KEY = `ck-connector-${'c'.repeat(20)}`;
const HOST = 'nas.home.arpa';
const noCoding: CodingPort = {
  start: () => ({ status: 400, code: 'INVALID_INPUT' }), get: () => null, events: () => null, ended: () => null, questions: () => [], watch: () => () => undefined, answer: () => false, stop: () => false,
};
const noMcp: McpPort = { servers: async () => [], call: async () => null };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a connector's calls through the gateway, over TLS to addresses that were checked (UA-801)", () => {
  const tls = certificateFor(HOST);
  const token = newToken();
  const lines: string[] = [];
  const dialed: string[] = [];
  const targets = new Map<string, ConnectorTarget>();
  let dir: string;
  let socket: string;
  let server: https.Server;
  let origin: string;
  let answer: http.RequestListener;
  let taken: string[] = [];
  let host: EngineHost;
  let gateway: VendorGateway;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-gwc-'));
    socket = path.join(dir, 'host.sock');
    server = https.createServer(tls, (req, res) => {
      taken.push(req.url ?? '');
      req.resume();
      answer(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `https://${HOST}:${(server.address() as net.AddressInfo).port}`;
    const log = (event: string, fields?: object) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`);
    gateway = new VendorGateway({
      key: async () => null, connector: async (_partition, id) => targets.get(id) ?? null, log, ca: tls.cert,
      dial: (address) => {
        dialed.push(address);
        return address === '192.0.2.1' ? '::1' : '127.0.0.1';
      },
    });
    host = new EngineHost({ gateway, coding: noCoding, mcp: noMcp, runActive: () => undefined, knownPartition: () => true, log });
    await host.start(socket, token);
  });
  beforeEach(() => {
    taken = [];
    lines.length = 0;
    dialed.length = 0;
    targets.clear();
    target('nas', ['192.168.1.20']);
    answer = (_req, res) => res.end('ok');
  });
  afterAll(async () => {
    await host.stop();
    gateway.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const target = (id: string, addresses: string[], reach: ConnectorTarget['reach'] = async () => addresses) =>
    targets.set(id, { base: new URL(`${origin}/mcp`), origins: [origin], headers: { authorization: `Bearer ${KEY}` }, credentials: { token: KEY }, reach });
  const call = async (id: string) => {
    const reply = await engineRequest(socket, token, { method: 'POST', path: `/vendor/connector:${id}`, body: '{}', partition: 'local', headers: { 'content-type': 'application/json' } });
    return { status: reply.status, headers: reply.headers, text: reply.body.toString() };
  };

  it("one is never sent over a connection opened for another connector, or for an address checked before", async () => {
    target('wiki', ['10.0.0.7']);
    expect([(await call('nas')).text, (await call('wiki')).text, (await call('nas')).text]).toEqual(['ok', 'ok', 'ok']);
    expect(dialed).toEqual(['192.168.1.20', '10.0.0.7', '192.168.1.20']);
    // Nothing answers at this one: a connection left open to the same name would have.
    target('nas', ['192.0.2.1']);
    expect(JSON.parse((await call('nas')).text).code).toBe('VENDOR_UNREACHABLE');
    expect(taken).toHaveLength(3);
  });

  it('nothing is opened once the sidecar has gone, however the person answers', async () => {
    let allow: (addresses: string[]) => void = () => undefined;
    let caller: AbortSignal | undefined;
    target('nas', [], (_origin, waiting) => new Promise((resolve) => {
      caller = waiting;
      allow = resolve;
    }));
    const left = new AbortController();
    const request = openRequest(socket, token, { method: 'POST', path: '/vendor/connector:nas', partition: 'local', signal: left.signal }, () => undefined);
    request.on('error', () => undefined);
    request.end('{}');
    while (!caller) await pause(5);
    expect(caller.aborted).toBe(false);
    left.abort();
    await pause(50);
    // Its question is taken back.
    expect(caller.aborted).toBe(true);
    allow(['192.168.1.20']);
    await pause(50);
    expect([dialed, taken]).toEqual([[], []]);
    target('nas', ['192.168.1.20']);
    expect((await call('nas')).text).toBe('ok');
  });

  it('an answer compressed all the same is passed on as it reads, an error with the key taken out', async () => {
    answer = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync('{"ok":true}'));
    };
    const read = await call('nas');
    expect([read.text, read.headers['content-encoding']]).toEqual(['{"ok":true}', undefined]);
    answer = (_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json', 'content-encoding': 'br' });
      res.end(zlib.brotliCompressSync(Buffer.from(JSON.stringify({ error: `Bad key ${KEY}` }))));
    };
    expect(await call('nas')).toMatchObject({ status: 401, text: '{"error":"Bad key [key]"}' });
    answer = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'odd' });
      res.end('x');
    };
    expect(await call('nas')).toMatchObject({ status: 502, text: expect.stringContaining('VENDOR_UNREACHABLE') });
  });

  it('an answer past the limit is cut off, counted as it reads', async () => {
    answer = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync(Buffer.alloc(MAX_ANSWER_BYTES + 1, 'x')));
    };
    await expect(call('nas')).rejects.toThrow();
    answer = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(Buffer.alloc(MAX_ANSWER_BYTES, 'x'));
    };
    expect((await call('nas')).text).toHaveLength(MAX_ANSWER_BYTES);
  });

  it.each(['gzip', 'deflate', 'br', 'zstd'])('an empty answer that says it is compressed (%s) is passed on, and leaves the next call alone', async (coding) => {
    for (const status of [202, 204]) {
      answer = (_req, res) => {
        res.writeHead(status, { 'content-encoding': coding, ...(coding === 'zstd' && status === 202 && { 'content-length': '0' }) });
        res.flushHeaders();
        res.end();
      };
      const read = await call('nas');
      expect([read.status, read.text, read.headers['content-encoding']]).toEqual([status, '', undefined]);
    }
    answer = (_req, res) => res.end('ok');
    expect((await call('nas')).text).toBe('ok');
  });

  it('an error that is a stream of events without end is cut off', async () => {
    answer = (_req, res) => {
      res.writeHead(500, { 'content-type': 'text/event-stream' });
      const event = `data: ${'x'.repeat(60_000)}\n\n`;
      const more = () => { while (!res.destroyed && res.write(event)); };
      res.on('drain', more);
      more();
    };
    await expect(call('nas')).rejects.toThrow();
  });

  it('a server the person chose Deny for is refused in words: that they did, until when, and where they take it back', async () => {
    const until = new Date(Date.now() + 9 * 60_000);
    target('nas', [], async () => { throw new ConnectorCallError(ADDRESS_DENIED, { address: origin, until: until.toISOString() }); });
    const refused = await call('nas');
    expect([refused.status, JSON.parse(refused.text)]).toEqual([403, { error: ADDRESS_DENIED, code: ADDRESS_DENIED, message: deniedText(origin, until) }]);
    target('nas', [], async () => { throw new ConnectorCallError('CONNECTOR_ADDRESS_NOT_ALLOWED', { address: origin }); });
    expect(JSON.parse((await call('nas')).text)).toEqual({ error: 'CONNECTOR_ADDRESS_NOT_ALLOWED', code: 'CONNECTOR_ADDRESS_NOT_ALLOWED' });
    expect(taken).toEqual([]);
  });

  it("a key the person won't have sent there is refused in words that say it is the key, and nothing is dialled (UA-663)", async () => {
    const until = new Date(Date.now() + 600_000);
    target('nas', [], async () => { throw new ConnectorCallError(KEY_DENIED, { address: origin, until: until.toISOString() }); });
    const denied = await call('nas');
    expect([denied.status, JSON.parse(denied.text)]).toEqual([403, { error: KEY_DENIED, code: KEY_DENIED, message: deniedText(`sending this connector's key to ${origin}`, until) }]);
    target('nas', [], async () => { throw new ConnectorCallError(KEY_NOT_ALLOWED, { address: origin }); });
    const refused = await call('nas');
    expect([refused.status, JSON.parse(refused.text)]).toEqual([403, { error: KEY_NOT_ALLOWED, code: KEY_NOT_ALLOWED, message: `The connector's key wasn't sent to ${origin}, because that wasn't allowed on this Mac. Try again, and choose Allow in the window the Mac app opens.` }]);
    expect([dialed, taken]).toEqual([[], []]);
  });

  it('the log says neither where a connector is nor its key', async () => {
    await call('nas');
    target('nas', ['192.0.2.1']);
    await call('nas');
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toMatch(/nas|arpa|192\.|https|ck-connector/);
  });
});
