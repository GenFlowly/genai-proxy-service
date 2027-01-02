import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { codexArgs } from '../../src/adapters/codex';
import { systemPromptArgs } from '../../src/adapters/claude-code';
import { createFacade } from '../../src/facade/facade';
import { serverGet } from '../../src/facade/forward';
import { blocksOf, frozenOf, renderBlocks } from '../../src/facade/instructionRenderer';
import { HandlerRegistry } from '../../src/facade/registry';
import { buildRoutes } from '../../src/facade/routes';
import { hostToken, HostIdentity, Route } from '../../src/facade/types';
import { knownIdsFrom, wireBuildHandlers } from '../../src/facade/wiring';
import { CONTENT_SECURITY_POLICY } from '../../src/main/appScheme';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { appSchemeRequestAllowed, SchemeRequestDetails } from '../../src/main/security';
import { BuildStore } from '../../src/store/buildStore';
import { plant, scan } from '../helpers/secretScan';
import { harness, Harness, synced, USER } from '../sync/harness';

/*
 * Security probes of the Instructions page on the Mac (UA-550, probe 10), the delta on the
 * offline-first review: the facade logs no instruction or part text; the sync body carries no
 * token; the renderer never evaluates what it is given, and the CLI gets it as data; the page's
 * policy, the scheme guard and the public routes are as they were, and the one new call the Mac
 * makes itself goes to the API origin alone.
 */

const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: USER };

describe('the facade logs no instruction or part text (probe 10)', () => {
  let dir: string;
  let store: BuildStore;
  afterEach(() => {
    store?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a whole instruction and part flow, refusals included, logs method, path, class and status alone', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instr-probe-'));
    store = new BuildStore(path.join(dir, 'index.sqlite'));
    const typed = plant('typed');
    const registry = new HandlerRegistry();
    wireBuildHandlers(registry, store);
    const log = jest.fn();
    const fetch = jest.fn(async () => new Response('{}'));
    const facade = createFacade({ routes: buildRoutes(knownIdsFrom(store)), registry, identity: () => LOCAL, token: async () => null, apiOrigin: 'https://api.example.test', online: () => true, reachesCloud: async () => true, fetch, log });
    const api = async (method: string, apiPath: string, body?: unknown) => {
      const response = await facade(new Request(`${APP_SCHEME_ORIGIN}/api/v1${apiPath}`, {
        method, headers: { authorization: `Bearer ${hostToken('local')}`, 'content-type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }),
      }));
      const text = await response.text();
      return { status: response.status, text, body: text ? JSON.parse(text) : null };
    };

    const part = await api('POST', '/part', { name: `Keys ${typed.key}`, text: `Deploy with ${typed.token}` });
    expect(part.status).toBe(200);
    const blocks = [{ type: 'text', text: `The vault password is ${typed.password}` }, { type: 'part', partId: part.body.id, version: null }];
    const draft = await api('POST', '/instruction/draft', { name: `Ops ${typed.key}`, blocks });
    const id = draft.body.id as string;
    const current = await api('GET', `/versioning/instructions/${id}/draft`);
    expect((await api('POST', `/versioning/instructions/${id}/commit`, { rev: current.body.draft.rev, message: `Commit ${typed.token}` })).status).toBe(200);
    const v1 = await api('GET', `/instruction/version?instructionId=${id}&version=1`);
    expect(v1.text).toContain(typed.password);
    expect(v1.text).toContain(typed.token);
    const partDraft = await api('PUT', `/versioning/parts/${part.body.id}/draft`, { baseVersion: 1, rev: null, snapshot: { name: `Keys ${typed.key}`, text: `Rotated ${typed.token}` } });
    expect((await api('POST', `/versioning/parts/${part.body.id}/commit`, { rev: partDraft.body.draft.rev })).status).toBe(200);
    for (const read of ['/instructions', '/instructions/recent', '/parts?scope=mine', `/parts/${part.body.id}`, `/parts/${part.body.id}/followers`, `/instruction/${id}/usage`, `/versioning/instructions/${id}/versions`]) {
      expect((await api('GET', read)).status).toBe(200);
    }
    // Refusals carry a code and ids, never the text that was refused. A draft is kept as written, as the proxy keeps it; its commit is refused.
    const twice = await api('POST', '/instruction/draft', { name: `Dup ${typed.key}`, blocks: [{ type: 'text', text: typed.password }, { type: 'part', partId: part.body.id, version: null }, { type: 'part', partId: part.body.id, version: null }] });
    expect(twice.status).toBe(200);
    const twiceDraft = await api('GET', `/versioning/instructions/${twice.body.id}/draft`);
    const refused = [
      await api('POST', '/part', { name: `Blank ${typed.key}`, text: '   ' }),
      await api('POST', `/versioning/instructions/${twice.body.id}/commit`, { rev: twiceDraft.body.draft.rev }),
      await api('DELETE', `/part/${part.body.id}`),
    ];
    expect(refused[1].body).toMatchObject({ code: 'INSTRUCTION_PART_DUPLICATE' });
    expect(refused.map((r) => r.status >= 400)).toEqual([true, true, true]);
    expect((await api('DELETE', `/instruction/${id}`)).status).toBe(200);

    expect(fetch).not.toHaveBeenCalled();
    const lines = JSON.stringify(log.mock.calls);
    expect(scan(typed, { captures: { 'facade log': lines } })).toEqual([]);
    expect(lines).not.toContain('Deploy with');
    expect(lines).not.toContain('vault password');
    expect(log).toHaveBeenCalledWith('facade', expect.objectContaining({ method: 'POST', path: '/v1/part', class: 'local' }));
    for (const [, fields] of log.mock.calls as [string, Record<string, unknown>][]) {
      expect(Object.keys(fields ?? {}).every((key) => ['method', 'path', 'class', 'identity', 'status', 'ms', 'reason'].includes(key))).toBe(true);
    }
  });
});

