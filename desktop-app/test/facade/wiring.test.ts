import { emptyHandlers as hostEmptyHandlers } from '../../src/facade/empties';
import { AgentCatalog, loadBundledAgents } from '../../src/facade/handlers/agents';
import { LocalOrchestrator } from '../../src/facade/orchestrator/orchestrator';
import { HandlerRegistry } from '../../src/facade/registry';
import { buildRoutes, ENGINE_APP_HANDLERS, LEFT_TO_APP, matchRoute } from '../../src/facade/routes';
import type { HostIdentity, Route } from '../../src/facade/types';
import { knownIdsFrom, ROUTE_ALIASES, wireBuildHandlers } from '../../src/facade/wiring';
import { LocalJobApi } from '../../src/runner/localJobApi';
import { fakeRequest, FakeRequestInit, tempStore } from './handlers/fakeRequest';

/** The local routes answered only once the app wires the engine sidecar (UA-620); every other local route answers from the store or the orchestrator. */
const STILL_BUILDING = ['engine.relay'];

/** The local runs' side, over a store: the queue the loop would take from and the orchestrator that feeds it. */
function localRuns(store: ReturnType<typeof tempStore>['store']) {
  const catalog = new AgentCatalog(store, loadBundledAgents());
  const jobs = new LocalJobApi(store);
  const orchestrator = new LocalOrchestrator({ store, agents: catalog, jobs, stopJob: () => undefined, keepAliveMs: 60_000 });
  return { catalog, jobs, orchestrator };
}

/** The editor's create request for a one-step Code agent. */
const CREATE_BODY = {
  name: 'Fix the build',
  maxIterations: 1,
  entryPoint: 'new-1',
  edges: JSON.stringify({ edges: [{ from: 'new-1', to: '__end__' }] }),
  layout: JSON.stringify({ positions: { 'new-1': { x: 10, y: 20 }, __end__: { x: 10, y: 200 } } }),
  category: 'CODE',
  nodes: [{ tempId: 'new-1', nodeType: 'CODING_AGENT', name: 'Code', config: JSON.stringify({ agent: 'codex', workspace: 'repo', input_template: '{original_query}' }) }],
};

type AgentBody = { graphId: string; name: string; version: number; maxIterations: number; nodes: { nodeId: string; nodeType: string; name: string; config: string }[]; entryPoint: string; edges: string; layout: string | null; category: string };

/** The editor's graph of a saved agent, as the check, spec and draft routes take it. */
const graphOf = (agent: AgentBody) => ({
  name: agent.name, category: agent.category, maxIterations: agent.maxIterations, entryPoint: agent.entryPoint, edges: agent.edges, layout: agent.layout,
  nodes: agent.nodes.map((n) => ({ nodeId: n.nodeId, nodeType: n.nodeType, name: n.name, config: n.config })),
});

const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: { id: 'cus_1', name: 'Neel' } };

