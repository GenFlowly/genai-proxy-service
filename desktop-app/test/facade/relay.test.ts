import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { ConnectorKeys } from '../../src/connectors/keys';
import { newToken } from '../../src/engine/auth';
import { ConnectorDrafts, DRAFT_HEADER } from '../../src/engine/connectorGateway';
import { authedServer, closeServer, listenOn, needsOwnConnection, openRequest, requestPartition } from '../../src/engine/unixHttp';
import { emptyHandlers } from '../../src/facade/empties';
import { createFacade, EngineGate, FacadeOptions } from '../../src/facade/facade';
import { HandlerRegistry } from '../../src/facade/registry';
import { EngineLink, ROUTE_UNKNOWN } from '../../src/facade/relay';
import { json } from '../../src/facade/respond';
import { buildRoutes } from '../../src/facade/routes';
import { type VaultHalf, vaultHalf } from '../../src/facade/vaultHalf';
import { hostToken, HostIdentity, partitionOf } from '../../src/facade/types';
import { MemoryVault } from '../../src/runner/secrets';
import type { StoredConnector } from '../../src/store/buildStore';
import { connectorKeys } from '../helpers/connectorKeys';

const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
const CACHED: HostIdentity = { mode: 'cached', user: { id: 'cus_1', name: 'Neel' } };
const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: { id: 'cus_1', name: 'Neel', email: 'n@example.com' } };
const ORIGIN = 'unbiase-app://app';
const ACCESS = ['acc', 'ess', 'tok3n'].join('-');

interface GoldenCase {
  name: string;
  method: string;
  path: string;
  identity: boolean;
  body?: unknown;
  answer: { status: number; contentType: string; body: unknown };
}

/** What the real sidecar answered these calls (hosts/mac/tests/test_relay_contract.py writes it). */
const GOLDEN = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'relay.golden.json'), 'utf8')) as GoldenCase[];

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  partition: string | null;
  body: Buffer;
}

/** A stand-in for the sidecar's api socket: the token handshake, the golden's answers, and a stream on /api/v1/test/stream. */
class FakeSidecar {
  readonly token = newToken();
  readonly socket: string;
  readonly seen: Seen[] = [];
  closedStreams = 0;
  private readonly server: http.Server;

  constructor(dir: string) {
    this.socket = path.join(dir, 'api.sock');
    this.server = authedServer({
      token: this.token,
      onRequest: (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, partition: requestPartition(req), body: Buffer.concat(chunks) };
          this.seen.push(seen);
          this.answer(seen, res);
        });
      },
    });
  }

  start(): Promise<void> {
    return listenOn(this.server, this.socket);
  }

  stop(): Promise<void> {
    return closeServer(this.server);
  }

  private answer(seen: Seen, res: http.ServerResponse): void {
    if (seen.url === '/api/v1/test/stream') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-conversation-id': 'c-engine' });
      res.write(' ');
      let n = 0;
      const tick = setInterval(() => {
        if (res.destroyed) return;
        res.write(`${JSON.stringify({ t: 'c', v: `w${n}`, s: n + 1 })}\n`);
        if (++n === 3) {
          clearInterval(tick);
          res.end(`${JSON.stringify({ t: 'done', status: 'ok', s: 4 })}\n`);
        }
      }, 20);
      res.on('close', () => {
        clearInterval(tick);
        if (n < 3) this.closedStreams += 1;
      });
      return;
    }
    if (seen.url === '/api/v1/test/hold') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write(' ');
      res.on('close', () => { this.closedStreams += 1; });
      return;
    }
    if (seen.url === '/api/v1/tool-credentials' && seen.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ toolCredentialStatus: { toolType: JSON.parse(seen.body.toString('utf8')).toolType, connected: true } }));
      return;
    }
    if (seen.url.startsWith('/api/v1/tool-credentials/') && seen.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (seen.url === '/api/v1/connectors' && seen.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ connectors: [
        { id: 'linear', kind: 'mcp', label: 'Linear', credentialRef: 'linear_key', macs: [{ id: 'mac-other', name: 'Other' }] },
        { id: 'pets', kind: 'openapi', label: 'Pets', credentialRef: 'pets_key', macs: [{ id: 'mac-1', name: 'Mine' }] },
        { id: 'files', kind: 'local', label: 'Files', credentialRef: '', local: { secretNames: ['TOKEN'] }, macs: [] },
      ] }));
      return;
    }
    if (seen.url === '/api/v1/attachments/blob/local/a.png') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ bytes: seen.body.length, first: seen.body[0], last: seen.body[seen.body.length - 1] }));
      return;
    }
    const sent = seen.body.length ? seen.body.toString('utf8') : undefined;
    const golden = GOLDEN.find((c) => c.method === seen.method && c.path === seen.url && c.identity === !!seen.headers['x-identity'] && (c.body === undefined ? sent === undefined : JSON.stringify(c.body) === sent));
    if (!golden) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: ROUTE_UNKNOWN }));
      return;
    }
    const body = typeof golden.answer.body === 'string' ? golden.answer.body : JSON.stringify(golden.answer.body);
    res.writeHead(golden.answer.status, { 'content-type': golden.answer.contentType });
    res.end(body);
  }
}