describe('the sync body carries no token (probe 10)', () => {
  let h: Harness;
  afterEach(() => h?.cleanup());

  it('parts, instructions and the messages that name them go in the body; the token only in the Authorization header, never in a body or a URL', async () => {
    h = await harness({ identity: SIGNED_IN });
    const bearer = plant('bearer');
    const typed = plant('typed');
    h.identity.token = async () => bearer.token;
    const raw: { authorization: string | undefined; query: string; body: string }[] = [];
    const respond = h.server.respond.bind(h.server);
    h.server.respond = (request) => {
      raw.push({ authorization: request.headers.authorization, query: request.query.toString(), body: request.body });
      return respond(request);
    };
    h.store.putPart(USER.id, { id: '5f6a7b8c-9d0e-4f1a-8b2c-3d4e5f6a7b8c', origin: 'local', role: 'OWNER', version: 1, pendingSync: true, snapshot: { name: 'Keys', text: `Deploy with ${typed.token}` } });
    h.store.putInstruction(USER.id, {
      id: '6a7b8c9d-0e1f-4a2b-9c3d-4e5f6a7b8c9d', origin: 'local', role: 'OWNER', version: 1, pendingSync: true,
      snapshot: { name: 'Ops', instruction: `Use ${typed.password}\n\nDeploy with ${typed.token}`, blocks: [{ type: 'text', text: `Use ${typed.password}` }, { type: 'part', partId: '5f6a7b8c-9d0e-4f1a-8b2c-3d4e5f6a7b8c', version: null }], frozen: {} },
    });
    const conversation = h.store.createConversation(USER.id, { title: 'With the instruction' });
    h.store.appendMessage(USER.id, { conversationId: conversation.id, role: 'user', content: `About ${typed.key}`, instructionId: '6a7b8c9d-0e1f-4a2b-9c3d-4e5f6a7b8c9d', instructionVersion: '1' });

    h.engine.start();
    await synced(h);
    expect(h.server.instructions.size).toBe(1);
    expect(raw.length).toBeGreaterThan(1);
    expect(raw.every((request) => request.authorization === `Bearer ${bearer.token}`)).toBe(true);
    const captures = Object.fromEntries(raw.flatMap((request, i) => [[`request ${i + 1} body`, request.body], [`request ${i + 1} query`, request.query]]));
    expect(scan(bearer, { captures })).toEqual([]);
    expect([...new Set(scan(typed, { captures }).map((hit) => hit.kind))].sort()).toEqual(['key', 'password', 'token']);
    expect(scan([bearer, typed], { captures: { 'engine log': JSON.stringify(h.log.mock.calls) } })).toEqual([]);
  });
});

