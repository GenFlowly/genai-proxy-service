import fs from 'fs';
import path from 'path';
import { PUSHED_TABLES } from '../store/buildStore';
import { codingAgentSpec, Harness, harness, LOCAL, NOW, OTHER, settle, synced, USER } from '../../test/sync/harness';
import { offlineLine } from '../main/menu';
import { ATTACH_NOTE_FILE } from './attach';
import { BACKOFF_MS, DEBOUNCE_MS, PERIODIC_MS, PROBE_MS, SYNC_CODES } from './syncEngine';

const SIGNED_IN = { mode: 'signedIn' as const, user: USER };
const P = USER.id;

const CHAT_KEY = 'chat:9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
/** A run's activity as the Mac stored it before UA-555: a bundled step's start naming the chat's folder key, then a step naming its own workspace. */
const OLD_LOG = JSON.stringify([
  { v: 2, at: 0, type: 'turn.start', steps: [{ node: 'code', name: 'Claude Code', kind: 'coding' }] },
  { v: 2, at: 1, type: 'step.start', id: 'code:1', kind: 'coding', node: 'code', name: 'Claude Code', node_type: 'CODING_AGENT', agent: 'claude-code', workspace: CHAT_KEY, saves: 'coding_result' },
  { v: 2, at: 2, type: 'step.start', id: 'site:1', kind: 'coding', node: 'site', name: 'Fix it on the Mac', node_type: 'CODING_AGENT', agent: 'codex', workspace: 'website' },
]);