describe('wireBuildHandlers', () => {
  let t: ReturnType<typeof tempStore>;
  let runs: ReturnType<typeof localRuns>;
  let registry: HandlerRegistry;
  let routes: Route[];

  beforeEach(() => {
    t = tempStore();
    runs = localRuns(t.store);
    registry = new HandlerRegistry();
    wireBuildHandlers(registry, t.store, { catalog: runs.catalog, orchestrator: runs.orchestrator });
    routes = buildRoutes(knownIdsFrom(t.store, runs.orchestrator));
  });
  afterEach(() => t.cleanup());

  /** Routes the request through the table and the registry, as the facade does, and parses the answer. */
  async function send(init: FakeRequestInit): Promise<{ handlerName: string; status: number; body: unknown }> {
    const request = fakeRequest(init);
    const matched = await matchRoute(routes, request);
    if (!matched || matched.route.class !== 'local' || !matched.route.handlerName) throw new Error(`${init.method ?? 'GET'} ${init.path} is not a local route`);
    const handler = registry.get(matched.route.handlerName);
    if (!handler) throw new Error(`${matched.route.handlerName} has no handler`);
    const response = await handler(request, matched.params);
    const text = await response.text();
    return { handlerName: matched.route.handlerName, status: response.status, body: text ? JSON.parse(text) : null };
  }

  it('leaves no local route without a handler, except the ones still being built', () => {
    const named = new Set(routes.filter((r) => r.class === 'local' && r.handlerName).map((r) => r.handlerName!));
    const missing = [...named].filter((name) => !registry.has(name)).sort();
    expect(missing).toEqual([...STILL_BUILDING].sort());
    for (const name of STILL_BUILDING) expect(named.has(name)).toBe(true);
  });

  it('with the engine relay, only the handlers of what the sidecar leaves to the app are registered (UA-610)', () => {
    const withEngine = new HandlerRegistry();
    const names = wireBuildHandlers(withEngine, t.store, { ...localRuns(t.store), engine: async () => new Response('{}') });
    expect(names).toEqual([...ENGINE_APP_HANDLERS].sort());
    expect(names).toEqual(expect.arrayContaining(['engine.relay', 'connectors.mcpDiscover', 'connectors.openapiPreview', 'jobs.record', 'empties.usage', 'versioning.draftGet']));
    for (const name of ['conversations.list', 'generate.stream', 'agents.update', 'mcp.create', 'credentials.store', 'connectors.list']) expect(withEngine.has(name)).toBe(false);
    // Every handler LEFT_TO_APP names is one the table names.
    const named = new Set(routes.filter((r) => r.class === 'local' && r.handlerName).map((r) => r.handlerName!));
    expect(LEFT_TO_APP.flatMap((line) => line.handlers).filter((name) => !named.has(name))).toEqual([]);
  });

  it('without an orchestrator, the job record routes still answer from the store and the generate and run routes wait for one', () => {
    const storeOnly = new HandlerRegistry();
    wireBuildHandlers(storeOnly, t.store);
    expect(storeOnly.has('jobs.record')).toBe(true);
    expect(storeOnly.has('jobs.diff')).toBe(true);
    for (const name of ['generate.stream', 'generate.text', 'generate.cancel', 'runs.reattach', 'runs.resume']) expect(storeOnly.has(name)).toBe(false);
  });

  it('registers every alias and nothing under the aliased handler names', () => {
    for (const [routeName, handlerName] of Object.entries(ROUTE_ALIASES)) {
      expect(registry.has(routeName)).toBe(true);
      expect(registry.has(handlerName)).toBe(false);
    }
    expect(() => wireBuildHandlers(new HandlerRegistry(), t.store)).not.toThrow();
  });

  it("prefers the store's empty answers and keeps the host's extras", async () => {
    for (const name of Object.keys(hostEmptyHandlers())) expect(registry.has(name)).toBe(true);
    // The store's usage answer knows the kind asked for and its token usage is unknown rather than zero; the host's don't.
    expect(await send({ path: '/v1/usage/vector-db', query: { from: 'a', to: 'b' } })).toMatchObject({ handlerName: 'empties.usage', status: 200, body: { breakdown: [] } });
    expect(await send({ path: '/v1/message/usage', query: { conversationId: 'c', messageId: 'm' } })).toMatchObject({ handlerName: 'empties.aiUsage', status: 200, body: { costUsd: null, totalTokens: null } });
    expect(await send({ path: '/v1/blocks' })).toMatchObject({ handlerName: 'empties.blocks', status: 200, body: [] });
    expect(await send({ method: 'POST', path: '/v1/onboard', body: {} })).toMatchObject({ handlerName: 'onboard.post', status: 200, body: { customerId: 'local', onboardingCompleted: true } });
  });

  it('answers the conversation routes through their aliases', async () => {
    const project = t.store.createProject('local', 'Repo');
    const a = t.store.createConversation('local', { title: null });
    t.store.appendMessage('local', { conversationId: a.id, role: 'user', content: 'Fix the build\nplease' });
    const b = t.store.createConversation('local', { title: 'B' });

    expect(await send({ method: 'POST', path: '/v1/conversation/title', body: { conversationId: a.id, prompt: 'Fix the build' } })).toMatchObject({ handlerName: 'conversations.title', status: 200, body: { title: 'Fix the build' } });
    expect(t.store.conversation('local', a.id)?.title).toBe('Fix the build');

    expect(await send({ method: 'POST', path: '/v1/conversation/pin', query: { conversationId: b.id } })).toMatchObject({ handlerName: 'conversations.pin', status: 200 });
    const pinned = await send({ path: '/v1/conversations/pinned', query: { space: 'build' } });
    expect(pinned.handlerName).toBe('conversations.pinned');
    expect((pinned.body as { conversations: { conversationId: string }[] }).conversations.map((c) => c.conversationId)).toEqual([b.id]);

    expect(await send({ method: 'POST', path: '/v1/conversation/read', query: { conversationId: a.id } })).toMatchObject({ handlerName: 'conversations.read', status: 200, body: { status: 'success' } });
    expect(t.store.conversation('local', a.id)?.lastReadAt).toBeTruthy();

    expect(await send({ method: 'POST', path: '/v1/conversation/assign-project', query: { conversationId: a.id, projectId: project.id } })).toMatchObject({ handlerName: 'conversations.assignProject', status: 200 });
    expect(t.store.conversation('local', a.id)?.projectId).toBe(project.id);
    const inProject = await send({ path: '/v1/projects/conversations', query: { space: 'build', projectId: project.id } });
    expect(inProject.handlerName).toBe('projects.conversations');
    expect((inProject.body as { conversations: { conversationId: string }[] }).conversations.map((c) => c.conversationId)).toEqual([a.id]);
    expect(await send({ method: 'POST', path: '/v1/conversation/unassign-project', query: { conversationId: a.id } })).toMatchObject({ handlerName: 'conversations.unassignProject', status: 200 });
    expect(t.store.conversation('local', a.id)?.projectId).toBeNull();

    const detail = await send({ path: `/v1/conversation/${a.id}/messages/m1/activity-detail` });
    expect(detail).toMatchObject({ handlerName: 'conversations.activityDetail', status: 404, body: { code: 'CONVERSATION_MESSAGE_NOT_FOUND', params: { messageId: 'm1', conversationId: a.id } } });
  });

  it('answers the preference routes through their aliases', async () => {
    const chat = t.store.createConversation('local', { title: 'Chat' });
    const saved = await send({ method: 'PUT', path: `/v1/coding-preferences/chat/${chat.id}`, body: { level: 'edit' } });
    expect(saved).toMatchObject({ handlerName: 'preferences.set', status: 200, body: { scope: 'chat', id: chat.id, level: 'edit', name: 'Chat' } });
    expect((await send({ path: '/v1/coding-preferences' })).body).toMatchObject({ preferences: [{ id: chat.id, level: 'edit' }] });
    expect(await send({ method: 'DELETE', path: `/v1/coding-preferences/chat/${chat.id}` })).toMatchObject({ handlerName: 'preferences.delete', status: 204, body: null });
    expect(t.store.preference('local', 'chat', chat.id)).toBeNull();
  });

  it("answers the local MCP server routes, reading the route's :id as the server id", async () => {
    const created = await send({ method: 'POST', path: '/v1/local-mcp-servers', body: { name: 'files', command: 'npx', args: ['-y', 'server-files'], secretNames: [] } });
    expect(created).toMatchObject({ handlerName: 'mcp.create', status: 201 });
    const id = (created.body as { id: string }).id;
    expect(await send({ method: 'PUT', path: `/v1/local-mcp-servers/${id}`, body: { name: 'files 2', command: 'npx', args: ['-y', 'server-files'], secretNames: [] } })).toMatchObject({ handlerName: 'mcp.update', status: 200, body: { id, name: 'files 2' } });
    const tools = await send({ method: 'PUT', path: `/v1/local-mcp-servers/${id}/tools`, body: { tools: [{ name: 'read_file', description: 'Reads a file' }] } });
    expect(tools).toMatchObject({ handlerName: 'mcp.tools', status: 200 });
    expect(t.store.localServer('local', id)?.tools?.map((tool) => tool.name)).toEqual(['read_file']);
    expect(await send({ method: 'DELETE', path: `/v1/local-mcp-servers/${id}` })).toMatchObject({ handlerName: 'mcp.delete', status: 204 });
    expect(t.store.localServer('local', id)).toBeNull();
    expect(await send({ method: 'DELETE', path: '/v1/local-mcp-servers/nope' })).toMatchObject({ status: 404, body: { code: 'LOCAL_MCP_SERVER_NOT_FOUND', params: { id: 'nope' } } });
  });

  it('answers the agent routes: create, get, update, validation, fork, export, delete', async () => {
    const created = await send({ method: 'POST', path: '/v1/agents/graph', body: CREATE_BODY });
    expect(created).toMatchObject({ handlerName: 'agents.create', status: 200, body: { name: 'Fix the build', version: 1 } });
    const agent = created.body as AgentBody;
    expect(await send({ path: `/v1/agents/${agent.graphId}` })).toMatchObject({ handlerName: 'agents.get', status: 200, body: { graphId: agent.graphId } });
    expect(await send({ method: 'PUT', path: `/v1/agents/${agent.graphId}`, body: { name: 'Fix the tests' } })).toMatchObject({ handlerName: 'agents.update', status: 200, body: { name: 'Fix the tests', version: 2 } });
    expect(await send({ path: `/v1/agents/${agent.graphId}/validation` })).toMatchObject({ handlerName: 'agents.validation', status: 200, body: { valid: true } });
    const forked = await send({ method: 'POST', path: '/v1/agents/bundled:codex/fork', body: {} });
    expect(forked).toMatchObject({ handlerName: 'agents.fork', status: 201, body: { version: 1 } });
    const exported = await send({ path: `/v1/agents/${agent.graphId}/export`, query: { format: 'json' } });
    expect(exported).toMatchObject({ handlerName: 'agents.export', status: 200, body: { name: 'Fix the tests' } });
    expect(await send({ method: 'DELETE', path: `/v1/agents/${agent.graphId}` })).toMatchObject({ handlerName: 'agents.delete', status: 204, body: null });
    expect(t.store.agent('local', agent.graphId)).toBeNull();
  });

  it("answers the editor's check, spec, validate and import routes", async () => {
    const agent = (await send({ method: 'POST', path: '/v1/agents/graph', body: CREATE_BODY })).body as AgentBody;
    const graph = graphOf(agent);
    expect(await send({ method: 'POST', path: '/v1/agents/check', body: { graph } })).toMatchObject({ handlerName: 'agents.check', status: 200, body: { valid: true, issues: [] } });
    expect(await send({ method: 'POST', path: '/v1/agents/check', body: { graph: { ...graph, nodes: [] } } })).toMatchObject({ handlerName: 'agents.check', status: 200, body: { valid: false } });
    const spec = await send({ method: 'POST', path: '/v1/agents/spec', body: { graph, format: 'yaml' } });
    expect(spec).toMatchObject({ handlerName: 'agents.spec', status: 200, body: { spec: expect.stringContaining('Fix the build'), stepIds: expect.any(Object) } });
    const text = (spec.body as { spec: string }).spec;
    expect(await send({ method: 'POST', path: '/v1/agents/validate', body: { spec: text, format: 'yaml' } })).toMatchObject({ handlerName: 'agents.specValidate', status: 200, body: { valid: true } });
    expect(await send({ method: 'POST', path: '/v1/agents/validate', body: { spec: 'name: [', format: 'yaml' } })).toMatchObject({ handlerName: 'agents.specValidate', status: 200, body: { valid: false } });
    const imported = await send({ method: 'POST', path: '/v1/agents/import', body: { spec: text, format: 'yaml' } });
    expect(imported).toMatchObject({ handlerName: 'agents.import', status: 200, body: { agent: { name: 'Fix the build', version: 1 }, helpersCreated: [] } });
    const importedId = (imported.body as { agent: AgentBody }).agent.graphId;
    expect(importedId).not.toBe(agent.graphId);
    expect(t.store.agent('local', importedId)).not.toBeNull();
  });

  it("answers Try it on an agent's test-runs route through the orchestrator: a stream with no conversation, the job queued; 501 without one, 404 for an agent this Mac doesn't hold", async () => {
    const request = fakeRequest({ method: 'POST', path: '/v1/agents/bundled:codex/test-runs', body: { prompt: 'Fix the tests' } });
    const matched = await matchRoute(routes, request);
    expect(matched?.route).toMatchObject({ class: 'local', handlerName: 'agents.testRun' });
    const response = await registry.get('agents.testRun')!(request, matched!.params);
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Conversation-Id')).toBeNull();
    expect(response.headers.get('X-Ai-Vendor')).toBe('codex');
    const responseMessageId = response.headers.get('X-Response-Message-Id')!;
    expect(t.store.jobs('local', { status: 'queued' })).toHaveLength(1);
    expect(await knownIdsFrom(t.store, runs.orchestrator).responseMessage(responseMessageId, request)).toBe(true);
    expect(runs.orchestrator.cancel(responseMessageId)).toBe(true);
    await response.body!.cancel();

    expect(await send({ method: 'POST', path: '/v1/agents/nope/test-runs', body: { prompt: 'Fix the tests' } })).toMatchObject({ handlerName: 'agents.testRun', status: 404, body: { code: 'AGENT_GRAPH_NOT_FOUND', params: { graphId: 'nope' } } });

    const storeOnly = new HandlerRegistry();
    wireBuildHandlers(storeOnly, t.store);
    const refused = await storeOnly.get('agents.testRun')!(fakeRequest({ method: 'POST', path: '/v1/agents/bundled:codex/test-runs', body: { prompt: 'Fix the tests' } }), { graphId: 'bundled:codex' });
    expect(refused.status).toBe(501);
    expect(await refused.json()).toMatchObject({ code: 'NOT_IMPLEMENTED_LOCALLY' });
  });

  it("answers an agent's draft and version routes, and refuses a kind of item this Mac doesn't keep as This Mac", async () => {
    const agent = (await send({ method: 'POST', path: '/v1/agents/graph', body: CREATE_BODY })).body as AgentBody;
    const at = `/v1/versioning/agents/${agent.graphId}`;
    expect(await send({ path: `${at}/draft` })).toMatchObject({ handlerName: 'versioning.draftGet', status: 200, body: { publishedVersion: 1, draft: null, snapshot: null } });
    const snapshot = { ...graphOf(agent), name: 'Renamed' };
    const revIn = (answer: { body: unknown }): number => (answer.body as { draft: { rev: number } }).draft.rev;
    const saved = await send({ method: 'PUT', path: `${at}/draft`, body: { baseVersion: 1, rev: null, snapshot } });
    expect(saved).toMatchObject({ handlerName: 'versioning.draftPut', status: 200, body: { draft: { baseVersion: 1 }, snapshot: { name: 'Renamed' } } });
    expect(await send({ path: `${at}/versions`, query: { limit: '50' } })).toMatchObject({ handlerName: 'versioning.versions', status: 200, body: { publishedVersion: 1, versions: [{ version: 1, reason: 'CREATED' }], draft: { rev: revIn(saved) } } });
    expect(await send({ path: `${at}/versions/1` })).toMatchObject({ handlerName: 'versioning.version', status: 200, body: { summary: { version: 1 }, snapshot: { name: 'Fix the build' } } });
    expect(await send({ path: `${at}/versions/9` })).toMatchObject({ handlerName: 'versioning.version', status: 404, body: { code: 'VERSION_NOT_FOUND' } });
    const restored = await send({ method: 'POST', path: `${at}/restore`, body: { version: 1, rev: revIn(saved) } });
    expect(restored).toMatchObject({ handlerName: 'versioning.restore', status: 200, body: { draft: { restoredFrom: 1 } } });
    expect(await send({ method: 'POST', path: `${at}/commit`, body: { rev: revIn(restored), message: 'Back to the first' } })).toMatchObject({ handlerName: 'versioning.commit', status: 200, body: { version: 2 } });
    expect(await send({ path: `${at}/versions` })).toMatchObject({ body: { publishedVersion: 2, versions: [{ version: 2, reason: 'RESTORED', message: 'Back to the first' }, { version: 1 }], draft: null } });
    const again = await send({ method: 'PUT', path: `${at}/draft`, body: { baseVersion: 2, rev: null, snapshot } });
    expect(again).toMatchObject({ status: 200, body: { draft: { baseVersion: 2 } } });
    expect(await send({ method: 'DELETE', path: `${at}/draft`, query: { rev: String(revIn(again)) } })).toMatchObject({ handlerName: 'versioning.draftDelete', status: 200, body: { publishedVersion: 2, draft: null } });
    expect(await send({ path: '/v1/versioning/memories/m1/draft' })).toMatchObject({ handlerName: 'versioning.draftGet', status: 403, body: { code: 'LOGIN_REQUIRED', params: { feature: 'account' } } });
    const cached: HostIdentity = { mode: 'cached', user: { id: 'cus_1', name: 'Neel' } };
    expect(await send({ path: '/v1/versioning/memories/m1/draft', identity: cached, partition: 'cus_1' })).toMatchObject({ handlerName: 'versioning.draftGet', status: 403, body: { code: 'OFFLINE' } });
    expect(await send({ path: '/v1/versioning/instructions/i1/draft' })).toMatchObject({ handlerName: 'versioning.draftGet', status: 404, body: { code: 'VERSION_ITEM_NOT_FOUND' } });
  });
});

