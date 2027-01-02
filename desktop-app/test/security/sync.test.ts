import http from 'http';
import { AddressInfo } from 'net';
import { createFacade } from '../../src/facade/facade';
import { HandlerRegistry } from '../../src/facade/registry';
import { buildRoutes } from '../../src/facade/routes';
import { hostToken } from '../../src/facade/types';
import { knownIdsFrom, wireBuildHandlers } from '../../src/facade/wiring';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { mcpSecrets, MemoryVault } from '../../src/runner/secrets';
import { connectorKeys } from '../helpers/connectorKeys';
import { SYNC_PATH, SyncClient } from '../../src/sync/syncClient';
import { buildHandlers } from '../../src/facade/handlers';
import { call } from '../facade/handlers/fakeRequest';
import { plant, scan } from '../helpers/secretScan';
import { Harness, harness, synced, USER } from '../sync/harness';

/*
 * Security probes of the sync (UA-465, probe 6): a token-like string typed into a conversation is
 * pushed as content, with nothing of it in the facade's or the engine's log; a push holds no field
 * outside the schema; the dialog's secrets never leave; and the token goes to the API origin alone.
 */

const P = USER.id;
const SIGNED_IN = { mode: 'signedIn' as const, user: USER };
const SERVER = `lms_${'d'.repeat(32)}`;

/** The push body's schema (syncClient.ts PushBody): the keys each row may carry. */
const PUSH_SCHEMA: Record<string, readonly string[]> = {
  parts: ['id', 'updatedAt', 'name', 'snapshot'],
  instructions: ['id', 'updatedAt', 'name', 'snapshot'],
  agents: ['id', 'updatedAt', 'spec', 'format'],
  projects: ['id', 'name', 'createdAt', 'updatedAt'],
  conversations: ['id', 'title', 'projectId', 'lastReadAt', 'agentId', 'client', 'createdAt', 'updatedAt'],
  pins: ['id', 'pinnedAt', 'updatedAt'],
  messages: ['id', 'conversationId', 'role', 'text', 'previousMessageId', 'createdAt', 'aiConfig', 'activityJson', 'instructionId', 'instructionVersion'],
  tombstones: ['table', 'id', 'deletedAt'],
  jobs: ['record', 'events', 'diffChunks'],
  connectors: ['id', 'kind', 'label', 'ref', 'credentialRef', 'headers', 'tools', 'operations', 'updatedAt'],
  localMcpServers: ['id', 'name', 'command', 'args', 'secretNames', 'tools', 'toolsReportedAt', 'updatedAt'],
  macKeys: ['deviceId', 'deviceName', 'localMcpServers'],
  codingPreferences: ['scope', 'id', 'level', 'mcpServers', 'updatedAt'],
};

/** The keys of the lists inside a settings row: an MCP connector's tools, a spec's operations, a server's tools, a preference's servers. */
const NESTED_SCHEMA: Record<string, Record<string, readonly string[]>> = {
  connectors: { tools: ['name', 'description', 'inputSchema'], operations: ['name', 'description', 'parameters', 'request', 'responseTransform'] },
  localMcpServers: { tools: ['name', 'description'] },
  codingPreferences: { mcpServers: ['kind', 'id'] },
};

/** The keys of a pushed snapshot: an instruction's (InstructionSnapshot) and a part's (PartSnapshot). */
const SNAPSHOT_SCHEMA: Record<string, readonly string[]> = { instructions: ['name', 'instruction', 'blocks', 'frozen'], parts: ['name', 'text'] };

/** The audit record's fields (buildStore.ts Job), as the server keeps them; `id` goes as `jobId`, `accountId` never. */
const JOB_RECORD_KEYS = [
  'jobId', 'runnerId', 'agent', 'agentId', 'agentName', 'agentVersion', 'model', 'workspace', 'folder', 'level', 'maxLevel', 'resolvedLevel', 'resolvedFrom',
  'approval', 'preferences', 'settings', 'prompt', 'conversationId', 'projectId', 'runId', 'nodeId', 'stepName', 'timeLimitMinutes', 'status', 'exitStatus',
  'finalAnswer', 'filesChanged', 'diffBytes', 'diffTruncated', 'usage', 'git', 'errorCode', 'errorParams', 'testRun', 'instructionId', 'instructionVersion',
  'claimedAt', 'startedAt', 'endedAt', 'createdAt', 'updatedAt',
];