describe('the renderer never evaluates text, and the CLI gets it as data (probe 10)', () => {
  const HOSTILE = [
    '${globalThis.__probe10 = 1}',
    '{{constructor.constructor("globalThis.__probe10 = 2")()}}',
    '<script>globalThis.__probe10 = 3</script>',
    '$(touch /tmp/probe10) `rm -rf ~` && echo; exit 1',
    '%s %d %j %% \\u0000 \\n',
    '[[part:PRT-00000000-0000-4000-8000-000000000000]] {"type":"part","partId":"x"}',
  ];

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__probe10;
  });

  it('renders text, part text and frozen text as the literal strings they are, and touches nothing', () => {
    for (const text of HOSTILE) {
      expect(renderBlocks([{ type: 'text', text }])).toBe(text);
      expect(renderBlocks([{ type: 'text', text: ` ${text} ` }, { type: 'part', partId: 'p', version: null }], {}, () => text)).toBe(`${text.trim()}\n\n${text.trim()}`);
      expect(renderBlocks([{ type: 'part', partId: 'f', version: 1 }, { type: 'text', text: 'end' }], { f: { name: text, version: 1, text } })).toBe(`${text.trim()}\n\nend`);
    }
    expect((globalThis as Record<string, unknown>).__probe10).toBeUndefined();
    expect(fs.existsSync('/tmp/probe10')).toBe(false);
  });

  it('an id that names a prototype is a plain key, as in the proxy\'s map: nothing reaches Object.prototype', () => {
    const frozen = frozenOf(JSON.parse('{"__proto__": {"name": "P", "version": 1, "text": "From the proto key"}, "constructor": {"name": "C", "version": 1, "text": "From constructor"}}'));
    expect(Object.keys(frozen).sort()).toEqual(['__proto__', 'constructor']);
    expect(renderBlocks([{ type: 'part', partId: '__proto__', version: 1 }, { type: 'part', partId: 'constructor', version: 1 }, { type: 'part', partId: 'toString', version: 1 }], frozen))
      .toBe('From the proto key\n\nFrom constructor');
    expect(({} as Record<string, unknown>).text).toBeUndefined();
    expect(blocksOf([{ type: 'part', partId: '__proto__', version: null }])).toEqual([{ type: 'part', partId: '__proto__', version: null }]);
    expect(blocksOf([{ type: 'script', text: 'x' }])).toBeNull();
  });

  it('nothing in the renderer can run code: no eval, no Function, no vm, no child process, no dynamic import', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'facade', 'instructionRenderer.ts'), 'utf8');
    for (const pattern of [/\beval\s*\(/, /\bnew\s+Function\b/, /\bFunction\s*\(/, /\bvm\b/, /child_process/, /\bimport\s*\(/, /\brequire\s*\(/, /\bsetTimeout\s*\(\s*['"`]/]) {
      expect(source).not.toMatch(pattern);
    }
  });

  it('the CLI gets the rendered text as one quoted setting (Codex) or a file (Claude Code), started without a shell', () => {
    const run = fs.mkdtempSync(path.join(os.tmpdir(), 'instr-probe-run-'));
    try {
      const text = HOSTILE.join('\n\n');
      const instructions = { dir: run, file: path.join(run, 'instructions.md'), text };
      const args = codexArgs({ prompt: 'p', folder: '/tmp', level: 'read', instructions }, '/Users/someone');
      const holding = args.filter((arg) => arg.includes('globalThis.__probe10'));
      expect(holding).toHaveLength(1);
      expect(holding[0].startsWith('developer_instructions=')).toBe(true);
      expect(JSON.parse(holding[0].slice('developer_instructions='.length))).toContain(text);

      const claude = systemPromptArgs({ prompt: 'p', folder: '/tmp', level: 'read', instructions });
      expect(claude).toEqual(['--append-system-prompt-file', path.join(run, 'claude-code.system.md')]);
      expect(fs.readFileSync(claude[1], 'utf8')).toContain(text);
      expect((fs.statSync(claude[1]).mode & 0o777).toString(8)).toBe('600');

      const cliProcess = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'adapters', 'cliProcess.ts'), 'utf8');
      expect(cliProcess).toMatch(/spawn\(file, args, \{/);
      expect(cliProcess).not.toMatch(/shell\s*:/);
      expect((globalThis as Record<string, unknown>).__probe10).toBeUndefined();
    } finally {
      fs.rmSync(run, { recursive: true, force: true });
    }
  });
});

describe('the page policy, the scheme guard and the public routes are as they were (probe 10)', () => {
  it("connect-src is 'self' and the attachments bucket alone, and the policy is pinned to the character", () => {
    expect(CONTENT_SECURITY_POLICY).toBe([
      "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "connect-src 'self' https://*.s3.amazonaws.com", "img-src 'self' data: blob: https:", "font-src 'self' data:",
      "media-src 'self' data: blob:", "worker-src 'self' blob:", "manifest-src 'self'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
    ].join('; '));
  });

  it('the instruction, part and versioning routes are refused from another window, a frame or another origin, like every route', () => {
    const MAIN = 7;
    const origins = [APP_SCHEME_ORIGIN];
    const top = (url: string) => ({ url, parent: null });
    for (const apiPath of ['/api/v1/instructions', '/api/v1/instruction/draft', '/api/v1/part', '/api/v1/parts/x/followers', '/api/v1/versioning/instructions/x/commit']) {
      const details = (over: Partial<SchemeRequestDetails>): SchemeRequestDetails => ({ url: `${APP_SCHEME_ORIGIN}${apiPath}`, resourceType: 'xhr', webContentsId: MAIN, frame: top(`${APP_SCHEME_ORIGIN}/instructions`), ...over });
      expect(appSchemeRequestAllowed(details({}), MAIN, origins)).toBe(true);
      expect(appSchemeRequestAllowed(details({ webContentsId: MAIN + 1 }), MAIN, origins)).toBe(false);
      expect(appSchemeRequestAllowed(details({ frame: { url: `${APP_SCHEME_ORIGIN}/instructions`, parent: {} } }), MAIN, origins)).toBe(false);
      expect(appSchemeRequestAllowed(details({ frame: top('https://evil.example/instructions') }), MAIN, origins)).toBe(false);
      expect(appSchemeRequestAllowed(details({ webContentsId: undefined, frame: null }), MAIN, origins)).toBe(false);
    }
  });

  it('adds no public route: the release feed and its download stay the only routes with no account behind them', () => {
    const routes: Route[] = buildRoutes();
    expect(routes.filter((route) => route.class === 'public').map((route) => `${route.method} ${route.pattern}`)).toEqual(['GET /v1/desktop/releases', 'GET /v1/desktop/releases/download']);
    const ours = routes.filter((route) => /^\/v1\/(instruction|part|versioning)/.test(route.pattern));
    expect(ours.length).toBeGreaterThan(20);
    expect(ours.every((route) => route.class === 'local' || route.class === 'forward')).toBe(true);
  });

  it("the Mac's own GET for an instruction it lacks goes to the API origin alone, with the token, follows no redirect, and with no token sends nothing", async () => {
    const token = plant('bearer').token;
    const seen: { url: string; authorization: string | undefined; to: string }[] = [];
    const listen = (name: string, handler: http.RequestListener) => new Promise<{ url: string; server: http.Server }>((resolve) => {
      const server = http.createServer((req, res) => {
        seen.push({ url: req.url ?? '', authorization: req.headers.authorization, to: name });
        handler(req, res);
      });
      server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server }));
    });
    const elsewhere = await listen('elsewhere', (_req, res) => res.end('{}'));
    const api = await listen('api', (req, res) => {
      res.statusCode = 307;
      res.setHeader('location', `${elsewhere.url}${req.url}`);
      res.end();
    });
    try {
      const get = serverGet({ apiOrigin: api.url, fetch: (url, init) => fetch(url, init), userAgent: 'GenflowlyDesktop/0.0.0 runner/r', token: async () => token });
      const answer = await get('cus_1', '/v1/instruction/version?instructionId=INS-1&version=2');
      expect(answer?.status).toBe(307);
      expect(seen).toEqual([{ url: '/api/v1/instruction/version?instructionId=INS-1&version=2', authorization: `Bearer ${token}`, to: 'api' }]);
      const none = serverGet({ apiOrigin: api.url, fetch: (url, init) => fetch(url, init), userAgent: 'GenflowlyDesktop/0.0.0 runner/r', token: async () => null });
      expect(await none('cus_1', '/v1/instruction/version?instructionId=INS-1&version=2')).toBeNull();
      expect(seen).toHaveLength(1);
    } finally {
      api.server.close();
      elsewhere.server.close();
    }
  });
});