describe('wireBuildHandlers: instructions and parts (UA-545)', () => {
  let t: ReturnType<typeof tempStore>;
  let registry: HandlerRegistry;
  let routes: Route[];

  beforeEach(() => {
    t = tempStore();
    registry = new HandlerRegistry();
    const runs = localRuns(t.store);
    wireBuildHandlers(registry, t.store, { catalog: runs.catalog, orchestrator: runs.orchestrator });
    routes = buildRoutes(knownIdsFrom(t.store, runs.orchestrator));
  });
  afterEach(() => t.cleanup());

  /** The route's class and handler for the request, and the handler's answer when it is local. */
  async function send(init: FakeRequestInit): Promise<{ route: string; status: number; body: Record<string, unknown> | null }> {
    const request = fakeRequest(init);
    const matched = await matchRoute(routes, request);
    if (!matched || matched.route.class !== 'local') return { route: matched ? matched.route.class : 'none', status: 0, body: null };
    const response = await registry.get(matched.route.handlerName!)!(request, matched.params);
    const text = await response.text();
    return { route: matched.route.handlerName!, status: response.status, body: text ? JSON.parse(text) : null };
  }

  it('versions all three kinds as This Mac through the route table, and as a signed-in account the items the store holds', async () => {
    const part = await send({ method: 'POST', path: '/v1/part', body: { name: 'Citations', text: 'Cite sources.' } });
    expect(part).toMatchObject({ route: 'parts.create', status: 200, body: { version: 1 } });
    const partId = part.body!.id as string;
    const started = await send({ method: 'POST', path: '/v1/instruction/draft', body: { name: 'Analyst', blocks: [{ type: 'text', text: 'Intro.' }, { type: 'part', partId, version: null }] } });
    const instructionId = started.body!.id as string;
    expect(await send({ method: 'POST', path: `/v1/versioning/instructions/${instructionId}/commit`, body: { rev: 1 } })).toMatchObject({ route: 'versioning.commit', status: 200, body: { version: 1 } });
    const saved = await send({ method: 'PUT', path: `/v1/versioning/parts/${partId}/draft`, body: { baseVersion: 1, rev: null, snapshot: { name: 'Citations', text: 'Cite every source.' } } });
    expect(saved).toMatchObject({ route: 'versioning.draftPut', status: 200, body: { draft: { baseVersion: 1 } } });
    expect(await send({ method: 'POST', path: `/v1/versioning/parts/${partId}/commit`, body: { rev: (saved.body!.draft as { rev: number }).rev } })).toMatchObject({ route: 'versioning.commit', status: 200, body: { version: 2 } });
    expect(await send({ path: '/v1/instruction/version', query: { instructionId, version: '2' } })).toMatchObject({ route: 'instructions.version', status: 200, body: { instruction: 'Intro.\n\nCite every source.' } });
    expect(await send({ path: `/v1/versioning/instructions/${instructionId}/versions` })).toMatchObject({ route: 'versioning.versions', body: { publishedVersion: 2 } });
    expect(await send({ path: `/v1/parts/${partId}/followers` })).toMatchObject({ route: 'parts.followers', body: { followers: [{ instructionId, mode: 'latest' }] } });
    expect(await send({ path: '/v1/instructions' })).toMatchObject({ route: 'instructions.list', body: { instructions: [{ id: instructionId, version: 2 }] } });
    expect(await send({ path: '/v1/parts', query: { scope: 'library' } })).toMatchObject({ route: 'forward' });

    t.store.attachPartition('local', 'cus_1');
    const signedIn = { identity: SIGNED_IN, partition: 'cus_1' };
    expect(await send({ ...signedIn, path: `/v1/versioning/instructions/${instructionId}/versions` })).toMatchObject({ route: 'versioning.versions', body: { publishedVersion: 2 } });
    expect(await send({ ...signedIn, path: `/v1/parts/${partId}` })).toMatchObject({ route: 'parts.get', body: { version: 2 } });
    expect(await send({ ...signedIn, path: '/v1/parts/PRT-server' })).toMatchObject({ route: 'forward' });
    expect(await send({ ...signedIn, path: '/v1/instructions' })).toMatchObject({ route: 'forward' });
    expect(await send({ ...signedIn, method: 'POST', path: '/v1/instruction/draft', body: {} })).toMatchObject({ route: 'forward' });
    expect(await send({ ...signedIn, method: 'POST', path: '/v1/instruction', body: { existingInstructionId: instructionId, instructionName: 'Analyst', blocks: [{ type: 'text', text: 'Changed.' }, { type: 'part', partId, version: null }] } }))
      .toMatchObject({ route: 'instructions.create', status: 200, body: { version: 3 } });
    expect(t.store.pendingInstructions('cus_1').map((i) => [i.id, i.version])).toEqual([[instructionId, 3]]);
  });
});