function outsideSchema(pushes: unknown[]): string[] {
  const out: string[] = [];
  pushes.forEach((push, i) => {
    const body = push as Record<string, unknown[]>;
    for (const [table, rows] of Object.entries(body)) {
      const allowed = PUSH_SCHEMA[table];
      if (!allowed) {
        out.push(`push ${i + 1}: table ${table}`);
        continue;
      }
      for (const row of rows) {
        for (const key of Object.keys(row as object)) if (!allowed.includes(key)) out.push(`push ${i + 1}: ${table}.${key}`);
        if (SNAPSHOT_SCHEMA[table]) {
          for (const key of Object.keys((row as { snapshot: object }).snapshot)) if (!SNAPSHOT_SCHEMA[table].includes(key)) out.push(`push ${i + 1}: ${table}.snapshot.${key}`);
        }
        for (const [field, keys] of Object.entries(NESTED_SCHEMA[table] ?? {})) {
          for (const item of ((row as Record<string, unknown>)[field] as object[] | undefined) ?? []) {
            for (const key of Object.keys(item)) if (!keys.includes(key)) out.push(`push ${i + 1}: ${table}.${field}.${key}`);
          }
        }
        if (table === 'connectors' && (row as { headers?: Record<string, string> }).headers) {
          for (const value of Object.values((row as { headers: Record<string, string> }).headers)) if (!value.includes('{{credential.')) out.push(`push ${i + 1}: a connector header with no placeholder`);
        }
        if (table === 'jobs') {
          const job = row as { record: Record<string, unknown>; events: Record<string, unknown>[] };
          for (const key of Object.keys(job.record)) if (!JOB_RECORD_KEYS.includes(key)) out.push(`push ${i + 1}: jobs.record.${key}`);
          for (const event of job.events) if (typeof event.seq !== 'number') out.push(`push ${i + 1}: an event without seq`);
        }
      }
    }
  });
  return out;
}