describe('SyncEngine', () => {
  let h: Harness;
  afterEach(() => {
    h?.cleanup();
    h = undefined as unknown as Harness;
  });

  describe('push and pull', () => {
    it('pushes a local conversation with its messages and pulls what the server has, marking nothing pulled pending', async () => {
      h = await harness({ identity: SIGNED_IN });
      const theirs = '33333333-3333-4333-8333-333333333333';
      h.server.putConversation({ id: theirs, title: 'From the web', client: 'REACT_APP', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' });
      h.server.putMessage({ id: '44444444-4444-4444-8444-444444444444', conversationId: theirs, role: 'user', text: 'hello from the web', createdAt: '2026-12-01T00:00:01.000Z' });
      const mine = h.store.createConversation(P, { title: 'Fix the build' });
      const prompt = h.store.appendMessage(P, { conversationId: mine.id, role: 'user', content: 'fix it' });
      h.store.appendMessage(P, { conversationId: mine.id, role: 'assistant', content: 'done', previousMessageId: prompt.id, aiVendor: 'anthropic', model: 'claude' });

      h.engine.start();
      await synced(h);

      expect(h.server.conversations.get(mine.id)).toMatchObject({ title: 'Fix the build', client: 'MAC_APP' });
      expect([...h.server.messages.values()].filter((m) => m.conversationId === mine.id).map((m) => m.text)).toEqual(['fix it', 'done']);
      expect([...h.server.messages.values()].find((m) => m.text === 'done')?.aiConfig).toEqual([{ aiVendor: 'anthropic', model: 'claude' }]);
      const pulled = h.store.conversation(P, theirs)!;
      expect(pulled).toMatchObject({ title: 'From the web', origin: 'server' });
      expect(h.store.messages(P, theirs).map((m) => m.content)).toEqual(['hello from the web']);
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
      const status = h.engine.status();
      expect(status).toMatchObject({ account: P, phase: 'idle', online: true, pendingCount: 0, lastError: null });
      expect(status.lastSyncAt).toBe(new Date(NOW).toISOString());
      expect(h.store.syncState(P)?.cursor).toBe('6');
    });

    it('pushes a run stored before UA-555 as a new one reads: no folder key on its step, a workspace a step names kept; the row stays as stored', async () => {
      h = await harness({ identity: SIGNED_IN });
      const mine = h.store.createConversation(P, { title: 'Old run' });
      const prompt = h.store.appendMessage(P, { conversationId: mine.id, role: 'user', content: 'Add a line.' });
      const reply = h.store.appendMessage(P, { conversationId: mine.id, role: 'assistant', content: 'Added.', previousMessageId: prompt.id, aiVendor: 'claude-code', activityJson: OLD_LOG });
      h.engine.start();
      await synced(h);
      const pushed = h.server.messages.get(reply.id) as { activityJson?: string } | undefined;
      const log = JSON.parse(pushed!.activityJson!) as Record<string, unknown>[];
      const starts = log.filter((e) => e.type === 'step.start');
      expect(starts[0]).toMatchObject({ id: 'code:1', agent: 'claude-code' });
      expect(starts[0]).not.toHaveProperty('workspace');
      expect(starts[1]).toMatchObject({ id: 'site:1', workspace: 'website' });
      expect(JSON.stringify(h.server.pushes)).not.toContain(CHAT_KEY);
      expect(h.store.message(P, reply.id)!.activityJson).toBe(OLD_LOG);
    });

    it('advances the cursor: a second pull asks since the last one and brings only what changed', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.engine.start();
      await synced(h);
      const first = h.store.syncState(P)?.cursor;
      const id = '33333333-3333-4333-8333-333333333333';
      h.server.putConversation({ id, title: 'Later', createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' });

      await h.engine.syncNow();

      expect(h.server.pulls.map((p) => p.since)).toEqual([null, first]);
      expect(h.store.syncState(P)?.cursor).not.toBe(first);
      expect(h.store.conversation(P, id)?.title).toBe('Later');
    });

    it('keeps the marks and backs off 1 m, 5 m, 30 m, 2 h on a server error, then pushes when it comes back', async () => {
      h = await harness({ identity: SIGNED_IN, deps: { windowOpen: () => false } });
      h.server.failures = { status: 500, remaining: 3 };
      const mine = h.store.createConversation(P, { title: 'Waiting' });
      h.engine.start();
      await synced(h);

      expect(h.engine.status()).toMatchObject({ phase: 'backoff', pendingCount: 1, lastError: SYNC_CODES.SERVER_ERROR });
      expect(h.store.pendingChanges(P).build_conversations).toEqual([{ id: mine.id }]);
      expect(h.timers.pending()).toContain(BACKOFF_MS[0]);
      await h.timers.advance(BACKOFF_MS[0]);
      await synced(h);
      expect(h.timers.pending()).toContain(BACKOFF_MS[1]);
      await h.timers.advance(BACKOFF_MS[1]);
      await synced(h);
      expect(h.timers.pending()).toContain(BACKOFF_MS[2]);
      await h.timers.advance(BACKOFF_MS[2]);
      await synced(h);

      expect(h.server.conversations.get(mine.id)?.title).toBe('Waiting');
      expect(h.engine.status()).toMatchObject({ phase: 'idle', pendingCount: 0, lastError: null });
    });

    it('pushes again after a lost 200, and the server ends up with the row once', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.server.loseReplies = 1;
      const mine = h.store.createConversation(P, { title: 'Once' });
      h.store.appendMessage(P, { conversationId: mine.id, role: 'user', content: 'hi' });
      h.engine.start();
      await synced(h);

      expect(h.engine.status()).toMatchObject({ phase: 'offline', pendingCount: 2, lastError: SYNC_CODES.UNREACHABLE });
      await h.timers.advance(BACKOFF_MS[0]);
      await synced(h);

      expect(h.server.pushes).toHaveLength(2);
      expect(h.server.conversations.size).toBe(1);
      expect(h.server.messages.size).toBe(1);
      expect(h.engine.status()).toMatchObject({ phase: 'idle', pendingCount: 0 });
    });

    it('last writer wins both ways, by updatedAt', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.engine.start();
      await synced(h);
      const older = h.store.createConversation(P, { title: 'Mine, older' });
      const newer = h.store.createConversation(P, { title: 'Mine, newer' });
      h.server.putConversation({ id: older.id, title: 'Theirs, newer', createdAt: older.createdAt, updatedAt: new Date(NOW + 60_000).toISOString() });
      h.server.putConversation({ id: newer.id, title: 'Theirs, older', createdAt: newer.createdAt, updatedAt: new Date(NOW - 60_000).toISOString() });

      await h.engine.syncNow();

      expect(h.store.conversation(P, older.id)?.title).toBe('Theirs, newer');
      expect(h.server.conversations.get(older.id)?.title).toBe('Theirs, newer');
      expect(h.store.conversation(P, newer.id)?.title).toBe('Mine, newer');
      expect(h.server.conversations.get(newer.id)?.title).toBe('Mine, newer');
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });

    it('a tombstone wins over an edit, on either side', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.engine.start();
      await synced(h);
      const editedHere = h.store.createConversation(P, { title: 'Edited here' });
      const deletedHere = h.store.createConversation(P, { title: 'Deleted here' });
      await h.engine.syncNow();
      h.store.updateConversation(P, editedHere.id, { title: 'Edited here again' });
      h.store.deleteConversation(P, deletedHere.id);
      h.server.deleteConversation(editedHere.id, new Date(NOW - 1_000).toISOString());
      h.server.putConversation({ id: deletedHere.id, title: 'Edited there', createdAt: deletedHere.createdAt, updatedAt: new Date(NOW + 60_000).toISOString() });

      await h.engine.syncNow();

      expect(h.store.conversation(P, editedHere.id)).toBeNull();
      expect(h.server.conversations.get(editedHere.id)?.deletedAt).toBeTruthy();
      expect(h.store.conversation(P, deletedHere.id)).toBeNull();
      expect(h.server.conversations.get(deletedHere.id)?.deletedAt).toBeTruthy();
    });

    it('halts on 426 with Update required, keeps the marks, and ignores later writes until Sync now', async () => {
      h = await harness({ identity: SIGNED_IN, version: '0.3.0' });
      h.server.minimumVersion = '0.4.0';
      const mine = h.store.createConversation(P, { title: 'Stuck' });
      h.engine.start();
      await synced(h);

      expect(h.engine.status()).toMatchObject({ phase: 'halted', pendingCount: 1, lastError: SYNC_CODES.UPDATE_REQUIRED, nextRetryAt: null });
      expect(h.store.pendingChanges(P).build_conversations).toEqual([{ id: mine.id }]);
      expect(h.timers.pending()).toEqual([PERIODIC_MS]);
      h.store.updateConversation(P, mine.id, { title: 'Still stuck' });
      expect(h.timers.pending()).toEqual([PERIODIC_MS]);
      await h.timers.advance(PERIODIC_MS);
      expect(h.server.pushes).toHaveLength(0);

      h.server.minimumVersion = null;
      await h.engine.syncNow();
      expect(h.engine.status()).toMatchObject({ phase: 'idle', pendingCount: 0, lastError: null });
      expect(h.server.conversations.get(mine.id)?.title).toBe('Still stuck');
    });

    it('runs one sync at a time: a trigger during a run queues one more, and nothing is written twice', async () => {
      h = await harness({ identity: SIGNED_IN });
      const id = '33333333-3333-4333-8333-333333333333';
      h.server.putConversation({ id, title: 'Theirs', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' });
      for (let i = 0; i < 3; i++) h.server.putMessage({ id: `4444444${i}-4444-4444-8444-444444444444`, conversationId: id, text: `m${i}` });
      const mine = h.store.createConversation(P, { title: 'Mine' });
      h.store.appendMessage(P, { conversationId: mine.id, role: 'user', content: 'hi' });
      h.engine.start();
      const first = h.engine.syncNow();
      const second = h.engine.syncNow();
      const third = h.engine.syncNow();
      await Promise.all([first, second, third]);
      await synced(h);

      expect(h.store.messages(P, id)).toHaveLength(3);
      expect(h.store.messages(P, mine.id)).toHaveLength(1);
      expect(h.server.messages.size).toBe(4);
      expect(h.log.mock.calls.filter(([event]) => event === 'sync started')).toHaveLength(2);
    });
  });

  describe('triggers', () => {
    it('syncs 10 s after the last local write, the timer starting over with each write', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.engine.start();
      await synced(h);
      const mine = h.store.createConversation(P, { title: 'First' });
      expect(h.timers.pending()).toContain(DEBOUNCE_MS);
      await h.timers.advance(DEBOUNCE_MS - 1_000);
      expect(h.server.conversations.has(mine.id)).toBe(false);
      h.store.updateConversation(P, mine.id, { title: 'Second' });
      await h.timers.advance(DEBOUNCE_MS - 1_000);
      expect(h.server.conversations.has(mine.id)).toBe(false);
      await h.timers.advance(1_000);
      await synced(h);
      expect(h.server.conversations.get(mine.id)?.title).toBe('Second');
      expect(h.server.pushes).toHaveLength(1);
    });

    it('syncs every 5 minutes while the window is open, and not while it is closed', async () => {
      let open = true;
      h = await harness({ identity: SIGNED_IN, deps: { windowOpen: () => open } });
      h.engine.start();
      await synced(h);
      expect(h.server.pulls).toHaveLength(1);
      await h.timers.advance(PERIODIC_MS);
      await synced(h);
      expect(h.server.pulls).toHaveLength(2);
      open = false;
      await h.timers.advance(PERIODIC_MS);
      await synced(h);
      expect(h.server.pulls).toHaveLength(2);
    });

    it('a local write by another account is nobody’s trigger', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.engine.start();
      await synced(h);
      h.store.createConversation(OTHER.id, { title: 'Not mine' });
      h.store.createConversation('local', { title: 'Not mine either' });
      expect(h.timers.pending()).toEqual([PERIODIC_MS]);
    });

    it('with no connection: offline, a probe every 30 s, and a sync as soon as the origin answers', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.server.drops = 1;
      h.online.value = false;
      const mine = h.store.createConversation(P, { title: 'Offline write' });
      h.engine.start();
      await synced(h);

      expect(h.engine.status()).toMatchObject({ phase: 'offline', online: false, lastError: SYNC_CODES.UNREACHABLE, pendingCount: 1 });
      expect(h.timers.pending()).toEqual(expect.arrayContaining([PROBE_MS, BACKOFF_MS[0]]));
      await h.timers.advance(PROBE_MS);
      expect(h.server.pushes).toHaveLength(0);
      h.online.value = true;
      await h.timers.advance(PROBE_MS);
      await synced(h);
      expect(h.server.conversations.get(mine.id)?.title).toBe('Offline write');
      expect(h.engine.status()).toMatchObject({ phase: 'idle', online: true });
      expect(h.timers.pending()).toEqual([PERIODIC_MS - 2 * PROBE_MS]);
    });

    it('pulls before a local turn on a server-run conversation while online, and skips a Mac one', async () => {
      h = await harness({ identity: SIGNED_IN });
      const theirs = '33333333-3333-4333-8333-333333333333';
      h.server.putConversation({ id: theirs, title: 'Theirs', client: 'REACT_APP', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' });
      h.engine.start();
      await synced(h);
      const mine = h.store.createConversation(P, { title: 'Mine' });
      await h.engine.syncNow();
      const pulls = h.server.pulls.length;
      h.server.putMessage({ id: '44444444-4444-4444-8444-444444444444', conversationId: theirs, role: 'assistant', text: 'server reply' });

      await h.engine.pullBeforeTurn(mine.id);
      expect(h.server.pulls).toHaveLength(pulls);
      await h.engine.pullBeforeTurn(theirs);
      expect(h.server.pulls).toHaveLength(pulls + 1);
      expect(h.store.messages(P, theirs).map((m) => m.content)).toEqual(['server reply']);
    });
  });

  describe('agents and jobs', () => {
    it('pushes agents first, then rewrites the server ids on the agent, its conversations and jobs in one go before they are pushed', async () => {
      h = await harness({ identity: SIGNED_IN });
      const agent = h.store.putAgent(P, { spec: codingAgentSpec('placeholder'), origin: 'local' });
      const conversation = h.store.createConversation(P, { title: 'With my agent', agentId: agent.id });
      const job = h.store.putJob(P, { status: 'running', agentId: agent.id, conversationId: conversation.id });
      h.store.saveDraft(P, agent.id, { name: 'Draft' });
      h.store.addVersion(P, agent.id, agent.spec);
      h.store.savePreference(P, { scope: 'agent', id: agent.id, level: 'edit' });
      h.engine.start();
      await synced(h);

      const first = h.server.pushes[0] as Record<string, unknown[]>;
      expect(Object.keys(first)).toEqual(['agents']);
      const serverId = [...h.server.agents.keys()][0];
      expect(serverId).not.toBe(agent.id);
      expect(h.store.agent(P, agent.id)).toBeNull();
      expect(h.store.agent(P, serverId)).toMatchObject({ origin: 'local', spec: expect.objectContaining({ graphId: serverId }) });
      expect(h.store.conversation(P, conversation.id)?.agentId).toBe(serverId);
      expect(h.store.job(P, job.id)?.agentId).toBe(serverId);
      expect(h.store.draft(P, serverId)).toMatchObject({ draft: { name: 'Draft' } });
      expect(h.store.versions(P, serverId)).toHaveLength(1);
      expect(h.store.preference(P, 'agent', serverId)?.level).toBe('edit');
      const second = h.server.pushes[1] as { conversations: { agentId: string }[]; jobs: { record: { agentId: string } }[] };
      expect(second.conversations[0].agentId).toBe(serverId);
      expect(second.jobs[0].record.agentId).toBe(serverId);
      expect(h.server.conversations.get(conversation.id)?.agentId).toBe(serverId);
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });

    it('a lost reply to the agents push re-pushes without a duplicate: the server answers the same map', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.server.loseReplies = 1;
      const agent = h.store.putAgent(P, { spec: codingAgentSpec('placeholder'), origin: 'local' });
      h.store.createConversation(P, { title: 'With my agent', agentId: agent.id });
      h.engine.start();
      await synced(h);
      expect(h.engine.status().phase).toBe('offline');
      await h.timers.advance(BACKOFF_MS[0]);
      await synced(h);

      expect(h.server.agents.size).toBe(1);
      const serverId = [...h.server.agents.keys()][0];
      expect(h.store.agents(P).map((a) => a.id)).toEqual([serverId]);
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });

    it('writes a pulled agent whole with origin account, newer wins, and a deleted local agent or bundled id is never pushed', async () => {
      h = await harness({ identity: SIGNED_IN });
      const theirs = '55555555-5555-4555-8555-555555555555';
      h.server.putAgent({ id: theirs, updatedAt: '2026-12-01T00:00:00.000Z', spec: codingAgentSpec(theirs, 'Theirs') });
      const gone = h.store.putAgent(P, { spec: codingAgentSpec('gone'), origin: 'local' });
      h.store.deleteAgent(P, gone.id);
      h.engine.start();
      await synced(h);

      expect(h.store.agent(P, theirs)).toMatchObject({ origin: 'account', spec: expect.objectContaining({ name: 'Theirs' }) });
      expect(h.server.pushes.some((push) => Array.isArray((push as { agents?: unknown[] }).agents))).toBe(false);
      h.server.putAgent({ id: theirs, updatedAt: '2026-12-03T00:00:00.000Z', spec: codingAgentSpec(theirs, 'Theirs, renamed') });
      await h.engine.syncNow();
      expect((h.store.agent(P, theirs)?.spec as { name: string }).name).toBe('Theirs, renamed');
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });

    it('pushes a 20 MB job in batches under the cap while a later title change still syncs', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.engine.start();
      await synced(h);
      const conversation = h.store.createConversation(P, { title: 'Big job' });
      await h.engine.syncNow();
      const before = h.server.pushes.length;
      const job = h.store.putJob(P, { status: 'running', conversationId: conversation.id });
      const chunk = 'x'.repeat(100 * 1024);
      for (let i = 0; i < 10; i++) h.store.appendJobEvents(P, job.id, Array.from({ length: 20 }, (_, j) => ({ type: 'output', text: chunk, n: i * 20 + j })));
      h.store.appendJobDiff(P, job.id, 'diff --git a b');
      h.store.updateJob(P, job.id, { status: 'succeeded', endedAt: new Date(NOW).toISOString() });
      h.clock.now += 1_000;
      h.store.updateConversation(P, conversation.id, { title: 'Big job, renamed' });

      await h.engine.syncNow();

      const pushes = h.server.pushes.slice(before) as { jobs?: { events: unknown[] }[]; conversations?: unknown[] }[];
      expect(pushes.length).toBeGreaterThanOrEqual(4);
      for (const push of pushes) expect(JSON.stringify(push).length).toBeLessThanOrEqual(5 * 1024 * 1024);
      expect(pushes[0].conversations).toHaveLength(1);
      const stored = h.server.jobs.get(job.id)!;
      expect(stored.events).toHaveLength(200);
      expect(stored.events.map((e) => e.seq)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
      expect(stored.diff).toBe('diff --git a b');
      expect(stored.record.status).toBe('succeeded');
      expect(h.server.conversations.get(conversation.id)?.title).toBe('Big job, renamed');
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    }, 30_000);

    it('sends a job’s events again from the sequence the server expects after a gap', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.engine.start();
      await synced(h);
      const job = h.store.putJob(P, { status: 'running' });
      h.store.appendJobEvents(P, job.id, [{ type: 'start' }, { type: 'output' }, { type: 'end' }]);
      await h.engine.syncNow();
      expect(h.server.jobs.get(job.id)?.events).toHaveLength(3);
      h.server.jobs.set(job.id, { ...h.server.jobs.get(job.id)!, events: h.server.jobs.get(job.id)!.events.slice(0, 1) });
      h.store.appendJobEvents(P, job.id, [{ type: 'later' }]);

      await h.engine.syncNow();

      expect(h.server.jobs.get(job.id)?.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });
  });

  describe('the server’s answers', () => {
    it('takes a clamped updatedAt back into the row', async () => {
      h = await harness({ identity: SIGNED_IN, storeNow: () => new Date(NOW + 60 * 60_000) });
      const mine = h.store.createConversation(P, { title: 'Clock ahead' });
      expect(mine.updatedAt).toBe(new Date(NOW + 60 * 60_000).toISOString());
      h.engine.start();
      await synced(h);

      const taken = new Date(NOW).toISOString();
      expect(h.server.conversations.get(mine.id)?.updatedAt).toBe(taken);
      expect(h.store.conversation(P, mine.id)?.updatedAt).toBe(taken);
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });

    it('keeps a row the server refused for an unknown parent pending, tries it after the pull, and logs other refusals by code only', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.engine.start();
      await synced(h);
      const mine = h.store.createConversation(P, { title: 'Orphan reply' });
      const orphan = h.store.appendMessage(P, { conversationId: mine.id, role: 'assistant', content: 'answer', previousMessageId: '66666666-6666-4666-8666-666666666666' });
      const badAgent = h.store.createConversation(P, { title: 'Unknown agent', agentId: '77777777-7777-4777-8777-777777777777' });

      await h.engine.syncNow();

      expect(h.store.pendingChanges(P).build_messages).toEqual([{ id: orphan.id }]);
      expect(h.store.pendingChanges(P).build_conversations).toEqual([]);
      expect(h.server.conversations.has(badAgent.id)).toBe(false);
      expect(h.log).toHaveBeenCalledWith('row refused', { table: 'conversations', code: 'SYNC_UNKNOWN_AGENT' });
      expect(JSON.stringify(h.log.mock.calls)).not.toContain('answer');
      const pushes = h.server.pushes.filter((p) => Array.isArray((p as { messages?: unknown[] }).messages));
      expect(pushes).toHaveLength(2);
    });

    it('pulls from the start again when the server refuses the cursor', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.store.setSyncState(P, { cursor: 'not-this-accounts' });
      h.server.failures = { status: 400, body: { code: 'SYNC_CURSOR_INVALID' }, remaining: 1 };
      const id = '33333333-3333-4333-8333-333333333333';
      h.server.putConversation({ id, title: 'History', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' });
      h.engine.start();
      await synced(h);

      expect(h.server.pulls.map((p) => p.since)).toEqual(['not-this-accounts', null]);
      expect(h.store.conversation(P, id)?.title).toBe('History');
    });

    it('asks the identity for a new token on 401 and backs off', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.server.failures = { status: 401, body: { code: 'UNAUTHORIZED' }, remaining: 1 };
      h.store.createConversation(P, { title: 'Refused' });
      h.engine.start();
      await synced(h);

      expect(h.identity.tokenRejected).toHaveBeenCalledTimes(1);
      expect(h.engine.status()).toMatchObject({ phase: 'backoff', lastError: SYNC_CODES.UNAUTHORIZED, pendingCount: 1 });
    });
  });

  describe('the first signed-in launch (UA-462)', () => {
    it('with no cursor pulls the whole history page by page, yielding between pages', async () => {
      const yields: number[] = [];
      h = await harness({ identity: SIGNED_IN, deps: { yieldTurn: async () => void yields.push(1) } });
      for (let i = 0; i < 450; i++) {
        h.server.putConversation({ id: `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, title: `History ${i}`, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' });
      }
      h.engine.start();
      await synced(h);

      expect(h.server.pulls.map((p) => p.limit)).toEqual([200, 200, 200]);
      expect(h.server.pulls[0].since).toBeNull();
      expect(yields).toHaveLength(2);
      expect(h.store.listConversations(P, { pageSize: 50 }).items).toHaveLength(50);
      expect(h.store.counts(P).conversations).toBe(450);
      expect(h.store.syncState(P)?.cursor).toBe('450');
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });

    it('leaves the page usable when the first pull fails: the error shows, the cursor stays empty', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.server.failures = { status: 503, remaining: 5 };
      h.engine.start();
      await synced(h);
      expect(h.engine.status()).toMatchObject({ phase: 'backoff', lastError: SYNC_CODES.SERVER_ERROR });
      expect(h.store.syncState(P)?.cursor ?? null).toBeNull();
      expect(h.store.syncState(P)?.lastError).toBe(SYNC_CODES.SERVER_ERROR);
    });
  });

  describe('what it touches', () => {
    it('reads nothing outside the Build store but the note of an attach under way: no file of the agent data folder is opened during a run', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.store.createConversation(P, { title: 'Only the store' });
      const id = '33333333-3333-4333-8333-333333333333';
      h.server.putConversation({ id, title: 'Theirs', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' });
      const spies = ['readFileSync', 'readdirSync', 'openSync', 'statSync', 'existsSync', 'readFile', 'readdir', 'open', 'stat'].map((name) => jest.spyOn(fs, name as 'readFileSync'));
      const storeSpies = ['raw'].map((name) => jest.spyOn(h.store, name as 'raw'));
      try {
        h.engine.start();
        await synced(h);
        const opened = spies.flatMap((spy) => spy.mock.calls.map(([file]) => path.basename(String(file))));
        expect(opened.filter((file) => file !== ATTACH_NOTE_FILE)).toEqual([]);
        for (const spy of storeSpies) expect(spy).not.toHaveBeenCalled();
      } finally {
        for (const spy of [...spies, ...storeSpies]) spy.mockRestore();
      }
      expect(h.store.conversation(P, id)).not.toBeNull();
    });

    it('is signed out as This Mac: no run, no timers but the periodic one, and status says so', async () => {
      h = await harness({ identity: LOCAL });
      h.store.createConversation('local', { title: 'Local work' });
      h.engine.start();
      await settle();
      expect(h.server.pushes).toHaveLength(0);
      expect(h.server.pulls).toHaveLength(0);
      expect(h.engine.status()).toMatchObject({ account: null, phase: 'signedOut', online: false, pendingCount: 0, local: { conversations: 1, agents: 0, jobs: 0 } });
      expect(h.timers.pending()).toEqual([PERIODIC_MS]);
    });

    it('the menu bar line counts what waits', () => {
      expect(offlineLine(0)).toBe('Offline: nothing waiting to sync');
      expect(offlineLine(1)).toBe('Offline: 1 change waiting to sync');
      expect(offlineLine(7)).toBe('Offline: 7 changes waiting to sync');
    });
  });
});