describe('knownIdsFrom', () => {
  let t: ReturnType<typeof tempStore>;

  beforeEach(() => {
    t = tempStore();
  });
  afterEach(() => t.cleanup());

  it("knows the request partition's conversations, projects and agents, and every bundled agent", async () => {
    const known = knownIdsFrom(t.store);
    const mine = fakeRequest({ identity: SIGNED_IN, partition: 'cus_1' });
    const theirs = fakeRequest({ identity: { mode: 'signedIn', user: { id: 'cus_2', name: 'Other' } }, partition: 'cus_2' });
    const conversation = t.store.createConversation('cus_1', { title: 'Mine' });
    const project = t.store.createProject('cus_1', 'Repo');
    const agent = t.store.putAgent('cus_1', { spec: { graphId: 'g1' }, origin: 'local' });

    expect(await known.conversation(conversation.id, mine)).toBe(true);
    expect(await known.conversation(conversation.id, theirs)).toBe(false);
    expect(await known.conversation('nope', mine)).toBe(false);
    expect(await known.project(project.id, mine)).toBe(true);
    expect(await known.project(project.id, theirs)).toBe(false);
    expect(await known.agent(agent.id, mine)).toBe(true);
    expect(await known.agent(agent.id, theirs)).toBe(false);
    expect(await known.agent('bundled:claude-code', theirs)).toBe(true);
    expect(await known.run('r1', mine)).toBe(false);
    expect(await known.responseMessage('m1', mine)).toBe(false);
  });

  it("knows the request partition's live instructions (UA-547)", async () => {
    const known = knownIdsFrom(t.store);
    const mine = fakeRequest({ identity: SIGNED_IN, partition: 'cus_1' });
    const theirs = fakeRequest({ identity: { mode: 'signedIn', user: { id: 'cus_2', name: 'Other' } }, partition: 'cus_2' });
    t.store.putInstruction('cus_1', { id: 'i1', snapshot: { id: 'i1', version: 1, name: 'I', instruction: 't' }, origin: 'local' });
    expect(await known.instruction('i1', mine)).toBe(true);
    expect(await known.instruction('i1', theirs)).toBe(false);
    t.store.deleteInstruction('cus_1', 'i1');
    expect(await known.instruction('i1', mine)).toBe(false);
  });

  it('knows a run and its response message while the orchestrator runs it, so a signed-in reattach, resume or cancel stays here', async () => {
    const runs = localRuns(t.store);
    const known = knownIdsFrom(t.store, runs.orchestrator);
    const mine = fakeRequest({ identity: SIGNED_IN, partition: 'cus_1' });
    expect(await known.run('run_x', mine)).toBe(false);
    const response = await runs.orchestrator.generate(fakeRequest({
      method: 'POST', path: '/v1/generate-text-stream', identity: SIGNED_IN, partition: 'cus_1',
      body: { aiConfig: { aiVendor: 'OPENAI' }, prompt: { prompt: 'Fix it' }, agentId: 'bundled:codex', generationId: 'gen-1' },
    }));
    expect(response.status).toBe(200);
    const responseMessageId = response.headers.get('X-Response-Message-Id')!;
    const { runId } = runs.orchestrator.activeRun(response.headers.get('X-Conversation-Id')!)!;
    expect(await known.run(runId, mine)).toBe(true);
    const routes = buildRoutes(known);
    expect(await known.responseMessage(responseMessageId, mine)).toBe(true);
    expect(await known.responseMessage('gen-1', mine)).toBe(true);
    const cancel = await matchRoute(routes, fakeRequest({ method: 'POST', path: '/v1/generations/cancel', query: { responseMessageId }, identity: SIGNED_IN, partition: 'cus_1', body: {} }));
    expect(cancel?.route).toMatchObject({ class: 'local', handlerName: 'generate.cancel' });
    const elsewhere = await matchRoute(routes, fakeRequest({ method: 'POST', path: '/v1/generations/cancel', query: { responseMessageId: 'theirs' }, identity: SIGNED_IN, partition: 'cus_1', body: {} }));
    expect(elsewhere?.route).toMatchObject({ class: 'forward' });
    const reattach = await matchRoute(routes, fakeRequest({ path: `/v1/runs/${runId}/stream`, identity: SIGNED_IN, partition: 'cus_1' }));
    expect(reattach?.route).toMatchObject({ class: 'local', handlerName: 'runs.reattach' });
    runs.orchestrator.cancel(responseMessageId);
    await response.body!.cancel();
  });

  it('sends a signed-in request for a stored conversation to the local handler, and an unknown one to the server', async () => {
    const routes = buildRoutes(knownIdsFrom(t.store));
    const conversation = t.store.createConversation('cus_1', { title: 'Mine' });
    const local = await matchRoute(routes, fakeRequest({ path: '/v1/chat', query: { conversationId: conversation.id }, identity: SIGNED_IN, partition: 'cus_1' }));
    expect(local?.route).toMatchObject({ class: 'local', handlerName: 'conversations.get' });
    const remote = await matchRoute(routes, fakeRequest({ path: '/v1/chat', query: { conversationId: 'elsewhere' }, identity: SIGNED_IN, partition: 'cus_1' }));
    expect(remote?.route).toMatchObject({ class: 'forward' });
    const bundled = await matchRoute(routes, fakeRequest({ path: '/v1/agents/bundled:claude-code', identity: SIGNED_IN, partition: 'cus_1' }));
    expect(bundled?.route).toMatchObject({ class: 'local', handlerName: 'agents.get' });
  });
});