describe('what the sync pushes and logs (probe 6)', () => {
  let h: Harness;
  afterEach(() => h?.cleanup());

  it('a conversation holding a token-like string is pushed as content; the facade and the engine log nothing of it', async () => {
    h = await harness({ identity: SIGNED_IN });
    const typed = plant('typed');
    const conversation = h.store.createConversation(P, { title: `About ${typed.key}` });
    const prompt = h.store.appendMessage(P, { conversationId: conversation.id, role: 'user', content: `deploy with ${typed.token}` });
    h.store.appendMessage(P, { conversationId: conversation.id, role: 'assistant', content: `used ${typed.password}`, previousMessageId: prompt.id });

    const registry = new HandlerRegistry();
    wireBuildHandlers(registry, h.store);
    const facadeLog = jest.fn();
    const fetch = jest.fn(async () => new Response('{}'));
    const facade = createFacade({ routes: buildRoutes(knownIdsFrom(h.store)), registry, identity: () => SIGNED_IN, token: async () => 'tok', apiOrigin: 'https://api.example.test', online: () => true, reachesCloud: async () => true, fetch, log: facadeLog });
    const read = await facade(new Request(`${APP_SCHEME_ORIGIN}/api/v1/chat?conversationId=${encodeURIComponent(conversation.id)}`, { headers: { authorization: `Bearer ${hostToken(P)}` } }));
    expect(read.status).toBe(200);
    expect(await read.text()).toContain(typed.token);
    expect(fetch).not.toHaveBeenCalled();

    h.engine.start();
    await synced(h);
    const pushes = Object.fromEntries(h.server.pushes.map((push, i) => [`sync push ${i + 1}`, JSON.stringify(push)]));
    expect(scan(typed, { captures: pushes }).map((hit) => hit.kind).sort()).toEqual(['key', 'password', 'token']);
    expect(scan(typed, { captures: { 'facade log': JSON.stringify(facadeLog.mock.calls), 'engine log': JSON.stringify(h.log.mock.calls) } })).toEqual([]);
    expect(facadeLog).toHaveBeenCalledWith('facade', expect.objectContaining({ path: '/v1/chat', class: 'local' }));
  });

  it('a push holds no field outside the schema, in any table, with every kind of row pending', async () => {
    h = await harness({ identity: SIGNED_IN, mac: true });
    h.store.putAgent(P, { spec: { graphId: 'g', name: 'Fixer', nodes: [], edges: '', entryPoint: 'n', maxIterations: 1, isDefault: false }, origin: 'local' });
    const project = h.store.createProject(P, 'Site');
    const conversation = h.store.createConversation(P, { title: 'Chat', projectId: project.id, agentId: 'bundled:codex' });
    h.store.updateConversation(P, conversation.id, { pinnedAt: '2026-12-22T09:00:00.000Z' });
    const prompt = h.store.appendMessage(P, { conversationId: conversation.id, role: 'user', content: 'q' });
    h.store.appendMessage(P, { conversationId: conversation.id, role: 'assistant', content: 'a', previousMessageId: prompt.id, aiVendor: 'codex', activityJson: '[]' });
    const gone = h.store.createConversation(P, { title: 'Gone' });
    h.store.deleteConversation(P, gone.id);
    const job = h.store.putJob(P, {
      status: 'running', agent: 'codex', workspace: 'site', prompt: 'do', conversationId: conversation.id, settings: { agent: 'codex' }, preferences: { level: 'edit' },
      instructionId: '33333333-3333-4333-8333-333333333333', instructionVersion: '2',
    });
    h.store.appendJobEvents(P, job.id, [{ type: 'message', text: 'hi' }, { type: 'final', text: 'done' }]);
    h.store.putJob(P, { id: job.id, status: 'finished', exitStatus: 0, finalAnswer: 'done', endedAt: '2026-12-22T09:05:00.000Z' });
    h.store.appendJobDiff(P, job.id, 'diff --git a b\n');
    const handlers = buildHandlers(h.store);
    const as = { identity: SIGNED_IN, partition: P };
    const part = (await call(handlers['parts.create'], { ...as, method: 'POST', body: { name: 'Citations', text: 'Cite sources.' } })).body as { id: string };
    const goneLater = (await call(handlers['parts.create'], { ...as, method: 'POST', body: { name: 'Gone', text: 'g' } })).body as { id: string };
    const ins = (await call(handlers['instructions.draft'], { ...as, method: 'POST', body: { name: 'Analyst', blocks: [{ type: 'text', text: 'Intro.' }, { type: 'part', partId: part.id, version: null }] } })).body as { id: string };
    await call(handlers['versioning.commit'], { ...as, method: 'POST', body: { rev: 1 } }, { type: 'instructions', entityId: ins.id });
    h.store.appendMessage(P, { conversationId: conversation.id, role: 'user', content: 'with it', instructionId: ins.id, instructionVersion: '1' });
    h.store.putConnector(P, { id: 'github', kind: 'mcp', label: 'GitHub', ref: 'https://api.githubcopilot.com/mcp/', credentialRef: 'GITHUB', headers: { Authorization: 'Bearer {{credential.token}}' }, tools: [{ name: 'search', description: 'Searches.', inputSchema: { type: 'object' } }] });
    h.store.putConnector(P, { id: 'gone', kind: 'mcp', label: 'Gone', ref: 'https://gone.example/mcp', credentialRef: '', tools: [{ name: 'x', description: '' }] });
    h.store.deleteConnector(P, 'gone');
    h.store.putConnector(P, {
      id: 'api-example-com-openapi-json-1a2b3c4d', kind: 'openapi', label: 'api.example.com', ref: 'https://api.example.com/openapi.json', credentialRef: 'API',
      operations: [{ name: 'list_issues', description: 'Lists the issues.', parameters: '{"type":"object","properties":{}}', provider: 'http', request: '{"method":"GET","url":"https://api.example.com/v1/issues"}', credentialRef: 'API', responseTransform: '{"mode":"json"}', discoveredTools: '', status: 'active', origin: 'openapi', originRef: 'https://api.example.com/openapi.json', lastDryRunAt: '' }],
    });
    h.store.createLocalServer(P, { id: SERVER, name: 'Playwright', command: 'npx', args: ['@playwright/mcp'], secretNames: ['TOKEN'] });
    h.store.setLocalServerTools(P, SERVER, [{ name: 'click', description: 'Clicks.' }]);
    h.store.savePreference(P, { scope: 'chat', id: conversation.id, level: 'edit', mcpServers: [{ kind: 'connector', id: 'github' }, { kind: 'local', id: SERVER }] });
    h.store.savePreference(P, { scope: 'project', id: project.id, level: 'read' });
    h.store.clearPreference(P, 'project', project.id);

    h.engine.start();
    await synced(h);
    h.store.deletePart(P, [...h.server.parts.values()].find((p) => p.clientId === goneLater.id)!.id);
    await h.engine.syncNow();
    await synced(h);
    expect(h.server.pushes.length).toBeGreaterThanOrEqual(4);
    expect(outsideSchema(h.server.pushes)).toEqual([]);
    const tables = new Set(h.server.pushes.flatMap((push) => Object.keys(push as object)));
    expect([...tables].sort()).toEqual(['agents', 'codingPreferences', 'connectors', 'conversations', 'instructions', 'jobs', 'localMcpServers', 'macKeys', 'messages', 'parts', 'pins', 'projects', 'tombstones']);
    expect(h.server.pushes.flatMap((push) => (push as { tombstones?: { table: string }[] }).tombstones ?? []).map((t) => t.table).sort()).toEqual(['codingPreferences', 'connectors', 'conversations', 'parts']);
    expect(JSON.stringify(h.server.pushes)).not.toContain('accountId');
    const records = h.server.pushes.flatMap((push) => ((push as { jobs?: { record: Record<string, unknown> }[] }).jobs ?? []).map((entry) => entry.record));
    expect(records[0]).toMatchObject({ jobId: job.id, instructionId: '33333333-3333-4333-8333-333333333333', instructionVersion: '2' });
  });

  it("the dialog's secrets never appear in a push, nor do the local servers' secret names with their values", async () => {
    h = await harness({ identity: SIGNED_IN });
    const dialog = plant('dialog');
    const vault = new MemoryVault();
    await mcpSecrets(vault).set('lms_1', 'GITHUB_TOKEN', dialog.token);
    await vault.set('app', 'auth0.refreshToken', dialog.key);
    h.store.createLocalServer(P, { id: 'lms_1', name: 'GitHub', command: 'npx', args: ['server'], secretNames: ['GITHUB_TOKEN'] });
    h.store.savePreference(P, { scope: 'chat', id: 'c1', level: 'edit', mcpServers: [{ kind: 'local', id: 'lms_1' }] });
    const job = h.store.putJob(P, { status: 'finished', agent: 'codex', preferences: { level: 'edit', mcpServers: [{ kind: 'local', id: 'lms_1', name: 'GitHub', command: 'npx', args: ['server'], secretNames: ['GITHUB_TOKEN'] }] }, endedAt: '2026-12-22T09:05:00.000Z' });
    h.store.appendJobEvents(P, job.id, [{ type: 'message', text: 'started' }]);
    h.engine.start();
    await synced(h);
    expect(h.server.pushes.length).toBeGreaterThan(0);
    expect(scan(dialog, { captures: Object.fromEntries(h.server.pushes.map((push, i) => [`sync push ${i + 1}`, JSON.stringify(push)])) })).toEqual([]);
  });
});

