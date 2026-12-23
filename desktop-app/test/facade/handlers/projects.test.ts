import { projectHandlers } from '../../../src/facade/handlers/projects';
import type { Handler } from '../../../src/facade/types';
import { call, expectShape, proxyShape, tempStore } from './fakeRequest';

describe('the project handlers', () => {
  let t: ReturnType<typeof tempStore>;
  let h: Record<string, Handler>;
  const local = 'local';

  beforeEach(() => {
    t = tempStore();
    h = projectHandlers(t.store);
  });
  afterEach(() => t.cleanup());

  it('creates a project in the build space only, with the proxy\'s name rules and shape', async () => {
    const created = await call(h['projects.create'], { body: { name: '  Repo  ', space: 'build' } });
    expect(created.status).toBe(200);
    expectShape(created.body, proxyShape('project'));
    expect(created.body).toMatchObject({ name: 'Repo', space: 'build' });
    const chat = await call(h['projects.create'], { body: { name: 'Chat one', space: 'chat' } });
    expect(chat.status).toBe(400);
    expectShape(chat.body, proxyShape('error'));
    expect(chat.body).toMatchObject({ code: 'SPACE_INVALID', params: { space: 'chat' } });
    expect((await call(h['projects.create'], { body: { name: 'No space' } })).status).toBe(400);
    expect((await call(h['projects.create'], { body: { name: '   ', space: 'build' } })).body).toMatchObject({ code: 'PROJECT_NAME_BLANK' });
    expect((await call(h['projects.create'], { body: { name: 'x'.repeat(101), space: 'build' } })).body).toMatchObject({ code: 'PROJECT_NAME_TOO_LONG', params: { max: '100' } });
    expect((await call(h['projects.create'], { body: 'nope' })).status).toBe(400);
    expect(t.store.projects(local).map((p) => p.name)).toEqual(['Repo']);
  });

  it('lists most recently updated first, renames and deletes, each in the proxy\'s shape', async () => {
    const one = t.store.createProject(local, 'one');
    const two = t.store.createProject(local, 'two');
    t.store.createProject('cust_1', 'theirs');
    const list = await call(h['projects.list'], { query: { space: 'build' } });
    expectShape(list.body, proxyShape('projects'));
    expect((list.body as { projects: { name: string }[] }).projects.map((p) => p.name)).toEqual(['two', 'one']);
    const renamed = await call(h['projects.rename'], { method: 'POST', query: { projectId: one.id }, body: { name: ' uno ' } });
    expectShape(renamed.body, proxyShape('status'));
    expect((await call(h['projects.list'])).body).toMatchObject({ projects: [{ name: 'uno' }, { name: 'two' }] });
    expect((await call(h['projects.rename'], { method: 'POST', query: { projectId: one.id }, body: { name: '' } })).body).toMatchObject({ code: 'PROJECT_NAME_BLANK' });
    expect((await call(h['projects.rename'], { method: 'POST', query: { projectId: 'nope' }, body: { name: 'x' } })).status).toBe(404);
    expect((await call(h['projects.rename'], { method: 'POST', body: { name: 'x' } })).status).toBe(400);
    const c = t.store.createConversation(local, { projectId: two.id });
    expect((await call(h['projects.delete'], { method: 'DELETE', query: { projectId: two.id } })).body).toEqual({ status: 'success' });
    expect(t.store.conversation(local, c.id)!.projectId).toBeNull();
    const again = await call(h['projects.delete'], { method: 'DELETE', query: { projectId: two.id } });
    expect(again.status).toBe(404);
    expect(again.body).toMatchObject({ code: 'PROJECT_NOT_FOUND' });
    expect((await call(h['projects.list'], { partition: 'cust_1' })).body).toMatchObject({ projects: [{ name: 'theirs' }] });
  });

  it('assigns and unassigns a conversation, and pages a project\'s conversations like the history list', async () => {
    const project = t.store.createProject(local, 'P');
    const a = t.store.createConversation(local, { title: 'a' });
    const b = t.store.createConversation(local, { title: 'b' });
    expect((await call(h['projects.assign'], { method: 'POST', query: { conversationId: a.id, projectId: project.id } })).body).toEqual({ status: 'success' });
    expect((await call(h['projects.assign'], { method: 'POST', query: { conversationId: b.id, projectId: project.id } })).body).toEqual({ status: 'success' });
    expect((await call(h['projects.assign'], { method: 'POST', query: { conversationId: a.id } })).status).toBe(400);
    expect((await call(h['projects.assign'], { method: 'POST', query: { conversationId: 'nope', projectId: project.id } })).status).toBe(403);
    expect((await call(h['projects.assign'], { method: 'POST', query: { conversationId: a.id, projectId: 'nope' } })).body).toMatchObject({ code: 'PROJECT_NOT_FOUND' });
    const page = await call(h['projects.listConversations'], { query: { projectId: project.id, pageSize: '1', space: 'build' } });
    expectShape(page.body, proxyShape('conversationsPage'));
    const body = page.body as { conversations: { conversationId: string; projectName: string }[]; lastEvaluatedKey: string | null };
    expect(body.conversations.map((c) => c.conversationId)).toEqual([b.id]);
    expect(body.conversations[0].projectName).toBe('P');
    const rest = (await call(h['projects.listConversations'], { query: { projectId: project.id, pageSize: '1', lastEvaluatedKey: body.lastEvaluatedKey! } })).body as typeof body;
    expect(rest.conversations.map((c) => c.conversationId)).toEqual([a.id]);
    expect(rest.lastEvaluatedKey).toBeNull();
    expect((await call(h['projects.listConversations'])).status).toBe(400);
    expect((await call(h['projects.unassign'], { method: 'POST', query: { conversationId: a.id } })).body).toEqual({ status: 'success' });
    expect(t.store.conversation(local, a.id)!.projectId).toBeNull();
    expect((await call(h['projects.unassign'], { method: 'POST', query: { conversationId: 'nope' } })).status).toBe(403);
    expect((await call(h['projects.listConversations'], { query: { projectId: project.id }, partition: 'cust_1' })).body).toEqual({ conversations: [], lastEvaluatedKey: null });
  });
});
