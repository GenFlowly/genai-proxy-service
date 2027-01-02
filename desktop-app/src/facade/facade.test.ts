import http from 'http';
import type { AddressInfo } from 'net';
import { emptyHandlers } from './empties';
import { createFacade, FacadeOptions, onboardBody, toFacadeRequest } from './facade';
import { HandlerRegistry } from './registry';
import { json, ndjson } from './respond';
import { buildRoutes } from './routes';
import { FACADE_CODES, hostToken, HOST_TOKEN_MARKER, HostIdentity, partitionOf, Route } from './types';

const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
const CACHED: HostIdentity = { mode: 'cached', user: { id: 'cus_1', name: 'Neel' } };
const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: { id: 'cus_1', name: 'Neel', email: 'n@example.com' } };
const ORIGIN = 'unbiase-app://app';
// Put together at run time so no token-shaped literal sits in the source.
const TOKEN = ['acc', 'ess', 'tok3n'].join('-');

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A stand-in for our API, recording what reaches it. */
class FakeApi {
  readonly seen: Seen[] = [];
  reply: (seen: Seen, res: http.ServerResponse) => void = (seen, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-conversation-id': 'c-9', 'content-encoding': 'identity' });
    res.end(JSON.stringify({ echoed: seen.url }));
  };
  origin = '';
  private server!: http.Server;

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
        this.seen.push(seen);
        this.reply(seen, res);
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

describe('the facade', () => {
  const api = new FakeApi();
  const defaultReply = api.reply;
  let identity: HostIdentity = LOCAL;
  let token: string | null = TOKEN;
  const log = jest.fn();
  const accountGone = jest.fn();
  // Whose token there is; a test signs somebody else in while a call is on its way.
  let signedInNow = 'cus_1';
  const registry = new HandlerRegistry();
  registry.registerAll(emptyHandlers());
  registry.register('conversations.list', async (request) => json({ conversations: [], partition: request.partition, space: request.query.get('space') }));
  registry.register('conversations.get', async (request) => json({ id: request.query.get('conversationId') }));
  registry.register('generate.stream', async (request) => {
    const body = await request.json<{ prompt: string }>();
    const stream = ndjson({ 'X-Conversation-Id': 'c-local-1' });
    setTimeout(() => {
      stream.write({ t: 'delta', text: `echo ${body?.prompt}` });
      stream.write({ t: 'done', status: 'ok' });
      stream.close();
    }, 5);
    return stream.response;
  });
  const options = (): FacadeOptions => ({
    routes: buildRoutes(),
    registry,
    identity: () => identity,
    token: async (account) => (account === signedInNow ? token : null),
    apiOrigin: api.origin,
    online: () => true,
    reachesCloud: async () => true,
    fetch: (url, init) => fetch(url, init),
    userAgent: 'GenflowlyDesktop/0.2.1 test',
    accountGone,
    log,
  });
  /** What the page sends for the account in use. */
  const auth = () => `Bearer ${hostToken(partitionOf(identity) ?? 'local')}`;
  const call = (method: string, pathAndQuery: string, init: { body?: unknown; headers?: Record<string, string>; routes?: Route[]; engine?: FacadeOptions['engine'] } = {}) =>
    createFacade({ ...options(), ...(init.routes && { routes: init.routes }), ...(init.engine && { engine: init.engine }) })(new Request(`${ORIGIN}/api${pathAndQuery}`, {
      method,
      headers: { authorization: auth(), 'content-type': 'application/json', 'x-trace': 'kept', ...init.headers },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    }));

  beforeAll(() => api.start());
  afterAll(() => api.stop());
  beforeEach(() => {
    api.seen.length = 0;
    identity = LOCAL;
    token = TOKEN;
    signedInNow = 'cus_1';
    log.mockClear();
    accountGone.mockClear();
  });

  describe("a signed-in page's onboard (UA-446)", () => {
    const CLAIMS = { sub: 'auth0|u1', name: 'Neel Example', email: 'n@example.com', picture: 'https://img.example/n.png' };

    it("is forwarded with the account's own claims and client, never the customer id, the page's other fields kept, the reply as it came", async () => {
      identity = SIGNED_IN;
      api.reply = (_seen, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ customerId: 'cus_1', onboardingCompleted: true }));
      };
      try {
        const response = await createFacade({ ...options(), onboardClaims: () => CLAIMS })(new Request(`${ORIGIN}/api/v1/onboard`, {
          method: 'POST',
          headers: { authorization: auth(), 'content-type': 'application/json' },
          body: JSON.stringify({ sub: 'cus_1', id: 'cus_1', customerId: 'cus_1', name: 'Neel', email: 'n@example.com', client: 'REACT_APP', locale: 'en' }),
        }));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ customerId: 'cus_1', onboardingCompleted: true });
        const [seen] = api.seen;
        expect(seen.url).toBe('/api/v1/onboard');
        expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
        const body = JSON.parse(seen.body) as Record<string, unknown>;
        expect(body).toEqual({ ...CLAIMS, client: 'REACT_APP', locale: 'en' });
        expect(body.sub).not.toBe(SIGNED_IN.user.id);
      } finally {
        api.reply = defaultReply;
      }
    });

    it('sends only the client when the account has no ID token, as the app does', () => {
      expect(JSON.parse(onboardBody(JSON.stringify({ sub: 'cus_1', name: 'Neel' }), null))).toEqual({ client: 'REACT_APP' });
      expect(JSON.parse(onboardBody('not json', CLAIMS))).toEqual({ ...CLAIMS, client: 'REACT_APP' });
      expect(JSON.parse(onboardBody(null, CLAIMS))).toEqual({ ...CLAIMS, client: 'REACT_APP' });
    });
  });

  describe('by class and identity', () => {
    it.each<[string, string, HostIdentity, number, string | null]>([
      ['GET', '/v1/conversations?space=build', LOCAL, 200, null],
      ['GET', '/v1/conversations?space=build', CACHED, 200, null],
      ['GET', '/v1/conversations?space=build', SIGNED_IN, 200, null],
      ['GET', '/v1/conversations?space=chat', LOCAL, 200, null],
      ['GET', '/v1/conversations?space=chat', CACHED, 503, FACADE_CODES.OFFLINE],
      ['GET', '/v1/conversations?space=chat', SIGNED_IN, 200, null],
      ['GET', '/v1/conversations/pinned?space=build', LOCAL, 501, FACADE_CODES.NOT_IMPLEMENTED_LOCALLY],
      ['POST', '/v1/attachments', LOCAL, 401, FACADE_CODES.LOGIN_REQUIRED],
      ['POST', '/v1/attachments', CACHED, 503, FACADE_CODES.OFFLINE],
      ['POST', '/v1/attachments', SIGNED_IN, 200, null],
      ['GET', '/v1/desktop/releases', LOCAL, 200, null],
      ['GET', '/v1/desktop/releases', CACHED, 200, null],
      ['GET', '/v1/desktop/releases', SIGNED_IN, 200, null],
      ['GET', '/v1/developer/api-keys', LOCAL, 401, FACADE_CODES.LOGIN_REQUIRED],
      ['GET', '/v1/developer/api-keys', CACHED, 503, FACADE_CODES.OFFLINE],
      ['GET', '/v1/instructions', SIGNED_IN, 200, null],
      ['POST', '/v1/onboard', LOCAL, 200, null],
      ['POST', '/v1/onboard', CACHED, 200, null],
      ['POST', '/v1/onboard', SIGNED_IN, 200, null],
      ['GET', '/v1/profile', LOCAL, 200, null],
      ['GET', '/v1/models?vendors=openai', LOCAL, 200, null],
      ['GET', '/v1/models?vendors=openai', SIGNED_IN, 200, null],
      ['GET', '/v1/unknown/route', { mode: 'none' }, 401, FACADE_CODES.LOGIN_REQUIRED],
    ])('%s %s as %j answers %i %s', async (method, pathAndQuery, who, status, code) => {
      identity = who;
      const response = await call(method, pathAndQuery, { body: method === 'POST' ? {} : undefined });
      expect(response.status).toBe(status);
      if (code) {
        const body = await response.json();
        expect(body.code).toBe(code);
        expect(typeof body.error).toBe('string');
      }
    });

    it('names the feature a refusal is about, in the proxy’s envelope', async () => {
      const refused = await (await call('POST', '/v1/attachments', { body: {} })).json();
      expect(refused).toEqual({ error: 'Sign in to use attachments.', code: 'LOGIN_REQUIRED', params: { feature: 'attachments' } });
      identity = CACHED;
      expect(await (await call('GET', '/v1/developer/api-keys')).json()).toEqual({ error: "Unbiase AI can't be reached right now, and account needs it.", code: 'OFFLINE', params: { feature: 'account' } });
      expect(await (await call('GET', '/v1/conversations/pinned?space=build')).json()).toEqual({ error: "This isn't available on this Mac yet.", code: 'NOT_IMPLEMENTED_LOCALLY', params: { handler: 'conversations.pinned' } });
      expect(api.seen).toHaveLength(0);
    });
  });

  describe('local answers', () => {
    it('gives the handler the path below /api, the query, the identity and its partition', async () => {
      const response = await call('GET', '/v1/conversations?space=build&pageSize=5');
      expect(await response.json()).toEqual({ conversations: [], partition: 'local', space: 'build' });
      identity = SIGNED_IN;
      expect((await (await call('GET', '/v1/conversations?space=build')).json()).partition).toBe('cus_1');
      identity = LOCAL;
      expect(await (await call('GET', '/v1/chat?conversationId=c%201')).json()).toEqual({ id: 'c 1' });
    });

    it('answers the page’s profile and onboarding locally: onboarding done, no consent to ask for', async () => {
      expect(await (await call('POST', '/v1/onboard', { body: { sub: 'x' } })).json()).toMatchObject({
        customerId: 'local', customerName: 'This Mac', onboardingCompleted: true, aiDataConsentRequired: false, aiVendorAPIKeyStatusList: [], vectorDBConfigStatusList: [],
      });
      identity = CACHED;
      expect(await (await call('GET', '/v1/profile')).json()).toEqual({ customerId: 'cus_1', name: 'Neel', isDiscoverable: false });
      expect(await (await call('GET', '/v1/message/usage?conversationId=c&messageId=m')).json()).toMatchObject({ totalTokens: 0, costUsd: 0 });
      expect(await (await call('GET', '/v1/models?vendors=a')).json()).toEqual({ aiVendorModelList: [] });
      expect(await (await call('GET', '/v1/providers')).json()).toEqual({ providers: [] });
      expect(await (await call('GET', '/v1/request-agents')).json()).toEqual({ entries: [] });
      expect(await (await call('GET', '/v1/helpers')).json()).toEqual({ helpers: [] });
      expect(await (await call('GET', '/v1/usage/llm?from=a&to=b')).json()).toEqual({ totalCostUsd: 0, byVendor: [], byModel: [], byDay: [] });
      expect(await (await call('GET', '/v1/blocks')).json()).toEqual([]);
      expect((await call('POST', '/v1/profile/onboarding-completed', { body: {} })).status).toBe(200);
      expect(api.seen).toHaveLength(0);
    });

    it('holds turns and search while the engine starts, 503 ENGINE_STARTING with Retry-After, and ENGINE_FAILED once it can\'t run (UA-605)', async () => {
      const starting = await call('POST', '/v1/generate-text-stream', { body: { prompt: 'hi', conversationId: '' }, engine: () => ({ code: 'ENGINE_STARTING', retryAfterMs: 1500 }) });
      expect(starting.status).toBe(503);
      expect(starting.headers.get('retry-after')).toBe('2');
      expect(await starting.json()).toEqual({ error: 'Starting the engine…', code: FACADE_CODES.ENGINE_STARTING, params: { retryAfterMs: '1500' } });
      const search = await call('GET', '/v1/search?q=x&space=build', { engine: () => ({ code: 'ENGINE_STARTING', retryAfterMs: 1000 }) });
      expect(search.status).toBe(503);
      const failed = await call('POST', '/v1/generate-text-stream', { body: { prompt: 'hi', conversationId: '' }, engine: () => ({ code: 'ENGINE_FAILED', retryAfterMs: null }) });
      expect(failed.status).toBe(503);
      expect(failed.headers.get('retry-after')).toBeNull();
      expect((await failed.json()).code).toBe(FACADE_CODES.ENGINE_FAILED);
      const other = await call('GET', '/v1/conversations?space=build', { engine: () => ({ code: 'ENGINE_STARTING', retryAfterMs: 1000 }) });
      expect(other.status).toBe(200);
      const ready = await call('POST', '/v1/generate-text-stream', { body: { prompt: 'hi', conversationId: '' }, engine: () => null });
      expect(ready.status).toBe(200);
      await ready.text();
    });

    it('streams a handler’s NDJSON frames through, with the conversation id in the headers', async () => {
      const response = await call('POST', '/v1/generate-text-stream', { body: { prompt: 'hi', conversationId: '' } });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/x-ndjson; charset=utf-8');
      expect(response.headers.get('X-Conversation-Id')).toBe('c-local-1');
      const lines = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
      expect(lines).toEqual([{ t: 'delta', text: 'echo hi' }, { t: 'done', status: 'ok' }]);
    });

    it('sends the original request to the server when a local handler answers the FORWARD sentinel, body included; refused as This Mac or cached', async () => {
      const forwarding = new HandlerRegistry();
      forwarding.register('generate.stream', async () => new Response(null, { status: 599, headers: { 'x-facade-forward': '1' } }));
      const routes: Route[] = [{ method: 'POST', pattern: '/v1/generate-text-stream', class: 'local', handlerName: 'generate.stream', feature: 'chat' }];
      const send = (who: HostIdentity) => {
        identity = who;
        return createFacade({ ...options(), registry: forwarding, routes })(new Request(`${ORIGIN}/api/v1/generate-text-stream?x=1`, {
          method: 'POST', headers: { authorization: auth(), 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'hi', agentId: 'srv' }),
        }));
      };
      const local = await send(LOCAL);
      expect(local.status).toBe(401);
      expect(await local.json()).toMatchObject({ code: FACADE_CODES.LOGIN_REQUIRED, params: { feature: 'chat' } });
      const cached = await send(CACHED);
      expect(cached.status).toBe(503);
      expect(await cached.json()).toMatchObject({ code: FACADE_CODES.OFFLINE, params: { feature: 'chat' } });
      expect(api.seen).toHaveLength(0);

      const forwarded = await send(SIGNED_IN);
      expect(forwarded.status).toBe(200);
      expect(await forwarded.json()).toEqual({ echoed: '/api/v1/generate-text-stream?x=1' });
      expect(api.seen).toHaveLength(1);
      expect(api.seen[0]).toMatchObject({ method: 'POST', url: '/api/v1/generate-text-stream?x=1', body: JSON.stringify({ prompt: 'hi', agentId: 'srv' }) });
      expect(api.seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(log).toHaveBeenLastCalledWith('facade', expect.objectContaining({ class: 'forward', status: 200 }));
      identity = LOCAL;
    });

    it('answers 500 in the envelope when a handler throws, without the failure’s text', async () => {
      const broken = new HandlerRegistry();
      broken.register('conversations.list', async () => { throw new Error('the table /Users/x/store.sqlite is locked'); });
      const response = await createFacade({ ...options(), registry: broken })(new Request(`${ORIGIN}/api/v1/conversations?space=build`, { headers: { authorization: auth() } }));
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.code).toBe('INTERNAL_ERROR');
      expect(JSON.stringify(body)).not.toContain('store.sqlite');
      expect(JSON.stringify(log.mock.calls)).not.toContain('store.sqlite');
    });
  });

  describe('forwarding', () => {
    it('keeps the method, path, query, headers and body, and swaps the marker for the real token', async () => {
      identity = SIGNED_IN;
      const response = await call('PUT', '/v1/instruction/i1?x=1&y=two', { body: { title: 'T' }, headers: { 'x-trace': 'kept', 'if-match': '"3"' } });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ echoed: '/api/v1/instruction/i1?x=1&y=two' });
      expect(response.headers.get('x-conversation-id')).toBe('c-9');
      expect(response.headers.get('content-encoding')).toBeNull();
      const [seen] = api.seen;
      expect(seen.method).toBe('PUT');
      expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(seen.headers['content-type']).toBe('application/json');
      expect(seen.headers['x-trace']).toBe('kept');
      expect(seen.headers['if-match']).toBe('"3"');
      expect(seen.headers['user-agent']).toBe('GenflowlyDesktop/0.2.1 test');
      expect(seen.headers.origin).toBeUndefined();
      expect(JSON.parse(seen.body)).toEqual({ title: 'T' });
    });

    it.each<[string, HostIdentity]>([
      ['/v1/desktop/releases', LOCAL],
      ['/v1/desktop/releases', CACHED],
      ['/v1/desktop/releases', SIGNED_IN],
      ['/v1/desktop/releases/download', LOCAL],
      ['/v1/desktop/releases/download', CACHED],
      ['/v1/desktop/releases/download', SIGNED_IN],
      ['/v1/desktop/releases/download?model=granite-embedding&version=1.2.0', LOCAL],
      ['/v1/desktop/releases/download?model=granite-embedding&version=1.2.0', CACHED],
      ['/v1/desktop/releases/download?model=granite-embedding&version=1.2.0', SIGNED_IN],
    ])('sends the public route %s as %j to our API with no Authorization header at all, the query kept (UA-464)', async (pathAndQuery, who) => {
      identity = who;
      const response = await call('GET', pathAndQuery);
      expect(response.status).toBe(200);
      expect(api.seen).toHaveLength(1);
      expect(api.seen[0].url).toBe(`/api${pathAndQuery}`);
      expect(api.seen[0].headers.authorization).toBeUndefined();
      expect(Object.keys(api.seen[0].headers).filter((h) => /auth|cookie|token/i.test(h))).toEqual([]);
      expect(await response.json()).toEqual({ echoed: `/api${pathAndQuery}` });
    });

    it('sends a public route with no token even when the page sends none of its own and the app has one', async () => {
      identity = SIGNED_IN;
      const bare = await createFacade(options())(new Request(`${ORIGIN}/api/v1/desktop/releases`));
      expect(bare.status).toBe(200);
      expect(api.seen[0].headers.authorization).toBeUndefined();
    });

    it('streams a forwarded answer back as it comes, status and headers included', async () => {
      identity = SIGNED_IN;
      api.reply = (_seen, res) => {
        res.writeHead(201, { 'content-type': 'application/x-ndjson', 'x-response-message-id': 'rm-1' });
        res.write('{"t":"delta","text":"a"}\n');
        setTimeout(() => res.end('{"t":"done"}\n'), 10);
      };
      try {
        const response = await call('POST', '/v1/generate-text-stream', { body: { conversationId: 'c-server' } });
        expect(response.status).toBe(201);
        expect(response.headers.get('x-response-message-id')).toBe('rm-1');
        expect(await response.text()).toBe('{"t":"delta","text":"a"}\n{"t":"done"}\n');
      } finally {
        api.reply = (seen, res) => res.end(JSON.stringify({ echoed: seen.url }));
      }
    });

    it("isn't sent with another account's token when that one signed in meanwhile (UA-859)", async () => {
      identity = SIGNED_IN;
      signedInNow = 'cus_2';
      for (const [method, route] of [['DELETE', '/v1/tools/wiki'], ['DELETE', '/v1/account'], ['GET', '/v1/instructions']]) {
        expect([route, (await call(method, route)).status]).toEqual([route, 503]);
      }
      expect(api.seen).toEqual([]);
    });

    it("answers OFFLINE when the server can't be reached, or there is no token to send", async () => {
      identity = SIGNED_IN;
      const unreachable = await createFacade({ ...options(), apiOrigin: 'http://127.0.0.1:9' })(new Request(`${ORIGIN}/api/v1/instructions`, { headers: { authorization: auth() } }));
      expect(unreachable.status).toBe(503);
      expect((await unreachable.json()).code).toBe('OFFLINE');
      token = null;
      const response = await call('GET', '/v1/instructions');
      expect(response.status).toBe(503);
      expect(api.seen).toHaveLength(0);
    });

    it.each([
      ['a change whose connection broke', 'POST', 'net::ERR_CONNECTION_RESET', 502, FACADE_CODES.ANSWER_LOST],
      ['a deletion the network changed under', 'DELETE', 'net::ERR_NETWORK_CHANGED', 502, FACADE_CODES.ANSWER_LOST],
      ['a change that waited too long, sent or not', 'POST', 'net::ERR_CONNECTION_TIMED_OUT', 502, FACADE_CODES.ANSWER_LOST],
      ['a read', 'GET', 'net::ERR_CONNECTION_RESET', 503, FACADE_CODES.OFFLINE],
      // Chromium may have sent it before, and says how its last try failed.
      ['a change whose network was gone at the last try', 'POST', 'net::ERR_INTERNET_DISCONNECTED', 502, FACADE_CODES.ANSWER_LOST],
    ])('says what became of %s (UA-851)', async (_what, method, reason, status, code) => {
      identity = SIGNED_IN;
      const cut = createFacade({ ...options(), fetch: async () => { throw new Error(reason); } });
      const response = await cut(new Request(`${ORIGIN}/api/v1/instructions`, { method, headers: { authorization: auth() } }));
      expect([response.status, (await response.json()).code]).toEqual([status, code]);
    });

    it("a change doesn't go out while this Mac has no way to our API, and is OFFLINE; a read asks first whether our cloud answers", async () => {
      identity = SIGNED_IN;
      const cut = createFacade({ ...options(), online: () => false });
      const send = async (method: string) => (await cut(new Request(`${ORIGIN}/api/v1/instructions`, { method, headers: { authorization: auth() } }))).status;
      expect([await send('POST'), await send('DELETE'), api.seen.length, await send('GET'), api.seen.length]).toEqual([503, 503, 0, 200, 1]);
    });

    it('a read is OFFLINE at once, and never sent, while our cloud is out of reach (UA-670)', async () => {
      identity = SIGNED_IN;
      const cut = createFacade({ ...options(), reachesCloud: async () => false, fetch: () => new Promise(() => undefined) });
      const response = await cut(new Request(`${ORIGIN}/api/v1/instructions`, { headers: { authorization: auth() } }));
      expect([response.status, (await response.json()).code]).toEqual([503, FACADE_CODES.OFFLINE]);
    });

    it('a read that waited to hear whether our cloud answers is refused once somebody else is in use', async () => {
      identity = SIGNED_IN;
      const cut = createFacade({ ...options(), reachesCloud: async () => { identity = LOCAL; return true; } });
      const response = await cut(new Request(`${ORIGIN}/api/v1/instructions`, { headers: { authorization: auth() } }));
      expect([(await response.json()).code, api.seen.length]).toEqual([FACADE_CODES.ACCOUNT_CHANGED, 0]);
    });

    it('tells the identity service when the server says the account is gone, on the account routes only', async () => {
      identity = SIGNED_IN;
      const gone = (status: number, body?: unknown) => { api.reply = (_seen, res) => res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? '' : JSON.stringify(body)); };
      try {
        // A route that isn't there says nothing about the account (UA-663).
        for (const [status, body] of [[404], [410], [404, { code: 'NOT_FOUND' }], [404, 'ACCOUNT_PROFILE_NOT_FOUND'], [500, { code: 'ACCOUNT_PROFILE_NOT_FOUND' }]] as [number, unknown?][]) {
          gone(status, body);
          expect((await call('GET', '/v1/profile')).status).toBe(status);
          await call('POST', '/v1/onboard', { body: {} });
        }
        expect(accountGone).not.toHaveBeenCalled();
        gone(404, { code: 'ACCOUNT_PROFILE_NOT_FOUND', params: {} });
        await call('GET', '/v1/instructions');
        expect(accountGone).not.toHaveBeenCalled();
        const answer = await call('GET', '/v1/profile');
        // The page still gets the answer, whole.
        expect([answer.status, await answer.json()]).toEqual([404, { code: 'ACCOUNT_PROFILE_NOT_FOUND', params: {} }]);
        expect(accountGone).toHaveBeenCalledTimes(1);
        await call('POST', '/v1/onboard', { body: {} });
        expect(accountGone).toHaveBeenCalledTimes(2);
        expect(accountGone).toHaveBeenLastCalledWith('cus_1');
      } finally {
        api.reply = (seen, res) => res.end(JSON.stringify({ echoed: seen.url }));
      }
    });
  });

  describe('the account a call was made for (UA-846)', () => {
    const OTHER: HostIdentity = { mode: 'signedIn', user: { id: 'cus_2', name: 'Ben' } };
    const CHANGES: [string, string, unknown][] = [
      ['POST', '/v1/generate-text-stream', { prompt: 'hi', conversationId: '' }],
      ['POST', '/v1/project', { name: 'Site' }],
      ['DELETE', '/v1/conversation/c1', undefined],
      ['POST', '/v1/memories', { content: 'Likes tea' }],
      ['DELETE', '/v1/developer/api-keys/k1', undefined],
      ['POST', '/v1/onboard', { locale: 'en' }],
    ];
    const answered = jest.fn();
    /** Every local handler answers, and says whose partition it was asked for. */
    const everywhere = new HandlerRegistry();
    everywhere.registerAll(Object.fromEntries(buildRoutes().flatMap((route) => (route.handlerName ? [[route.handlerName, async (request: { partition: string }) => { answered(request.partition); return json({}); }]] : []))));
    const send = (who: HostIdentity, authorization: string | null, method: string, path: string, body?: unknown, extra: Partial<FacadeOptions> = {}) => {
      identity = who;
      return createFacade({ ...options(), registry: everywhere, ...extra })(new Request(`${ORIGIN}/api${path}`, {
        method, headers: { 'content-type': 'application/json', ...(authorization !== null && { authorization }) }, ...(body !== undefined && { body: JSON.stringify(body) }),
      }));
    };
    const named = (account: string) => `Bearer ${hostToken(account)}`;
    beforeEach(() => answered.mockClear());

    it.each([
      ['a switch', 'cus_1', OTHER], ['a sign-out', 'cus_1', LOCAL], ['a sign-in', 'local', SIGNED_IN], ['the start of the app, before it knows', 'cus_1', { mode: 'none' } as HostIdentity],
    ])('after %s every call of the account before is refused with ACCOUNT_CHANGED, at each try: no handler runs and nothing reaches our API', async (_what, account, now) => {
      for (const [method, path, body] of CHANGES) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await send(now, named(account), method, path, body);
          expect([method, path, response.status, (await response.json()).code]).toEqual([method, path, 409, FACADE_CODES.ACCOUNT_CHANGED]);
        }
      }
      expect((await send(now, named(account), 'GET', '/v1/conversations?space=chat')).status).toBe(409);
      expect(answered).not.toHaveBeenCalled();
      expect(api.seen).toEqual([]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(account === 'local' ? hostToken('local') : account);
    });

    it('the account in use is answered: This Mac without an account, remembered while offline, and signed in again under the same id', async () => {
      for (const [who, account] of [[LOCAL, 'local'], [CACHED, 'cus_1'], [SIGNED_IN, 'cus_1'], [{ mode: 'none' }, 'local']] as [HostIdentity, string][]) {
        expect((await send(who, named(account), 'POST', '/v1/project', { name: 'Site' })).status).toBe(200);
        expect(answered).toHaveBeenLastCalledWith(account);
      }
    });

    it('the name is only compared: it never chooses whose data is read, however it is written', async () => {
      for (const forged of ['cus_2', 'local ', 'LOCAL', '', 'cus_1/../cus_2']) {
        expect([forged, (await send(SIGNED_IN, named(forged), 'GET', '/v1/conversations?space=chat')).status]).toEqual([forged, 409]);
      }
      expect(answered).not.toHaveBeenCalled();
    });

    it('a call that says no account is refused, and so is one with the marker alone or something else in its place', async () => {
      for (const authorization of [null, `Bearer ${HOST_TOKEN_MARKER}`, HOST_TOKEN_MARKER, hostToken('cus_1'), 'Bearer something-else', 'Bearer ']) {
        for (const [method, path, body] of CHANGES) {
          const response = await send(SIGNED_IN, authorization, method, path, body);
          expect([authorization, path, response.status, (await response.json()).code]).toEqual([authorization, path, 400, 'INVALID_AUTHORIZATION']);
        }
      }
      expect(answered).not.toHaveBeenCalled();
      expect(api.seen).toEqual([]);
    });

    it("only an attachment's bytes are read without a name, as an image asks for them; a write there needs one", async () => {
      const content = '/v1/attachments/0a0a0a0a-0a0a-0a0a-0a0a-0a0a0a0a0a0a/content';
      expect((await send(SIGNED_IN, null, 'GET', content)).status).toBe(200);
      expect((await send(SIGNED_IN, 'Bearer something-else', 'GET', content)).status).toBe(400);
      expect((await send(SIGNED_IN, null, 'GET', '/v1/attachments/url?attachmentId=a')).status).toBe(400);
      expect((await send(SIGNED_IN, null, 'PUT', content, {})).status).toBe(400);
      expect((await send(OTHER, named('cus_1'), 'GET', content)).status).toBe(409);
      expect((await send(OTHER, named('cus_1'), 'PUT', content, {})).status).toBe(409);
    });

    it("somebody else signed in while the token was fetched: nothing goes out, with neither account's token", async () => {
      const asked: string[] = [];
      for (const [method, path, body] of CHANGES.slice(3)) {
        const response = await send(SIGNED_IN, named('cus_1'), method, path, body, {
          token: async (account) => { asked.push(account); identity = OTHER; return TOKEN; },
          onboardClaims: () => ({ sub: 'auth0|ben' }),
        });
        expect([path, response.status, (await response.json()).code]).toEqual([path, 409, FACADE_CODES.ACCOUNT_CHANGED]);
      }
      expect(asked).toEqual(['cus_1', 'cus_1', 'cus_1']);
      expect(api.seen).toEqual([]);
    });
  });

  describe('the log', () => {
    it('records method, path, class, identity, status and duration, never a header or a body', async () => {
      identity = SIGNED_IN;
      await call('PUT', '/v1/instruction/i1?q=secret%20search', { body: { title: 'the body text' }, headers: { 'x-trace': 'header-value' } });
      await call('GET', '/v1/conversations?space=build');
      const lines = log.mock.calls.map(([event, fields]) => ({ event, ...fields }));
      expect(lines).toEqual([
        { event: 'facade', method: 'PUT', path: '/v1/instruction/i1', class: 'forward', identity: 'signedIn', status: 200, ms: expect.any(Number) },
        { event: 'facade', method: 'GET', path: '/v1/conversations', class: 'local', identity: 'signedIn', status: 200, ms: expect.any(Number) },
      ]);
      const text = JSON.stringify(log.mock.calls);
      for (const forbidden of [TOKEN, HOST_TOKEN_MARKER, 'header-value', 'the body text', 'secret', 'x-trace', 'authorization']) expect(text).not.toContain(forbidden);
    });
  });

  describe('toFacadeRequest', () => {
    it('takes the path below /api, parses the body once, and gives the partition', async () => {
      const raw = new Request(`${ORIGIN}/api/v1/project?x=1`, { method: 'POST', body: '{"name":"Site"}' });
      const request = toFacadeRequest(raw, SIGNED_IN);
      expect(request.path).toBe('/v1/project');
      expect(request.query.get('x')).toBe('1');
      expect(request.partition).toBe('cus_1');
      expect(await request.json()).toEqual({ name: 'Site' });
      expect(await request.text()).toBe('{"name":"Site"}');
      expect(await request.body()).toBe('{"name":"Site"}');
      const bad = toFacadeRequest(new Request(`${ORIGIN}/api/v1/project`, { method: 'POST', body: 'not json' }), LOCAL);
      expect(await bad.json()).toBeNull();
      expect(await bad.text()).toBe('not json');
      const get = toFacadeRequest(new Request(`${ORIGIN}/api`), { mode: 'none' });
      expect(get.path).toBe('/');
      expect(get.partition).toBe('local');
      expect(await get.body()).toBeNull();
    });
  });
});

describe('HandlerRegistry', () => {
  it('registers each name once and lists them sorted', () => {
    const registry = new HandlerRegistry();
    const handler = async () => json({});
    registry.registerAll({ 'b.two': handler, 'a.one': handler });
    expect(registry.names()).toEqual(['a.one', 'b.two']);
    expect(registry.has('a.one')).toBe(true);
    expect(registry.get('c.none')).toBeUndefined();
    expect(() => registry.register('a.one', handler)).toThrow('already registered');
  });
});