describe("a connector's key and a Mac-run server's secrets in the sync (UA-573)", () => {
  let h: Harness;
  afterEach(() => h?.cleanup());

  it('no push ever holds a key: the connector keys go up sealed alone, the secrets never, and neither shows in a log', async () => {
    h = await harness({ identity: SIGNED_IN, mac: true });
    const keys = plant('connector keys');
    const secrets = plant('server secrets');
    await connectorKeys(h.vault).set(P, 'GITHUB', { token: keys.token, password: keys.password }, ['https://api.githubcopilot.com']);
    await connectorKeys(h.vault).set(P, 'API', { api_key: keys.key });
    await mcpSecrets(h.vault).set(SERVER, 'TOKEN', secrets.token);
    await h.vault.set('app', 'auth0.refreshToken', secrets.key);
    h.store.putConnector(P, { id: 'github', kind: 'mcp', label: 'GitHub', ref: 'https://api.githubcopilot.com/mcp/', credentialRef: 'GITHUB', headers: { Authorization: 'Bearer {{credential.token}}' }, tools: [{ name: 'search', description: 'Searches.' }] });
    h.store.putConnector(P, { id: 'api', kind: 'openapi', label: 'api.example.com', ref: 'https://api.example.com/openapi.json', credentialRef: 'API', operations: [] });
    h.store.createLocalServer(P, { id: SERVER, name: 'Playwright', command: 'npx', args: [], secretNames: ['TOKEN'] });

    h.engine.start();
    await synced(h);
    await h.engine.syncNow();

    expect(h.server.openKey(P, 'GITHUB')).toEqual({ token: keys.token, password: keys.password });
    expect(h.server.plainKeys).toEqual([]);
    const captures = {
      ...Object.fromEntries(h.server.pushes.map((push, i) => [`sync push ${i + 1}`, JSON.stringify(push)])),
      'stored in the cloud': JSON.stringify([...h.server.toolCredentials.values()]),
      'engine log': JSON.stringify(h.log.mock.calls),
      'Build store': JSON.stringify(h.store.raw('select * from build_connectors')) + JSON.stringify(h.store.raw('select * from build_local_mcp_servers')) + JSON.stringify(h.store.raw('select * from build_sync_state')),
    };
    expect(scan([keys, secrets], { captures })).toEqual([]);
  });
});