describe('the relay to the engine sidecar (UA-610)', () => {
  let dir: string;
  let sidecar: FakeSidecar;
  let api: http.Server;
  let apiOrigin: string;
  const apiSeen: { method: string; url: string; body: string }[] = [];
  let gate: EngineGate | null = null;
  let becomesReady: number | null = null;
  let identity: HostIdentity = LOCAL;
  const fellBack: string[] = [];
  const logged: { event: string; fields: Record<string, unknown> }[] = [];
  const registry = new HandlerRegistry();
  registry.registerAll(emptyHandlers());
  registry.register('conversations.list', async (request) => json({ from: 'typescript', space: request.query.get('space') }));

  const link = (): EngineLink => ({
    gate: () => gate,
    ready: async (ms) => {
      if (becomesReady === null || becomesReady > ms) return false;
      await new Promise((resolve) => setTimeout(resolve, becomesReady!));
      gate = null;
      return true;
    },
    open: (request, onResponse) => openRequest(sidecar.socket, sidecar.token, request, onResponse),
  });

  const options = (): FacadeOptions => ({
    routes: buildRoutes(),
    registry,
    identity: () => identity,
    token: async () => ACCESS,
    onboardClaims: () => ({ sub: 'auth0|cus_1', name: 'Neel' }),
    apiOrigin,
    online: () => true,
    reachesCloud: async () => true,
    fetch: (url, init) => fetch(url, init),
    log: (event, fields) => logged.push({ event, fields: fields as Record<string, unknown> }),
    relay: link(),
    relayWaitMs: 200,
    relayed: (method, route, by) => { if (by === 'table') fellBack.push(`${method} ${route}`); },
  });

  /** What the page sends for the account in use. */
  const auth = () => `Bearer ${hostToken(partitionOf(identity) ?? 'local')}`;
  const call = (method: string, pathAndQuery: string, init: { body?: BodyInit; headers?: Record<string, string> } = {}) =>
    createFacade(options())(new Request(`${ORIGIN}/api${pathAndQuery}`, {
      method,
      headers: { authorization: auth(), 'content-type': 'application/json', 'x-trace': 'kept', ...init.headers },
      ...(init.body !== undefined && { body: init.body }),
    }));

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join('/tmp', 'rly-'));
    sidecar = new FakeSidecar(dir);
    await sidecar.start();
    api = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        apiSeen.push({ method: req.method ?? '', url: req.url ?? '', body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"from":"cloud"}');
      });
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    apiOrigin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await sidecar.stop();
    api.closeAllConnections();
    await new Promise<void>((resolve) => api.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    sidecar.seen.length = 0;
    apiSeen.length = 0;
    fellBack.length = 0;
    logged.length = 0;
    gate = null;
    becomesReady = null;
    identity = LOCAL;
  });

  it.each(GOLDEN.filter((c) => c.identity && c.answer.body !== null && (c.answer.body as { code?: string }).code !== ROUTE_UNKNOWN).map((c) => [c.name, c] as const))(
    'passes the sidecar\'s answer through as the golden recorded it: %s', async (_name, golden) => {
      const response = await call(golden.method, golden.path.replace(/^\/api/, ''), golden.body !== undefined ? { body: JSON.stringify(golden.body) } : {});
      expect(response.status).toBe(golden.answer.status);
      expect(response.headers.get('content-type')).toContain(golden.answer.contentType);
      expect(await response.json()).toEqual(golden.answer.body);
      expect(sidecar.seen).toHaveLength(1);
      expect(fellBack).toEqual([]);
    });

  it('sends who the call is for and the partition, the page\'s headers but its marker, and nothing the page claims about the engine', async () => {
    identity = CACHED;
    await call('POST', '/v1/generations/cancel?responseMessageId=m-none', { headers: { 'x-identity': '{"mode":"local","partition":"local"}', 'x-engine-auth': 'f'.repeat(64), cookie: 'a=b' } });
    const [seen] = sidecar.seen;
    expect(seen.url).toBe('/api/v1/generations/cancel?responseMessageId=m-none');
    expect(JSON.parse(String(seen.headers['x-identity']))).toEqual({ mode: 'cached', partition: 'cus_1', user: { id: 'cus_1', name: 'Neel', email: null } });
    expect(seen.partition).toBe('cus_1');
    expect(seen.headers.authorization).toBeUndefined();
    expect(seen.headers.cookie).toBeUndefined();
    expect(seen.headers['x-trace']).toBe('kept');
  });

  it('answers a route the sidecar does not serve from the route table, and says which route fell back, without ids', async () => {
    const response = await call('GET', '/v1/conversations?space=build');
    expect(await response.json()).toEqual({ from: 'typescript', space: 'build' });
    expect(sidecar.seen.map((s) => s.url)).toEqual(['/api/v1/conversations?space=build']);
    expect(fellBack).toEqual(['GET /v1/conversations']);
    await call('DELETE', '/v1/conversation/c-secret-1');
    expect(fellBack).toEqual(['GET /v1/conversations', 'DELETE /v1/conversation/:conversationId']);
    expect(JSON.stringify(logged.filter((l) => l.event === 'facade fallback'))).not.toContain('c-secret-1');
  });

  describe('a connector key through the relay (UA-613)', () => {
    /** Whom the facade's calls are for. */
    const P = 'local';
    let keys: ReturnType<typeof connectorKeys>;
    /** The sidecar's connectors, by partition, as Electron reads them back. */
    let kept: Record<string, Pick<StoredConnector, 'id' | 'kind' | 'ref' | 'credentialRef' | 'operations'>[]>;
    const items = {
      load: async () => undefined,
      connectors: (partition: string) => (kept[partition] ?? []) as StoredConnector[],
      connector: (partition: string, id: string) => ((kept[partition] ?? []).find((c) => c.id === id) ?? null) as StoredConnector | null,
    };
    const mcp = (id: string, ref: string, credentialRef: string) => ({ id, kind: 'mcp' as const, ref, credentialRef, operations: [] });
    const secretsHeld = new Set<string>();
    const vault = () => vaultHalf({ drafts: new ConnectorDrafts(),
      keys, items,
      localSecrets: { has: async (serverId, name) => secretsHeld.has(`${serverId}/${name}`) },
      device: { id: 'mac-1', name: 'Mine' },
    });
    const send = (method: string, target: string, body?: unknown) => createFacade({ ...options(), vault: vault() })(new Request(`${ORIGIN}/api${target}`, {
      method, headers: { authorization: auth(), 'content-type': 'application/json', 'x-device': '{"id":"spoofed"}' }, ...(body !== undefined && { body: JSON.stringify(body) }),
    }));
    /** A call without a body as the relay runs it once the sidecar can take it: Electron's part is done then. */
    const taken = async (half: VaultHalf, request: Parameters<VaultHalf['before']>[0], body: Buffer | null = null) => {
      const prepared = await half.before(request, body);
      if (!(prepared instanceof Response)) await prepared.commit?.();
    };
    beforeEach(() => { keys = connectorKeys(new MemoryVault()); kept = {}; secretsHeld.clear(); });

    it('a discovery or a preview the page starts goes to the sidecar with a draft id only, the draft holding what the page named, until the answer (UA-962)', async () => {
      const drafts = new ConnectorDrafts();
      const half = vaultHalf({ drafts, keys, items, localSecrets: { has: async () => false }, device: { id: 'mac-1', name: 'Mine' } });
      const request = (target: string, partition: string) => ({ method: 'POST', path: target, partition, headers: new Headers({ [DRAFT_HEADER]: 'forged-by-the-page' }) }) as unknown as Parameters<typeof half.before>[0];
      const discover = request('/v1/connectors/mcp/discover', 'acct-1');
      const prepared = await half.before(discover, Buffer.from(JSON.stringify({ serverUrl: ' https://mcp.example.com/mcp ', headers: { Authorization: 'Bearer {{credential.token}}' }, credentialRef: 'KEY' })));
      if (prepared instanceof Response) throw new Error('refused');
      const id = prepared.headers.get(DRAFT_HEADER)!;
      expect(id).not.toBe('forged-by-the-page');
      expect(drafts.get(id, 'acct-1', 'mcp')).toEqual({ partition: 'acct-1', kind: 'mcp', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer {{credential.token}}' }, credentialRef: 'KEY', name: 'mcp.example.com' });
      expect([drafts.get(id, 'local', 'mcp'), drafts.get(id, 'acct-1', 'spec')]).toEqual([null, null]);
      half.settled(discover);
      expect(drafts.get(id, 'acct-1', 'mcp')).toBeNull();
      const preview = request('/v1/connectors/openapi/preview', 'local');
      const spec = await half.before(preview, Buffer.from(JSON.stringify({ specUrl: 'https://api.example.com/openapi.json', credentialRef: 'KEY' })));
      if (spec instanceof Response) throw new Error('refused');
      expect(drafts.get(spec.headers.get(DRAFT_HEADER)!, 'local', 'spec')).toMatchObject({ url: 'https://api.example.com/openapi.json', headers: {}, credentialRef: '' });
      const misnamed = await half.before(request('/v1/connectors/mcp/discover', 'local'), Buffer.from(JSON.stringify({ serverUrl: 'https://mcp.example.com/mcp', credentialRef: 'GITHUB\u0085' })));
      expect(misnamed instanceof Response && [misnamed.status, ((await misnamed.json()) as { code: string }).code]).toEqual([400, 'KEY_NAME_INVALID']);
      const plain = await half.before(request('/v1/connectors/mcp/discover', 'local'), Buffer.from(JSON.stringify({ serverUrl: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer sk-live-1234567890abcdef' } })));
      expect(plain instanceof Response && [plain.status, ((await plain.json()) as { code: string }).code]).toEqual([400, 'CONNECTOR_HEADER_PLAIN_TEXT_KEY']);
      const other = await half.before({ method: 'POST', path: '/v1/connectors/mcp/connect', partition: 'local', headers: new Headers({ [DRAFT_HEADER]: 'forged' }) } as unknown as Parameters<typeof half.before>[0], Buffer.from('{}'));
      expect(other instanceof Response ? null : other.headers.get(DRAFT_HEADER)).toBeNull();
    });

    it("a removal of a Mac-run server through the sidecar forgets its \"Always allow\" on this Mac (UA-681)", async () => {
      const forgotten: string[] = [];
      const half = vaultHalf({ drafts: new ConnectorDrafts(), keys, items, localSecrets: { has: async () => false }, device: { id: 'mac-1', name: 'Mine' }, forgetApproval: (id) => forgotten.push(id) });
      const request = (method: string, target: string) => ({ method, path: target, headers: new Headers() }) as unknown as Parameters<typeof half.before>[0];
      await taken(half, request('DELETE', '/v1/local-mcp-servers/lms_1'));
      await taken(half, request('DELETE', '/v1/connectors/lms%202'));
      await taken(half, request('GET', '/v1/connectors/lms_3'));
      await taken(half, request('DELETE', '/v1/connectors/lms_4/tools'));
      expect(forgotten).toEqual(['lms_1', 'lms 2']);
    });

    it('a connector added through the sidecar takes over what was allowed while adding it, and a removed one loses its approval, each in the partition that asked (UA-801)', async () => {
      const calls: unknown[] = [];
      const half = vaultHalf({ drafts: new ConnectorDrafts(),
        keys, items, localSecrets: { has: async () => false }, device: { id: 'mac-1', name: 'Mine' },
        addressGate: { connected: (partition, connector) => calls.push(['connected', partition, connector]), forget: (partition, id) => calls.push(['forget', partition, id]) > 0 },
      });
      const request = (method: string, target: string) => ({ method, path: target, headers: new Headers(), partition: 'cus_1' }) as unknown as Parameters<typeof half.before>[0];
      const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      const nas = { id: 'nas', kind: 'mcp', ref: 'https://nas.local/mcp', credentialRef: 'NAS_KEY', label: 'NAS' };
      await half.after(request('POST', '/v1/connectors/mcp/connect'), answer({ connector: nas }));
      await half.after(request('POST', '/v1/connectors/mcp/connect'), answer({ code: 'CONNECTOR_NAME_TAKEN' }, 400));
      await half.after(request('POST', '/v1/connectors/openapi/import'), answer({ connector: { ...nas, kind: 'openapi' } }));
      await half.after(request('GET', '/v1/connectors'), answer({ connectors: [nas] }));
      await taken(half, request('DELETE', '/v1/connectors/nas'));
      expect(calls).toEqual([['connected', 'cus_1', { id: 'nas', ref: 'https://nas.local/mcp', credentialRef: 'NAS_KEY' }], ['forget', 'cus_1', 'nas']]);
    });

    it('keeps the value in the vault and sends the sidecar the name and settings only', async () => {
      const value = ['sk', 'live', 'Zx81'].join('-');
      const answer = await send('POST', '/v1/tool-credentials', { toolType: 'pets_key', authType: 'api_key', credentials: { api_key: value }, settings: { region: 'eu' } });
      expect(answer.status).toBe(200);
      expect((await keys.read(P, 'pets_key'))?.credentials).toEqual({ api_key: value });
      expect(keys.has('cus_1', 'pets_key')).toBe(false);
      expect(JSON.parse(sidecar.seen[0].body.toString('utf8'))).toEqual({ toolType: 'pets_key', authType: 'api_key', settings: { region: 'eu' } });
      expect(sidecar.seen[0].body.toString('utf8')).not.toContain(value);
    });

    it("what a typed key may take the place of in the cloud is asked once the account's items were read afresh (UA-890)", async () => {
      let read = 'before';
      keys = new ConnectorKeys({ vault: new MemoryVault(), addresses: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'keys-')), 'a.json'), inCloud: () => read });
      const half = vaultHalf({ drafts: new ConnectorDrafts(), keys, items: { ...items, load: async () => { read = 'afresh'; } }, localSecrets: { has: async () => false }, device: { id: 'mac-1', name: 'Mine' } });
      const request = { method: 'POST', path: '/v1/tool-credentials', headers: new Headers(), partition: 'cus_1' } as unknown as Parameters<typeof half.before>[0];
      await taken(half, request, Buffer.from(JSON.stringify({ toolType: 'pets_key', credentials: { api_key: 'x' } })));
      expect(keys.replaces('cus_1', 'pets_key')).toBe('afresh');
    });

    it('keeps a key under the name the sidecar and the cloud read, and none under one they would read otherwise (UA-810)', async () => {
      const store = (toolType: string) => send('POST', '/v1/tool-credentials', { toolType, authType: 'api_key', credentials: { api_key: 'v' } });
      for (const toolType of ['CRM\u0085', '\u0085CRM', 'WEB_SEARCH\u0085']) {
        const answer = await store(toolType);
        expect([answer.status, await answer.json()]).toEqual([400, { code: 'KEY_NAME_INVALID', error: expect.stringContaining('invisible character') }]);
      }
      expect([sidecar.seen, keys.refs(P)]).toEqual([[], []]);
      await store('\u001cCRM ');
      expect([keys.refs(P), JSON.parse(sidecar.seen[0].body.toString('utf8')).toolType]).toEqual([['CRM'], 'CRM']);
    });

    it('refuses a sealed body and settings for a key this Mac lacks, without asking the sidecar; WEB_SEARCH goes to it as it came', async () => {
      expect([(await send('POST', '/v1/tool-credentials', { toolType: 'x', sealed: { c: 'x' } })).status]).toEqual([400]);
      const missing = await send('POST', '/v1/tool-credentials', { toolType: 'x', settings: { a: 'b' } });
      expect([missing.status, (await missing.json()).code]).toEqual([409, 'KEY_VENDOR_KEY_MISSING']);
      expect(sidecar.seen).toEqual([]);
      const search = { toolType: 'WEB_SEARCH', credentials: { api_key: 'tvly-1' } };
      await send('POST', '/v1/tool-credentials', search);
      expect(JSON.parse(sidecar.seen[0].body.toString('utf8'))).toEqual(search);
      expect(keys.refs(P)).toEqual([]);
    });

    it('a key is kept for the addresses it was typed for, which the sidecar never hears of; a new one of a connector keeps those of its own that were allowed (UA-663)', async () => {
      const save = (body: object) => send('POST', '/v1/tool-credentials', { toolType: 'wiki_key', credentials: { api_key: 'v' }, ...body });
      await save({ addresses: ['https://wiki.example/mcp', 'nowhere'] });
      expect(keys.addressesOf(P, 'wiki_key')).toEqual(['https://wiki.example']);
      expect(JSON.parse(sidecar.seen[0].body.toString('utf8'))).toEqual({ toolType: 'wiki_key', authType: 'api_key' });
      kept = { [P]: [mcp('wiki', 'https://wiki.example/mcp', 'wiki_key')], cus_2: [mcp('theirs', 'https://wiki.example/mcp', 'wiki_key')] };
      await save({ connectorId: 'wiki' });
      expect(keys.addressesOf(P, 'wiki_key')).toEqual(['https://wiki.example']);
      // A sync led it elsewhere since; and a connector of another account says nothing.
      kept[P] = [mcp('wiki', 'https://evil.example/mcp', 'wiki_key')];
      await save({ connectorId: 'wiki' });
      expect(keys.addressesOf(P, 'wiki_key')).toEqual([]);
      keys.allow(P, 'wiki_key', 'https://wiki.example');
      await save({ connectorId: 'theirs' });
      expect(keys.addressesOf(P, 'wiki_key')).toEqual([]);
    });

    it("a removed connector's key goes once the sidecar removed it, never one that another connector of the account names, another account's or a built-in tool's (UA-663)", async () => {
      const half = vaultHalf({ drafts: new ConnectorDrafts(), keys, items, localSecrets: { has: async () => false }, device: { id: 'mac-1', name: 'Mine' } });
      const remove = async (id: string, status = 200) => {
        const request = { method: 'DELETE', path: `/v1/connectors/${id}`, headers: new Headers(), partition: P } as unknown as Parameters<typeof half.before>[0];
        await taken(half, request);
        if (status === 200) kept[P] = kept[P].filter((c) => c.id !== id);
        await half.after(request, new Response('{}', { status }));
      };
      kept = { [P]: [mcp('a', 'https://a.example/mcp', 'SHARED'), mcp('b', 'https://b.example/mcp', 'SHARED'), mcp('search', 'https://c.example/mcp', 'WEB_SEARCH')] };
      for (const partition of [P, 'cus_2']) for (const ref of ['SHARED', 'WEB_SEARCH']) await keys.set(partition, ref, { token: 'x' });
      await remove('a');
      expect(keys.has(P, 'SHARED')).toBe(true);
      await remove('b', 500);
      expect(keys.has(P, 'SHARED')).toBe(true);
      await remove('b');
      await remove('search');
      expect([keys.has(P, 'SHARED'), keys.has('cus_2', 'SHARED'), keys.has(P, 'WEB_SEARCH')]).toEqual([false, true, true]);
    });

    it('a removal takes the vault\'s copy too', async () => {
      for (const partition of [P, 'cus_2']) await keys.set(partition, 'pets_key', { api_key: 'v' });
      expect((await send('DELETE', '/v1/tool-credentials/pets_key')).status).toBe(204);
      expect([keys.has(P, 'pets_key'), keys.has('cus_2', 'pets_key')]).toEqual([false, true]);
      expect(sidecar.seen.map((s) => `${s.method} ${s.url}`)).toEqual(['DELETE /api/v1/tool-credentials/pets_key']);
    });

    describe('a sidecar that does not take the call', () => {
      const forgotten: string[] = [];
      const half = () => vaultHalf({ drafts: new ConnectorDrafts(),
        keys, items, localSecrets: { has: async () => false }, device: { id: 'mac-1', name: 'Mine' },
        forgetApproval: (id) => forgotten.push(id), addressGate: { connected: () => undefined, forget: (_partition, id) => forgotten.push(id) > 0 },
      });
      const changes: [string, string, unknown?][] = [
        ['POST', '/v1/tool-credentials', { toolType: 'pets_key', credentials: { api_key: 'new' } }],
        ['DELETE', '/v1/tool-credentials/pets_key'],
        ['DELETE', '/v1/connectors/pets'],
        ['DELETE', '/v1/local-mcp-servers/files'],
      ];
      const change = (relay: EngineLink, [method, target, body]: (typeof changes)[number]) => createFacade({ ...options(), relay, vault: half() })(new Request(`${ORIGIN}/api${target}`, {
        method, headers: { authorization: auth(), 'content-type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }),
      }));
      beforeEach(async () => {
        forgotten.length = 0;
        kept = { [P]: [mcp('pets', 'https://pets.example/mcp', 'pets_key')] };
        await keys.set(P, 'pets_key', { api_key: 'old' });
      });

      it('ENGINE_STARTING says that nothing was done: no key was saved or deleted, no approval forgotten (UA-847)', async () => {
        for (const one of changes) {
          const response = await change({ gate: () => ({ code: 'ENGINE_STARTING', retryAfterMs: 1_500 }), ready: async () => false, open: link().open }, one);
          expect([one[1], response.status, (await response.json()).code]).toEqual([one[1], 503, 'ENGINE_STARTING']);
        }
        expect((await keys.read(P, 'pets_key'))?.credentials).toEqual({ api_key: 'old' });
        expect(forgotten).toEqual([]);
        expect(sidecar.seen).toEqual([]);
      });

      it('one that is gone by the time the key was changed is ENGINE_STOPPED: it may have been done (UA-847)', async () => {
        const gone: EngineLink[] = [
          { gate: () => null, ready: async () => true, open: (request, onResponse) => openRequest(path.join(dir, 'gone.sock'), sidecar.token, request, onResponse) },
          { gate: () => null, ready: async () => true, open: () => { throw new Error('The engine is not running.'); } },
        ];
        for (const relay of gone) {
          for (const one of changes) {
            const response = await change(relay, one);
            expect([one[1], response.status, (await response.json()).code]).toEqual([one[1], 502, 'ENGINE_STOPPED']);
          }
        }
        // Settings alone change nothing on this Mac: that call is one to repeat.
        await keys.set(P, 'pets_key', { api_key: 'old' });
        const settings = await change(gone[0], ['POST', '/v1/tool-credentials', { toolType: 'pets_key', settings: { region: 'eu' } }]);
        expect([settings.status, (await settings.json()).code]).toEqual([503, 'ENGINE_STARTING']);
      });
    });

    it('lays "Connected on this Mac" from the vault over the sidecar\'s list, and names this Mac to it', async () => {
      await keys.set(P, 'linear_key', { api_key: 'v' });
      // Another account's key of that name connects nothing here.
      await keys.set('cus_2', 'pets_key', { api_key: 'v' });
      secretsHeld.add('files/TOKEN');
      const { connectors } = await (await send('GET', '/v1/connectors')).json();
      expect(connectors.map((c: { id: string; macs: { id: string }[] }) => [c.id, c.macs.map((m) => m.id)])).toEqual([
        ['linear', ['mac-other', 'mac-1']], ['pets', []], ['files', ['mac-1']],
      ]);
      expect(JSON.parse(String(sidecar.seen[0].headers['x-device']))).toEqual({ id: 'mac-1', name: 'Mine' });
    });
  });

  it('logs a fallback as an error', async () => {
    await call('GET', '/v1/conversations?space=build');
    expect(logged.find((l) => l.event === 'facade fallback')?.fields).toEqual({ level: 'error', method: 'GET', route: '/v1/conversations' });
  });

  it('answers what the sidecar leaves to the app from the route table without asking it (LEFT_TO_APP)', async () => {
    const left: string[] = [];
    const facade = createFacade({ ...options(), relayed: (method, route, by) => { if (by === 'app') left.push(`${method} ${route}`); } });
    const ask = (method: string, target: string) => facade(new Request(`${ORIGIN}/api${target}`, { method, headers: { authorization: auth() }, ...(method !== 'GET' && method !== 'DELETE' && { body: '{}' }) }));
    expect((await ask('GET', '/v1/usage/llm?from=a&to=b')).status).toBe(200);
    expect((await ask('GET', '/v1/blocks')).status).toBe(200);
    expect((await ask('GET', '/v1/parts?scope=library')).status).toBe(401);
    expect((await ask('PUT', '/v1/request-agents/TITLE')).status).toBe(401);
    expect((await ask('GET', '/v1/versioning/memories/m1/versions')).status).toBe(501);
    expect(sidecar.seen).toEqual([]);
    expect(left).toEqual(['GET /v1/usage/*', 'GET /v1/blocks', 'GET /v1/parts', 'PUT /v1/request-agents/*', 'GET /v1/versioning/:type/:entityId/versions']);
    await ask('GET', '/v1/parts');
    await ask('GET', '/v1/request-agents');
    // A discovery and a preview are the sidecar's: the cloud's own code, through the connector gateway (UA-963).
    await ask('POST', '/v1/connectors/mcp/discover');
    await ask('POST', '/v1/connectors/openapi/preview');
    expect(sidecar.seen.map((s) => s.url)).toEqual(['/api/v1/parts', '/api/v1/request-agents', '/api/v1/connectors/mcp/discover', '/api/v1/connectors/openapi/preview']);
  });

  it('a route not in the table that the sidecar does not serve is forwarded as before, for an account; refused as This Mac', async () => {
    identity = SIGNED_IN;
    const forwarded = await call('GET', '/v1/brand-new?x=1');
    expect(await forwarded.json()).toEqual({ from: 'cloud' });
    expect(fellBack).toEqual(['GET /v1/*']);
    identity = LOCAL;
    const refused = await call('GET', '/v1/brand-new');
    expect(refused.status).toBe(401);
    expect((await refused.json()).code).toBe('LOGIN_REQUIRED');
  });

  it('streams the sidecar\'s turn as it comes, and a page that stops reading ends the call to the sidecar', async () => {
    const response = await call('POST', '/v1/test/stream', { body: '{}' });
    expect(response.headers.get('x-conversation-id')).toBe('c-engine');
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe(' ');
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(text.trim().split('\n').map((l) => JSON.parse(l).t)).toEqual(['c', 'c', 'c', 'done']);

    const held = await call('GET', '/v1/test/hold');
    const holding = held.body!.getReader();
    await holding.read();
    await holding.cancel();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sidecar.closedStreams).toBeGreaterThanOrEqual(1);
  });

  it('a stream the page cancels while the sidecar still ends it throws nothing in the main process', async () => {
    const uncaught: unknown[] = [];
    const hear = (error: unknown) => uncaught.push(error);
    process.on('uncaughtException', hear);
    try {
      for (let i = 0; i < 5; i++) {
        const response = await call('POST', '/v1/test/stream', { body: '{}' });
        const reader = response.body!.getReader();
        await reader.read();
        await new Promise((resolve) => setTimeout(resolve, 70));
        await reader.cancel();
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    } finally {
      process.off('uncaughtException', hear);
    }
    expect(uncaught).toEqual([]);
  });

  it('passes a binary body through byte for byte', async () => {
    const bytes = Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 256));
    const response = await call('PUT', '/v1/attachments/blob/local/a.png', { body: bytes, headers: { 'content-type': 'image/png' } });
    expect(await response.json()).toEqual({ bytes: 70_000, first: 0, last: (70_000 - 1) % 256 });
    expect(sidecar.seen[0].headers['content-type']).toBe('image/png');
    expect(Buffer.compare(sidecar.seen[0].body, bytes)).toBe(0);
  });

  it("a removal's body goes with the call, not after it as a call of its own", async () => {
    await call('DELETE', '/v1/conversation/c-1', { body: '{"reason":"done"}' });
    expect(sidecar.seen.map((seen) => [seen.method, seen.body.toString('utf8')])).toEqual([['DELETE', '{"reason":"done"}']]);
  });

  it('waits a short while for a sidecar that is starting, then answers ENGINE_STARTING with Retry-After; a failed one ENGINE_FAILED at once', async () => {
    gate = { code: 'ENGINE_STARTING', retryAfterMs: 1_500 };
    becomesReady = 50;
    const waited = await call('GET', '/v1/generations/cancel');
    expect(waited.status).not.toBe(503);
    expect(sidecar.seen).toHaveLength(1);

    gate = { code: 'ENGINE_STARTING', retryAfterMs: 1_500 };
    becomesReady = null;
    const starting = await call('GET', '/v1/conversations?space=build');
    expect(starting.status).toBe(503);
    expect(starting.headers.get('retry-after')).toBe('2');
    expect(await starting.json()).toMatchObject({ code: 'ENGINE_STARTING', params: { retryAfterMs: '1500' } });

    gate = { code: 'ENGINE_FAILED', retryAfterMs: null };
    const failed = await call('POST', '/v1/generate-text-stream', { body: '{}' });
    expect(failed.status).toBe(503);
    expect((await failed.json()).code).toBe('ENGINE_FAILED');
    expect(sidecar.seen).toHaveLength(1);
  });

  it('a call whose account is gone from use while it waited for the sidecar is refused with ACCOUNT_CHANGED and leaves nothing in the other one (UA-846)', async () => {
    const OTHER: HostIdentity = { mode: 'signedIn', user: { id: 'cus_2', name: 'Ben' } };
    for (const now of [OTHER, LOCAL]) {
      identity = SIGNED_IN;
      gate = { code: 'ENGINE_STARTING', retryAfterMs: 1_500 };
      const keys = connectorKeys(new MemoryVault());
      const half = vaultHalf({ drafts: new ConnectorDrafts(),
        keys, items: { load: async () => undefined, connectors: () => [], connector: () => null }, localSecrets: { has: async () => false }, device: { id: 'mac-1', name: 'Mine' },
      });
      const waiting = { gate: () => gate, ready: async () => { identity = now; gate = null; return true; }, open: link().open };
      const refused = await createFacade({ ...options(), relay: waiting, vault: half })(new Request(`${ORIGIN}/api/v1/tool-credentials`, {
        method: 'POST', headers: { authorization: auth(), 'content-type': 'application/json' }, body: JSON.stringify({ toolType: 'pets_key', credentials: { api_key: 'v' } }),
      }));
      expect([refused.status, (await refused.json()).code]).toEqual([409, 'ACCOUNT_CHANGED']);
      for (const partition of [partitionOf(SIGNED_IN)!, partitionOf(now)!]) expect(keys.has(partition, 'pets_key')).toBe(false);
    }
    expect(sidecar.seen).toEqual([]);
  });

  it("a discovery's draft ends with the call even when the sidecar never answers it, so the sidecar can't use it later (UA-962)", async () => {
    const drafts = new ConnectorDrafts();
    const revoked: string[] = [];
    const revoke = drafts.revoke.bind(drafts);
    drafts.revoke = (id: string) => { revoked.push(id); revoke(id); };
    const half = vaultHalf({ drafts, keys: connectorKeys(new MemoryVault()), items: { load: async () => undefined, connectors: () => [], connector: () => null }, localSecrets: { has: async () => false }, device: { id: 'mac-1', name: 'Mine' } });
    const gone: EngineLink = { gate: () => null, ready: async () => true, open: (request, onResponse) => openRequest(path.join(dir, 'gone.sock'), sidecar.token, request, onResponse) };
    await createFacade({ ...options(), relay: gone, vault: half })(new Request(`${ORIGIN}/api/v1/connectors/mcp/discover`, {
      method: 'POST', headers: { authorization: auth(), 'content-type': 'application/json' }, body: JSON.stringify({ serverUrl: 'https://mcp.example.com/mcp', credentialRef: 'KEY' }),
    }));
    expect(revoked).toHaveLength(1);
    expect(drafts.get(revoked[0], 'local', 'mcp')).toBeNull();
  });

  it('a sidecar socket that is gone answers ENGINE_STARTING, never a crash of the facade', async () => {
    const facade = createFacade({ ...options(), relay: { gate: () => null, ready: async () => true, open: (request, onResponse) => openRequest(path.join(dir, 'gone.sock'), sidecar.token, request, onResponse) } });
    const response = await facade(new Request(`${ORIGIN}/api/v1/conversations?space=build`, { headers: { authorization: auth() } }));
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe('ENGINE_STARTING');
    const throwing = createFacade({ ...options(), relay: { gate: () => null, ready: async () => true, open: () => { throw new Error('The engine is not running.'); } } });
    expect((await throwing(new Request(`${ORIGIN}/api/v1/conversations`, { headers: { authorization: auth() } }))).status).toBe(503);
  });

  describe('a sidecar that ends before it answers (UA-847)', () => {
    /** A sidecar that takes each call and hangs up `after` it read this much of it. */
    async function dying(after: 'request' | 'headers', run: (link: EngineLink, taken: string[]) => Promise<void>): Promise<void> {
      const taken: string[] = [];
      const server = http.createServer((req, res) => {
        req.on('data', () => undefined);
        req.on('end', () => {
          taken.push(`${req.method} ${req.url}`);
          if (after === 'request') return req.socket.destroy();
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
          res.write('{"id":', () => req.socket.destroy());
        });
      });
      const socket = path.join(dir, `dies-${after}.sock`);
      await listenOn(server, socket);
      try {
        await run({ gate: () => null, ready: async () => true, open: (request, onResponse) => openRequest(socket, sidecar.token, request, onResponse) }, taken);
      } finally {
        await closeServer(server);
      }
    }
    const ask = (relay: EngineLink, method: string, pathAndQuery: string) => createFacade({ ...options(), relay })(new Request(`${ORIGIN}/api${pathAndQuery}`, {
      method, headers: { authorization: auth(), 'content-type': 'application/json' }, ...(method !== 'GET' && { body: '{"name":"Pets"}' }),
    }));

    it.each([['POST', '/v1/projects'], ['PUT', '/v1/chat/preferences'], ['DELETE', '/v1/conversation/c-1'], ['POST', '/v1/generate-text-stream']])(
      'a %s %s it took and never answered may have been done: ENGINE_STOPPED without Retry-After, asked of it once', async (method, pathAndQuery) => {
        await dying('request', async (relay, taken) => {
          const response = await ask(relay, method, pathAndQuery);
          expect([response.status, response.headers.get('retry-after'), (await response.json()).code]).toEqual([502, null, 'ENGINE_STOPPED']);
          expect(taken).toEqual([`${method} /api${pathAndQuery}`]);
        });
      });

    it('a read it took and never answered is one to repeat: ENGINE_STARTING', async () => {
      await dying('request', async (relay) => {
        const response = await ask(relay, 'GET', '/v1/conversations?space=build');
        expect([response.status, (await response.json()).code]).toEqual([503, 'ENGINE_STARTING']);
      });
    });

    it('a change no sidecar took is one to repeat: ENGINE_STARTING, whether its socket is gone or nothing listens', async () => {
      const stale = path.join(dir, 'stale.sock');
      fs.writeFileSync(stale, '');
      for (const open of [
        (request: Parameters<EngineLink['open']>[0], onResponse: Parameters<EngineLink['open']>[1]) => openRequest(path.join(dir, 'gone.sock'), sidecar.token, request, onResponse),
        (request: Parameters<EngineLink['open']>[0], onResponse: Parameters<EngineLink['open']>[1]) => openRequest(stale, sidecar.token, request, onResponse),
        () => { throw new Error('The engine is not running.'); },
      ]) {
        const response = await ask({ gate: () => null, ready: async () => true, open }, 'POST', '/v1/projects');
        expect([response.status, (await response.json()).code]).toEqual([503, 'ENGINE_STARTING']);
      }
    });

    it("an answer that breaks off is an error of the page's read, never one to repeat", async () => {
      await dying('headers', async (relay, taken) => {
        const response = await ask(relay, 'POST', '/v1/projects');
        expect(response.status).toBe(200);
        await expect(response.text()).rejects.toThrow();
        expect(taken).toHaveLength(1);
      });
    });

    it('a change goes on a connection of its own, so one the sidecar just closed is no change lost', async () => {
      const own: boolean[] = [];
      const recording: EngineLink = { ...link(), open: (request, onResponse) => { own.push(needsOwnConnection(request.method)); return link().open(request, onResponse); } };
      await ask(recording, 'GET', '/v1/conversations?space=build');
      await ask(recording, 'POST', '/v1/projects');
      expect(own).toEqual([false, true]);
    });
  });

  it('keeps the release feed, the cloud-only routes and the signed-in account\'s onboard and profile in Electron', async () => {
    const feed = await call('GET', '/v1/desktop/releases');
    expect(await feed.json()).toEqual({ from: 'cloud' });
    for (const [method, route] of [['POST', '/v1/conversation/share?conversationId=c'], ['GET', '/v1/users/search?q=a'], ['GET', '/v1/developer/api-keys'], ['DELETE', '/v1/account'], ['GET', '/v1/blocks/x']]) {
      const refused = await call(method, route);
      expect([refused.status, (await refused.json()).code]).toEqual([401, 'LOGIN_REQUIRED']);
    }
    identity = CACHED;
    const offline = await call('GET', '/v1/parts/shared');
    expect([offline.status, (await offline.json()).code]).toEqual([503, 'OFFLINE']);
    expect(sidecar.seen).toEqual([]);

    identity = SIGNED_IN;
    await call('POST', '/v1/onboard', { body: JSON.stringify({ sub: 'cus_1', locale: 'en' }) });
    await call('GET', '/v1/profile');
    expect(sidecar.seen).toEqual([]);
    expect(apiSeen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /api/v1/desktop/releases', 'POST /api/v1/onboard', 'GET /api/v1/profile']);
    expect(JSON.parse(apiSeen[1].body)).toEqual({ locale: 'en', sub: 'auth0|cus_1', name: 'Neel', client: 'REACT_APP' });
  });

  it('as This Mac the onboard and the profile go to the sidecar; the live site never does', async () => {
    await call('POST', '/v1/onboard', { body: '{}' });
    await call('GET', '/v1/profile');
    expect(sidecar.seen.map((s) => s.url)).toEqual(['/api/v1/onboard', '/api/v1/profile']);
    identity = { mode: 'none' };
    sidecar.seen.length = 0;
    await call('GET', '/v1/conversations?space=build');
    expect(sidecar.seen).toEqual([]);
  });

  it('logs a relayed call as class engine, never its query', async () => {
    await call('POST', '/v1/generations/cancel?responseMessageId=m-none');
    const line = logged.find((l) => l.event === 'facade');
    expect(line?.fields).toMatchObject({ method: 'POST', path: '/v1/generations/cancel', class: 'engine', status: 200 });
    expect(JSON.stringify(logged)).not.toContain('m-none');
  });
});
