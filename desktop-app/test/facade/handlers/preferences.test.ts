import { preferenceHandlers } from '../../../src/facade/handlers/preferences';
import type { Handler } from '../../../src/facade/types';
import { call, expectShape, fakeRequest, proxyShape, tempStore } from './fakeRequest';

describe('the coding preference handlers', () => {
  let t: ReturnType<typeof tempStore>;
  let h: Record<string, Handler>;
  const local = 'local';

  beforeEach(() => {
    t = tempStore();
    h = preferenceHandlers(t.store, (_partition, id) => (id === 'bundled:codex' ? 'Codex' : null));
  });
  afterEach(() => t.cleanup());

  it('saves, lists and gets with the target\'s name, in the proxy\'s shapes', async () => {
    const project = t.store.createProject(local, 'Repo');
    const chat = t.store.createConversation(local, { title: 'Fix it', projectId: project.id });
    const server = t.store.createLocalServer(local, { name: 'gh', command: 'npx', args: [], secretNames: [] });
    const saved = await call(h['preferences.save'], { method: 'PUT', body: { level: 'edit', mcpServers: [{ kind: 'local', id: server.id }, { kind: 'connector', id: 'deepwiki' }, { kind: 'local', id: server.id }] } }, { scope: 'chat', id: chat.id });
    expect(saved.status).toBe(200);
    expectShape(saved.body, proxyShape('preference'));
    expect(saved.body).toMatchObject({ scope: 'chat', id: chat.id, level: 'edit', setBy: 'local', name: 'Fix it', mcpServers: [{ kind: 'local', id: server.id }, { kind: 'connector', id: 'deepwiki' }] });
    const levelOnly = await call(h['preferences.save'], { method: 'PUT', body: { level: 'read' } }, { scope: 'chat', id: chat.id });
    expect(levelOnly.body).toMatchObject({ level: 'read', mcpServers: [{ kind: 'local', id: server.id }, { kind: 'connector', id: 'deepwiki' }] });
    expect((await call(h['preferences.save'], { method: 'PUT', body: { level: 'edit_and_run' } }, { scope: 'project', id: project.id })).body).toMatchObject({ name: 'Repo' });
    expect((await call(h['preferences.save'], { method: 'PUT', body: { level: 'edit' } }, { scope: 'agent', id: 'bundled:codex' })).body).toMatchObject({ name: 'Codex' });
    const list = await call(h['preferences.list']);
    expectShape(list.body, proxyShape('preferences'));
    expect((list.body as { preferences: { scope: string; name: string }[] }).preferences.map((p) => [p.scope, p.name])).toEqual([['agent', 'Codex'], ['project', 'Repo'], ['chat', 'Fix it']]);
    const got = await call(h['preferences.get'], {}, { scope: 'chat', id: chat.id });
    expectShape(got.body, proxyShape('preference'));
    expect((await call(h['preferences.list'], { partition: 'cust_1' })).body).toEqual({ preferences: [] });
  });

  it('refuses what the proxy refuses: scope, level, a missing target, a server kind, an unknown local server', async () => {
    const chat = t.store.createConversation(local);
    const bad = async (params: Record<string, string>, body: unknown) => call(h['preferences.save'], { method: 'PUT', body }, params);
    expect(await bad({ scope: 'room', id: 'x' }, { level: 'edit' })).toMatchObject({ status: 400, body: { code: 'CODING_PREFERENCE_SCOPE_INVALID', params: { scope: 'room' } } });
    expect(await bad({ scope: 'chat', id: chat.id }, { level: 'admin' })).toMatchObject({ status: 400, body: { code: 'CODING_PREFERENCE_LEVEL_INVALID', params: { level: 'admin' } } });
    expect(await bad({ scope: 'chat', id: chat.id }, { nope: true })).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST_FORMAT' } });
    expect(await bad({ scope: 'chat', id: 'nope' }, { level: 'edit' })).toMatchObject({ status: 404, body: { code: 'CONVERSATION_NOT_FOUND' } });
    expect(await bad({ scope: 'project', id: 'nope' }, { level: 'edit' })).toMatchObject({ status: 404, body: { code: 'PROJECT_NOT_FOUND' } });
    expect(await bad({ scope: 'agent', id: 'nope' }, { level: 'edit' })).toMatchObject({ status: 404, body: { code: 'AGENT_GRAPH_NOT_FOUND', params: { graphId: 'nope' } } });
    expect(await bad({ scope: 'chat', id: chat.id }, { level: 'edit', mcpServers: [{ kind: 'remote', id: 'x' }] })).toMatchObject({ status: 400, body: { code: 'CODING_MCP_SERVER_KIND_INVALID', params: { kind: 'remote' } } });
    expect(await bad({ scope: 'chat', id: chat.id }, { level: 'edit', mcpServers: [{ kind: 'local', id: 'lms_nope' }] })).toMatchObject({ status: 404, body: { code: 'CODING_MCP_SERVER_NOT_FOUND', params: { id: 'lms_nope' } } });
    expect(await bad({ scope: 'chat', id: chat.id }, { level: 'edit', mcpServers: 'all' })).toMatchObject({ status: 400 });
    expect(await call(h['preferences.get'], {}, { scope: 'chat', id: chat.id })).toMatchObject({ status: 404, body: { code: 'CODING_PREFERENCE_NOT_FOUND', params: { scope: 'chat' } } });
    expect(await call(h['preferences.get'], {}, { scope: 'room', id: chat.id })).toMatchObject({ status: 400 });
    expect(t.store.preferences(local)).toEqual([]);
  });

  it('clears with 204 once, and the run\'s level comes from the chat before the project, as CodingPreferenceService resolves it', async () => {
    const project = t.store.createProject(local, 'P');
    const chat = t.store.createConversation(local, { projectId: project.id });
    await call(h['preferences.save'], { method: 'PUT', body: { level: 'edit_and_run' } }, { scope: 'project', id: project.id });
    expect(t.store.resolvePreference(local, { conversationId: chat.id })).toMatchObject({ level: 'edit_and_run', source: 'project' });
    await call(h['preferences.save'], { method: 'PUT', body: { level: 'read' } }, { scope: 'chat', id: chat.id });
    expect(t.store.resolvePreference(local, { conversationId: chat.id })).toMatchObject({ level: 'read', source: 'chat' });
    const cleared = await h['preferences.clear'](fakeRequest({ method: 'DELETE' }), { scope: 'chat', id: chat.id });
    expect(cleared.status).toBe(204);
    expect(await cleared.text()).toBe('');
    expect(t.store.resolvePreference(local, { conversationId: chat.id })).toMatchObject({ level: 'edit_and_run', source: 'project' });
    expect(await call(h['preferences.clear'], { method: 'DELETE' }, { scope: 'chat', id: chat.id })).toMatchObject({ status: 404, body: { code: 'CODING_PREFERENCE_NOT_FOUND' } });
    expect(await call(h['preferences.clear'], { method: 'DELETE' }, { scope: 'room', id: chat.id })).toMatchObject({ status: 400 });
  });
});