describe('where the sync client sends the token (probe 6)', () => {
  interface Seen { url: string; authorization: string | undefined }
  const servers: http.Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen[]) => void): Promise<{ url: string; seen: Seen[] }> {
    const seen: Seen[] = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url ?? '', authorization: req.headers.authorization });
      handler(req, res, seen);
    });
    servers.push(server);
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen })));
  }

  it('the token goes to the API origin alone: a redirect to another origin is not followed, and reads as a refusal', async () => {
    const token = plant('bearer').token;
    const elsewhere = await serve((_req, res) => res.end('{}'));
    const api = await serve((req, res) => {
      res.statusCode = 307;
      res.setHeader('location', `${elsewhere.url}${req.url}`);
      res.end();
    });
    const client = new SyncClient({ apiOrigin: api.url, token: async () => token, userAgent: 'GenflowlyDesktop/0.0.0 runner/r', timeoutMs: 5_000 });
    const pushed = await client.push({ projects: [] }, 'cus_1');
    expect(pushed.status).toBe(307);
    const pulled = await client.pull(null, 200, null, 'cus_1');
    expect(pulled.status).toBe(307);
    expect(api.seen.map((s) => s.url)).toEqual([SYNC_PATH, `${SYNC_PATH}?limit=200`]);
    expect(api.seen.every((s) => s.authorization === `Bearer ${token}`)).toBe(true);
    expect(elsewhere.seen).toEqual([]);
  });

  it('a same-origin redirect is not followed either, and the probe of the origin carries no token', async () => {
    const token = plant('bearer').token;
    const api = await serve((req, res) => {
      if (req.url === '/health') {
        res.end('ok');
        return;
      }
      res.statusCode = 302;
      res.setHeader('location', '/api/v2/sync/build');
      res.end();
    });
    const client = new SyncClient({ apiOrigin: api.url, token: async () => token, userAgent: 'GenflowlyDesktop/0.0.0 runner/r', timeoutMs: 5_000 });
    expect((await client.push({}, 'cus_1')).status).toBe(302);
    expect(await client.probe()).toBe(true);
    expect(api.seen).toEqual([{ url: SYNC_PATH, authorization: `Bearer ${token}` }, { url: '/health', authorization: undefined }]);
  });

  it('every call names its account, goes with the token of that one, and not at all without one (UA-840)', async () => {
    const api = await serve((_req, res) => res.end('{}'));
    const tokens: Record<string, string | null> = { cus_1: plant('bearer').token, cus_2: null };
    const asked: string[] = [];
    const client = new SyncClient({
      apiOrigin: api.url, userAgent: 'GenflowlyDesktop/0.0.0 runner/r',
      token: async (account) => {
        asked.push(account);
        return tokens[account];
      },
    });
    const calls: ((account: string) => Promise<{ status: number }>)[] = [
      (account) => client.push({}, account), (account) => client.pull(null, 200, null, account), (account) => client.sealingKey(account),
      (account) => client.storeSealed({} as never, account), (account) => client.post('/api/v1/store-api-key', {}, account),
    ];
    for (const call of calls) expect([(await call('cus_1')).status, (await call('cus_2')).status]).toEqual([200, 401]);
    expect(asked).toEqual(calls.flatMap(() => ['cus_1', 'cus_2']));
    expect(api.seen.map((s) => s.authorization)).toEqual(calls.map(() => `Bearer ${tokens.cus_1}`));
  });

  it('with no token no call leaves at all', async () => {
    const api = await serve((_req, res) => res.end('{}'));
    const client = new SyncClient({ apiOrigin: api.url, token: async () => null, userAgent: 'GenflowlyDesktop/0.0.0 runner/r' });
    expect(await client.push({}, 'cus_1')).toEqual({ status: 401, body: null });
    expect(api.seen).toEqual([]);
  });
});
