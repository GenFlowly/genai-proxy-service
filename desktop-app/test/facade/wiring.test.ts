import { emptyHandlers as hostEmptyHandlers } from '../../src/facade/empties';
import { HandlerRegistry } from '../../src/facade/registry';
import { buildRoutes, matchRoute } from '../../src/facade/routes';
import type { HostIdentity, Route } from '../../src/facade/types';
import { knownIdsFrom, ROUTE_ALIASES, wireBuildHandlers } from '../../src/facade/wiring';
import { fakeRequest, FakeRequestInit, tempStore } from './handlers/fakeRequest';

/** The local routes whose handlers other agents are still building; every other local route answers from the store. */
const STILL_BUILDING = [
  'generate.stream', 'generate.text', 'generate.cancel',
  'runs.reattach', 'runs.resume',
  'jobs.record', 'jobs.diff',
  'search.unified',
  'agents.create', 'agents.update', 'agents.delete', 'agents.validation', 'agents.fork', 'agents.export',
  'versioning.agents',
];

const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: { id: 'cus_1', name: 'Neel' } };

describe('wireBuildHandlers', () => {
  let t: ReturnType<typeof tempStore>;
  let registry: HandlerRegistry;
  let routes: Route[];

  beforeEach(() => {
    t = tempStore();
    registry = new HandlerRegistry();
    wireBuildHandlers(registry, t.store);
    routes = buildRoutes(knownIdsFrom(t.store));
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

  it('sends a signed-in request for a stored conversation to the local handler, and an unknown one to the server', async () => {
    const routes = buildRoutes(knownIdsFrom(t.store));
    const conversation = t.store.createConversation('cus_1', { title: 'Mine' });
    const local = await matchRoute(routes, fakeRequest({ path: `/v1/conversation/${conversation.id}`, identity: SIGNED_IN, partition: 'cus_1' }));
    expect(local?.route).toMatchObject({ class: 'local', handlerName: 'conversations.get' });
    const remote = await matchRoute(routes, fakeRequest({ path: '/v1/conversation/elsewhere', identity: SIGNED_IN, partition: 'cus_1' }));
    expect(remote?.route).toMatchObject({ class: 'forward' });
    const bundled = await matchRoute(routes, fakeRequest({ path: '/v1/agents/bundled:claude-code', identity: SIGNED_IN, partition: 'cus_1' }));
    expect(bundled?.route).toMatchObject({ class: 'local', handlerName: 'agents.get' });
  });
});
