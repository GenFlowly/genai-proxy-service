import { conversationHandlers, titleFromPrompt } from '../../../src/facade/handlers/conversations';
import type { Handler } from '../../../src/facade/types';
import { CURSOR_KEYS } from '../../../src/store/buildStore';
import { call, expectShape, proxyShape, tempStore } from './fakeRequest';

const CHAT_KEY = 'chat:9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
/** A run's activity as the Mac stored it before UA-555: a bundled step's start naming the chat's folder key, then a step naming its own workspace. */
const OLD_LOG = JSON.stringify([
  { v: 2, at: 0, type: 'turn.start', steps: [{ node: 'code', name: 'Claude Code', kind: 'coding' }] },
  { v: 2, at: 1, type: 'step.start', id: 'code:1', kind: 'coding', node: 'code', name: 'Claude Code', node_type: 'CODING_AGENT', agent: 'claude-code', workspace: CHAT_KEY, saves: 'coding_result' },
  { v: 2, at: 2, type: 'step.start', id: 'site:1', kind: 'coding', node: 'site', name: 'Fix it on the Mac', node_type: 'CODING_AGENT', agent: 'codex', workspace: 'website' },
]);

describe('the conversation handlers', () => {
  let t: ReturnType<typeof tempStore>;
  let h: Record<string, Handler>;
  const local = 'local';

  beforeEach(() => {
    t = tempStore();
    h = conversationHandlers(t.store);
  });
  afterEach(() => t.cleanup());

  function seeded() {
    const project = t.store.createProject(local, 'Repo');
    const a = t.store.createConversation(local, { title: 'A', projectId: project.id });
    const u = t.store.appendMessage(local, { conversationId: a.id, role: 'user', content: 'first line\nsecond line' });
    const r = t.store.appendMessage(local, { conversationId: a.id, role: 'assistant', content: 'done', previousMessageId: u.id, aiVendor: 'claude-code', model: 'opus', activityJson: '[{"type":"phase","name":"claimed"}]' });
    const b = t.store.createConversation(local, { title: 'B' });
    const c = t.store.createConversation(local, { title: null });
    return { project, a, b, c, u, r };
  }

  it('lists the build space, newest first, in the proxy\'s page shape with its cursor', async () => {
    const { a, b, c, project } = seeded();
    const first = await call(h['conversations.list'], { query: { space: 'build', pageSize: '2' } });
    expect(first.status).toBe(200);
    expectShape(first.body, proxyShape('conversationsPage'));
    const page = first.body as { conversations: { conversationId: string; title: string | null; projectName: string | null; unread: boolean; vendors: string[] | null; space: string }[]; lastEvaluatedKey: string | null };
    expect(page.conversations.map((x) => x.conversationId)).toEqual([c.id, b.id]);
    expect(Object.keys(JSON.parse(page.lastEvaluatedKey!)).sort()).toEqual([...CURSOR_KEYS.conversations].sort());
    const second = await call(h['conversations.list'], { query: { space: 'build', pageSize: '2', lastEvaluatedKey: page.lastEvaluatedKey! } });
    const rest = second.body as typeof page;
    expect(rest.conversations.map((x) => x.conversationId)).toEqual([a.id]);
    expect(rest.conversations[0]).toMatchObject({ title: 'A', projectName: 'Repo', projectId: project.id, unread: true, vendors: ['claude-code'], space: 'build', role: 'OWNER', archivedAt: null });
    expect(rest.lastEvaluatedKey).toBeNull();
    expect(((await call(h['conversations.list'], { query: { pageSize: '500' } })).body as typeof page).conversations.length).toBe(3);
  });

  it('shows only the partition\'s conversations and hides tombstoned ones', async () => {
    const { b } = seeded();
    t.store.createConversation('cust_1', { title: 'theirs' });
    expect((await call(h['conversations.delete'], { method: 'DELETE' }, { conversationId: b.id })).body).toEqual({ status: 'success' });
    const page = (await call(h['conversations.list'])).body as { conversations: { title: string | null }[] };
    expect(page.conversations.map((x) => x.title)).toEqual([null, 'A']);
    const theirs = (await call(h['conversations.list'], { partition: 'cust_1' })).body as { conversations: { title: string }[] };
    expect(theirs.conversations.map((x) => x.title)).toEqual(['theirs']);
    const gone = await call(h['conversations.delete'], { method: 'DELETE' }, { conversationId: b.id });
    expect(gone.status).toBe(403);
    expectShape(gone.body, proxyShape('error'));
    expect(gone.body).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('lists pinned conversations most recently pinned first and marks unread ones', async () => {
    const { a, b } = seeded();
    expect((await call(h['conversations.pin'], { method: 'POST', query: { conversationId: a.id } })).body).toEqual({ status: 'success' });
    expect((await call(h['conversations.pin'], { method: 'POST', query: { conversationId: b.id } })).body).toEqual({ status: 'success' });
    const pinned = (await call(h['conversations.listPinned'], { query: { space: 'build' } })).body as { conversations: { conversationId: string; unread: boolean; pinnedAt: string | null }[]; lastEvaluatedKey: string | null };
    expectShape(pinned, proxyShape('conversationsPage'));
    expect(pinned.conversations.map((x) => x.conversationId)).toEqual([b.id, a.id]);
    expect(pinned.conversations[1].unread).toBe(true);
    expect((await call(h['conversations.markRead'], { method: 'POST', query: { conversationId: a.id } })).body).toEqual({ status: 'success' });
    expect((await call(h['conversations.unpin'], { method: 'POST', query: { conversationId: b.id } })).body).toEqual({ status: 'success' });
    const after = (await call(h['conversations.listPinned'])).body as typeof pinned;
    expect(after.conversations.map((x) => [x.conversationId, x.unread])).toEqual([[a.id, false]]);
    expect((await call(h['conversations.pin'], { method: 'POST' })).status).toBe(400);
    expect((await call(h['conversations.pin'], { method: 'POST', query: { conversationId: 'nope' } })).status).toBe(403);
    expect((await call(h['conversations.markRead'], { method: 'POST', query: { conversationId: 'nope' } })).body).toEqual({ status: 'success' });
  });

  it('serves a run stored before UA-555 as a new one reads: no folder key on its step, a workspace a step names kept; the row stays as stored', async () => {
    const a = t.store.createConversation(local, { title: 'Old run' });
    const u = t.store.appendMessage(local, { conversationId: a.id, role: 'user', content: 'Add a line.' });
    const r = t.store.appendMessage(local, { conversationId: a.id, role: 'assistant', content: 'Added.', previousMessageId: u.id, aiVendor: 'claude-code', activityJson: OLD_LOG });
    const read = await call(h['conversations.get'], { path: '/v1/chat', query: { conversationId: a.id } });
    const turn = (read.body as { promptAndResponseList: { responses: { activity: Record<string, unknown>[] }[] }[] }).promptAndResponseList[0];
    const starts = turn.responses[0].activity.filter((e) => e.type === 'step.start');
    expect(starts[0]).toMatchObject({ id: 'code:1', agent: 'claude-code', name: 'Claude Code' });
    expect(starts[0]).not.toHaveProperty('workspace');
    expect(starts[1]).toMatchObject({ id: 'site:1', workspace: 'website' });
    expect(JSON.stringify(read.body)).not.toContain(CHAT_KEY);
    expect(t.store.message(local, r.id)!.activityJson).toBe(OLD_LOG);
  });

  it('shows a run the Mac is in the middle of as the proxy does: an in-flight placeholder on the last turn and pendingRunId, skipped once the reply landed', async () => {
    const { a, r } = seeded();
    let active: { runId: string; responseMessageId: string; vendor: string; model: string | null } | null = null;
    const mid = conversationHandlers(t.store, { activeRun: (id) => (id === a.id ? active : null) });
    const read = () => call(mid['conversations.get'], { path: '/v1/chat', query: { conversationId: a.id } });
    expect((await read()).body).toMatchObject({ pendingRunId: null });

    const u2 = t.store.appendMessage(local, { conversationId: a.id, role: 'user', content: 'again', previousMessageId: r.id });
    active = { runId: 'run_1', responseMessageId: 'resp_1', vendor: 'codex', model: null };
    const running = await read();
    expectShape(running.body, proxyShape('conversation'));
    const body = running.body as { pendingRunId: string | null; promptAndResponseList: { promptMessageId: string; responses: Record<string, unknown>[] }[] };
    expect(body.pendingRunId).toBe('run_1');
    expect(body.promptAndResponseList[0].responses).toHaveLength(1);
    const [turn] = body.promptAndResponseList.slice(-1);
    expect(turn.promptMessageId).toBe(u2.id);
    expect(turn.responses).toHaveLength(1);
    expect(turn.responses[0]).toMatchObject({ messageId: 'resp_1', runId: 'run_1', inFlight: true, text: '', aiVendor: 'codex', model: null, conversationId: a.id, activity: null, learnedFacts: [] });
    expect(Object.keys(turn.responses[0]).sort()).toEqual(Object.keys(body.promptAndResponseList[0].responses[0]).sort());

    t.store.appendMessage(local, { id: 'resp_1', conversationId: a.id, role: 'assistant', content: 'done again', previousMessageId: u2.id, aiVendor: 'codex' });
    const landed = (await read()).body as { pendingRunId: string | null; promptAndResponseList: { responses: { messageId: string; inFlight: boolean }[] }[] };
    expect(landed.promptAndResponseList.at(-1)!.responses).toEqual([expect.objectContaining({ messageId: 'resp_1', inFlight: false, text: 'done again' })]);
    expect(landed.pendingRunId).toBe('run_1');
  });

  it('answers a conversation read with the proxy\'s turns: prompts, responses with their activity, title and space', async () => {
    const { a, u, r } = seeded();
    t.store.appendMessage(local, { conversationId: a.id, role: 'user', content: 'again' });
    const read = await call(h['conversations.get'], { path: '/v1/chat', query: { conversationId: a.id } });
    expect(read.status).toBe(200);
    expectShape(read.body, proxyShape('conversation'));
    const body = read.body as { promptAndResponseList: { prompt: { prompt: string }; responses: { messageId: string; text: string; aiVendor: string; model: string; activity: unknown; learnedFacts: unknown[] }[]; promptMessageId: string; promptCreatedAt: string; sender: { customerId: string; name: string } }[]; title: string; space: string; role: string; contentWithheld: boolean };
    expect(body.title).toBe('A');
    expect(body.space).toBe('build');
    expect(body.role).toBe('OWNER');
    expect(body.contentWithheld).toBe(false);
    expect(body.promptAndResponseList.length).toBe(2);
    const [turn, next] = body.promptAndResponseList;
    expect(turn.prompt.prompt).toBe('first line\nsecond line');
    expect(turn.promptMessageId).toBe(u.id);
    expect(turn.promptCreatedAt).toBe(u.createdAt);
    expect(turn.sender).toEqual({ customerId: 'local', name: 'This Mac', picture: null });
    expect(turn.responses).toHaveLength(1);
    expect(turn.responses[0]).toMatchObject({ messageId: r.id, text: 'done', aiVendor: 'claude-code', model: 'opus', activity: [{ type: 'phase', name: 'claimed' }], learnedFacts: [], inFlight: false, error: null });
    expect(next.responses).toEqual([]);
    expect((await call(h['conversations.get'], { path: '/v1/chat' })).status).toBe(400);
    const denied = await call(h['conversations.get'], { path: '/v1/chat', query: { conversationId: a.id }, partition: 'cust_1' });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('titles a conversation without a model: the body\'s title, else the prompt\'s first line, else the first message; a title it has is kept', async () => {
    const { a, c } = seeded();
    expect(titleFromPrompt('\n\n  Fix the build  \nmore')).toBe('Fix the build');
    expect(titleFromPrompt('   ')).toBeNull();
    expect(titleFromPrompt('x'.repeat(300))!.length).toBe(200);
    const kept = await call(h['conversations.setTitle'], { body: { conversationId: a.id, prompt: 'something else', instructionName: null } });
    expectShape(kept.body, proxyShape('title'));
    expect(kept.body).toEqual({ title: 'A' });
    const fromPrompt = await call(h['conversations.setTitle'], { body: { conversationId: c.id, prompt: '  Add tests\nfor the store' } });
    expect(fromPrompt.body).toEqual({ title: 'Add tests' });
    expect(t.store.conversation(local, c.id)!.title).toBe('Add tests');
    const d = t.store.createConversation(local);
    expect((await call(h['conversations.setTitle'], { body: { conversationId: d.id, prompt: '', title: '  Given  ' } })).body).toEqual({ title: 'Given' });
    const e = t.store.createConversation(local);
    t.store.appendMessage(local, { conversationId: e.id, role: 'user', content: 'From the message' });
    expect((await call(h['conversations.setTitle'], { body: { conversationId: e.id, prompt: '' } })).body).toEqual({ title: 'From the message' });
    const f = t.store.createConversation(local);
    expect((await call(h['conversations.setTitle'], { body: { conversationId: f.id, prompt: '' } })).body).toEqual({ title: null });
    expect((await call(h['conversations.setTitle'], { body: { conversationId: 'nope', prompt: 'x' } })).status).toBe(403);
    expect((await call(h['conversations.setTitle'], { body: 'not json' })).status).toBe(400);
  });

  it('forks at a message: the copies up to it, the parent named, the proxy\'s shape', async () => {
    const { a, u, r, project } = seeded();
    t.store.appendMessage(local, { conversationId: a.id, role: 'user', content: 'after the fork point' });
    const forked = await call(h['conversations.fork'], { method: 'POST', query: { conversationId: a.id, messageId: r.id } });
    expect(forked.status).toBe(200);
    expectShape(forked.body, proxyShape('fork'));
    const body = forked.body as { conversationId: string; title: string; parentConversationId: string; projectId: string | null; space: string };
    expect(body).toMatchObject({ title: 'Forked A', parentConversationId: a.id, projectId: project.id, space: 'build' });
    const copies = t.store.messages(local, body.conversationId);
    expect(copies.map((m) => [m.content, m.forkedFromMessageId])).toEqual([['first line\nsecond line', u.id], ['done', r.id]]);
    const listed = (await call(h['conversations.list'])).body as { conversations: { conversationId: string; parentConversationId: string | null }[] };
    expect(listed.conversations[0]).toMatchObject({ conversationId: body.conversationId, parentConversationId: a.id });
    expect((await call(h['conversations.fork'], { method: 'POST', query: { conversationId: a.id } })).status).toBe(400);
    expect((await call(h['conversations.fork'], { method: 'POST', query: { conversationId: 'nope', messageId: r.id } })).status).toBe(403);
    const missing = await call(h['conversations.fork'], { method: 'POST', query: { conversationId: a.id, messageId: 'nope' } });
    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({ code: 'CONVERSATION_MESSAGE_NOT_FOUND', params: { messageId: 'nope', conversationId: a.id } });
  });
});
