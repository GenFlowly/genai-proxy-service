import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { HistoryIndex } from '../../src/agent-data/historyIndex';
import { BuildStore, CURSOR_KEYS, decodeCursor, encodeCursor, LOCAL_PARTITION } from '../../src/store/buildStore';
import { BUILD_STORE_TOO_NEW, BuildStoreTooNewError, buildSchemaVersion } from '../../src/store/migrations';
import { BUILD_SCHEMA_VERSION, MIGRATIONS, PARTITIONED_TABLES, SYNCED_TABLES } from '../../src/store/schema';

/** A clock that moves one second per call, so updatedAt orders rows the way the page lists them. */
function ticking(start = Date.UTC(2026, 11, 22, 12, 0, 0)) {
  let t = start;
  return () => new Date((t += 1000));
}

describe('the Build store', () => {
  let dir: string;
  let file: string;
  let store: BuildStore;
  const local = LOCAL_PARTITION;
  const other = 'cust_other';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-store-'));
    file = path.join(dir, 'agent-data', 'index.sqlite');
    store = new BuildStore(file, { now: ticking() });
  });
  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('the search index\'s hooks', () => {
    it('hears every message once committed, local or pulled, and nothing from a transaction that rolled back', () => {
      const heard: [string, string][] = [];
      const stop = store.onMessage((partition, message) => heard.push([partition, message.content]));
      const conversation = store.createConversation(local, { title: 'A' });
      store.appendMessage(local, { conversationId: conversation.id, role: 'user', content: 'first' });
      expect(heard).toEqual([[local, 'first']]);
      const at = store.messages(local, conversation.id)[0];
      store.forkConversation(local, conversation.id, at.id);
      expect(heard).toEqual([[local, 'first'], [local, 'first']]);
      expect(() => store.appendMessage(local, { conversationId: 'nope', role: 'user', content: 'lost' })).toThrow();
      expect(heard).toHaveLength(2);
      store.upsertAccount({ id: other, kind: 'customer' });
      const theirs = store.createConversation(other, { title: 'B' });
      store.applyPull(other, { messages: [{ id: 'm-1', conversationId: theirs.id, role: 'assistant', text: 'pulled', createdAt: '2026-12-22T12:00:00.000Z' }] });
      expect(heard[2]).toEqual([other, 'pulled']);
      store.applyPull(other, { messages: [{ id: 'm-1', conversationId: theirs.id, role: 'assistant', text: 'pulled', createdAt: '2026-12-22T12:00:00.000Z' }] });
      expect(heard).toHaveLength(3);
      stop();
      store.appendMessage(local, { conversationId: conversation.id, role: 'user', content: 'unheard' });
      expect(heard).toHaveLength(3);
    });

    it('lists the messages of live conversations after a cursor, oldest first, and says which conversations are dead', () => {
      const a = store.createConversation(local, { title: 'A' });
      const b = store.createConversation(other, { title: 'B' });
      const m1 = store.appendMessage(local, { conversationId: a.id, role: 'user', content: 'one' });
      const m2 = store.appendMessage(other, { conversationId: b.id, role: 'user', content: 'two' });
      const m3 = store.appendMessage(local, { conversationId: a.id, role: 'assistant', content: 'three' });
      expect(store.messagesForSearch(null).map((m) => m.content)).toEqual(['one', 'two', 'three']);
      expect(store.messagesForSearch(null, 2).map((m) => m.id)).toEqual([m1.id, m2.id]);
      expect(store.messagesForSearch({ createdAt: m2.createdAt, id: m2.id }).map((m) => m.id)).toEqual([m3.id]);
      expect(store.messagesForSearch({ createdAt: m3.createdAt, id: m3.id })).toEqual([]);
      store.deleteConversation(other, b.id);
      expect(store.messagesForSearch(null).map((m) => m.content)).toEqual(['one', 'three']);
      expect(store.deadConversations([{ partition: local, id: a.id }, { partition: other, id: b.id }, { partition: local, id: 'gone' }])).toEqual([{ partition: other, id: b.id }, { partition: local, id: 'gone' }]);
    });
  });

  describe('opening and migrating', () => {
    it('creates every table from nothing and records the schema version in its own table', () => {
      expect(store.migrated).toEqual({ from: 0, to: BUILD_SCHEMA_VERSION });
      const db = new DatabaseSync(file);
      const tables = db.prepare(`select name from sqlite_master where type = 'table' and name like 'build_%' order by name`).all().map((r) => String(r.name));
      for (const table of PARTITIONED_TABLES) expect(tables).toContain(table);
      expect(tables).toContain('build_accounts');
      expect(tables).toContain('build_schema_version');
      expect(buildSchemaVersion(db)).toBe(BUILD_SCHEMA_VERSION);
      expect(Number(db.prepare('pragma user_version').get()!.user_version)).toBe(0);
      db.close();
    });

    it('shares the file with the history index without touching its tables, and opens again without migrating', () => {
      store.close();
      const index = new HistoryIndex(file);
      index.close();
      const again = new BuildStore(file, { now: ticking() });
      expect(again.migrated).toEqual({ from: BUILD_SCHEMA_VERSION, to: BUILD_SCHEMA_VERSION });
      const db = new DatabaseSync(file);
      expect(db.prepare(`select name from sqlite_master where type = 'table' and name in ('conversations', 'turns', 'events', 'files') order by name`).all().length).toBe(4);
      expect(db.prepare(`select name from sqlite_master where type = 'table' and name = 'build_conversations'`).get()).toBeTruthy();
      db.close();
      again.close();
      store = new BuildStore(file, { now: ticking() });
    });

    it('migrates a store from version 0 step by step and from each past version in one open', () => {
      store.close();
      for (const past of MIGRATIONS.map((m) => m.version).filter((v) => v < BUILD_SCHEMA_VERSION)) {
        const old = path.join(dir, `v${past}.sqlite`);
        const db = new DatabaseSync(old);
        db.exec('create table build_schema_version (version integer not null)');
        db.prepare('insert into build_schema_version (version) values (0)').run();
        for (const migration of MIGRATIONS.filter((m) => m.version <= past)) {
          for (const statement of migration.statements) db.exec(statement);
          db.prepare('update build_schema_version set version = ?').run(migration.version);
        }
        db.close();
        const migrated = new BuildStore(old, { now: ticking() });
        expect(migrated.migrated).toEqual({ from: past, to: BUILD_SCHEMA_VERSION });
        migrated.close();
      }
      store = new BuildStore(file, { now: ticking() });
      expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    });

    it('refuses a store written by a newer app with a clear code, before touching it', () => {
      store.close();
      const db = new DatabaseSync(file);
      db.prepare('update build_schema_version set version = ?').run(BUILD_SCHEMA_VERSION + 7);
      db.prepare(`insert into build_projects (id, account_id, name, created_at, updated_at) values ('p', 'local', 'kept', 't', 't')`).run();
      db.close();
      let error: unknown;
      try {
        new BuildStore(file, { now: ticking() });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(BuildStoreTooNewError);
      expect((error as BuildStoreTooNewError).code).toBe(BUILD_STORE_TOO_NEW);
      expect((error as Error).message).toContain('Update Unbiase Code');
      const check = new DatabaseSync(file);
      expect(buildSchemaVersion(check)).toBe(BUILD_SCHEMA_VERSION + 7);
      expect(check.prepare('select name from build_projects').get()!.name).toBe('kept');
      check.close();
      store = new BuildStore(path.join(dir, 'fresh.sqlite'), { now: ticking() });
    });

    it('keeps the database and its WAL files readable by the person alone', () => {
      store.createProject(local, 'touch the wal');
      for (const suffix of ['', '-wal']) {
        expect(fs.statSync(`${file}${suffix}`).mode & 0o777).toBe(0o600);
      }
    });
  });

  describe('partitions', () => {
    it('never shows one account the other\'s rows, in every table', () => {
      const mine = store.createConversation(local, { title: 'mine' });
      store.appendMessage(local, { conversationId: mine.id, role: 'user', content: 'hello' });
      const theirs = store.createConversation(other, { title: 'theirs' });
      store.appendMessage(other, { conversationId: theirs.id, role: 'user', content: 'hi' });
      const project = store.createProject(local, 'P');
      store.createProject(other, 'Q');
      const job = store.putJob(local, { status: 'running', conversationId: mine.id });
      store.appendJobEvents(local, job.id, [{ type: 'started' }]);
      store.appendJobDiff(local, job.id, 'diff');
      store.askQuestion(local, { jobId: job.id, requestId: 'r1', request: { q: 1 } });
      store.savePreference(local, { scope: 'chat', id: mine.id, level: 'edit' });
      const server = store.createLocalServer(local, { name: 's', command: 'npx', args: [], secretNames: [] });
      store.putAgent(local, { id: 'a1', spec: { name: 'A' }, origin: 'local' });
      store.saveDraft(local, 'a1', { x: 1 });
      store.addVersion(local, 'a1', { name: 'A' });
      store.setSyncState(local, { cursor: 'c1' });

      expect(store.listConversations(other).items.map((c) => c.title)).toEqual(['theirs']);
      expect(store.conversation(other, mine.id)).toBeNull();
      expect(store.messages(other, mine.id)).toEqual([]);
      expect(store.projects(other).map((p) => p.name)).toEqual(['Q']);
      expect(store.project(other, project.id)).toBeNull();
      expect(store.job(other, job.id)).toBeNull();
      expect(store.jobs(other)).toEqual([]);
      expect(store.jobEvents(other, job.id)).toEqual([]);
      expect(store.jobDiff(other, job.id)).toBe('');
      expect(store.questions(other, job.id)).toEqual([]);
      expect(store.preferences(other)).toEqual([]);
      expect(store.localServers(other)).toEqual([]);
      expect(store.localServer(other, server.id)).toBeNull();
      expect(store.agents(other)).toEqual([]);
      expect(store.draft(other, 'a1')).toBeNull();
      expect(store.versions(other, 'a1')).toEqual([]);
      expect(store.syncState(other)).toBeNull();
      expect(() => store.appendMessage(other, { conversationId: mine.id, role: 'user', content: 'x' })).toThrow(/not in partition/);
      expect(store.updateConversation(other, mine.id, { title: 'stolen' })).toBe(false);
      expect(store.deleteConversation(other, mine.id)).toBe(false);
      expect(store.conversation(local, mine.id)!.title).toBe('mine');
    });

    it('attaches the local partition to an account: every row moves, ids stay, nothing else changes', () => {
      const conversation = store.createConversation(local, { title: 'c' });
      const message = store.appendMessage(local, { conversationId: conversation.id, role: 'user', content: 'hello' });
      const project = store.createProject(local, 'P');
      const job = store.putJob(local, { status: 'done', conversationId: conversation.id });
      store.appendJobEvents(local, job.id, [{ type: 'a' }, { type: 'b' }]);
      store.appendJobDiff(local, job.id, 'd');
      store.askQuestion(local, { questionId: 'q1', jobId: job.id, requestId: 'r', request: {} });
      store.savePreference(local, { scope: 'chat', id: conversation.id, level: 'read' });
      store.savePreference(local, { scope: 'project', id: project.id, level: 'edit' });
      const server = store.createLocalServer(local, { name: 's', command: 'npx', args: ['x'], secretNames: ['TOKEN'] });
      store.putAgent(local, { id: 'a1', spec: { name: 'A' }, origin: 'local' });
      store.saveDraft(local, 'a1', { d: 1 });
      store.addVersion(local, 'a1', { name: 'A' });
      store.setSyncState(local, { cursor: 'c' });
      store.upsertAccount({ id: local, kind: 'local', displayName: 'This Mac' });
      const untouched = store.createConversation(other, { title: 'other' });
      store.savePreference('cust_1', { scope: 'project', id: project.id, level: 'edit_and_run' });
      store.clearPending(local, 'build_conversations', [{ id: conversation.id }]);

      const moved = store.attachPartition(local, 'cust_1');
      expect(moved.rows).toBeGreaterThanOrEqual(12);

      for (const table of PARTITIONED_TABLES) {
        expect(store.raw(`select count(*) as n from ${table} where account_id = 'local'`)[0].n).toBe(0);
      }
      expect(store.conversation('cust_1', conversation.id)).toMatchObject({ id: conversation.id, title: 'c', accountId: 'cust_1', createdAt: conversation.createdAt });
      expect(store.message('cust_1', message.id)).toMatchObject({ id: message.id, content: 'hello' });
      expect(store.project('cust_1', project.id)!.name).toBe('P');
      expect(store.job('cust_1', job.id)!.status).toBe('done');
      expect(store.jobEvents('cust_1', job.id).map((e) => e.seq)).toEqual([1, 2]);
      expect(store.jobDiff('cust_1', job.id)).toBe('d');
      expect(store.question('cust_1', 'q1')!.status).toBe('open');
      expect(store.preference('cust_1', 'chat', conversation.id)!.level).toBe('read');
      expect(store.preference('cust_1', 'project', project.id)!.level).toBe('edit_and_run');
      expect(store.localServer('cust_1', server.id)!.secretNames).toEqual(['TOKEN']);
      expect(store.agent('cust_1', 'a1')!.origin).toBe('local');
      expect(store.draft('cust_1', 'a1')).toMatchObject({ draft: { d: 1 } });
      expect(store.versions('cust_1', 'a1').length).toBe(1);
      expect(store.syncState('cust_1')!.cursor).toBe('c');
      expect(store.conversation(other, untouched.id)!.title).toBe('other');
      expect(store.account(local)!.attachedAt).not.toBeNull();
      expect(store.account('cust_1')!.kind).toBe('customer');
      expect(store.pendingChanges('cust_1').build_conversations).toEqual([{ id: conversation.id }]);
      expect(store.attachPartition('cust_1', 'cust_1')).toEqual({ rows: 0 });
    });

    it('removes a partition whole and marks an account detached', () => {
      store.upsertAccount({ id: other, kind: 'customer', displayName: 'Them' });
      store.createConversation(other, { title: 'x' });
      store.markDetached(other);
      expect(store.account(other)!.detachedAt).not.toBeNull();
      store.removePartition(other);
      expect(store.account(other)).toBeNull();
      expect(store.listConversations(other).items).toEqual([]);
      expect(store.accounts()).toEqual([]);
    });
  });

  describe('conversations and messages', () => {
    it('pages most recently updated first with the proxy\'s cursor, hiding tombstoned rows', () => {
      const ids = ['a', 'b', 'c', 'd', 'e'].map((title) => store.createConversation(local, { title }).id);
      store.updateConversation(local, ids[0], { title: 'a2' });
      store.deleteConversation(local, ids[3]);
      const first = store.listConversations(local, { pageSize: 2 });
      expect(first.items.map((c) => c.title)).toEqual(['a2', 'e']);
      const cursor = decodeCursor(first.nextCursor, [...CURSOR_KEYS.conversations])!;
      expect(cursor).toEqual({ buildCustomerId: 'local', customerId: 'local', conversationId: ids[4], updatedAt: first.items[1].updatedAt });
      const second = store.listConversations(local, { pageSize: 2, cursor: first.nextCursor });
      expect(second.items.map((c) => c.title)).toEqual(['c', 'b']);
      expect(second.nextCursor).toBeNull();
      expect(store.listConversations(local, { pageSize: 2, cursor: 'not json' }).items.map((c) => c.title)).toEqual(['a2', 'e']);
      expect(store.listConversations(local, { pageSize: 2, cursor: encodeCursor({ wrong: 'keys' }) }).items.length).toBe(2);
      expect(store.conversation(local, ids[3])).toBeNull();
      expect(store.raw('select deleted_at from build_conversations where id = ?', ids[3])[0].deleted_at).not.toBeNull();
    });

    it('pages pinned conversations most recently pinned first, and a project\'s conversations', () => {
      const ids = ['a', 'b', 'c'].map((title) => store.createConversation(local, { title }).id);
      const now = ticking(Date.UTC(2027, 0, 1));
      for (const id of ids) store.updateConversation(local, id, { pinnedAt: now().toISOString() });
      const page = store.listPinned(local, { pageSize: 2 });
      expect(page.items.map((c) => c.title)).toEqual(['c', 'b']);
      expect(Object.keys(JSON.parse(page.nextCursor!)).sort()).toEqual([...CURSOR_KEYS.pinned].sort());
      expect(store.listPinned(local, { pageSize: 2, cursor: page.nextCursor }).items.map((c) => c.title)).toEqual(['a']);
      store.updateConversation(local, ids[1], { pinnedAt: null });
      expect(store.listPinned(local).items.map((c) => c.title)).toEqual(['c', 'a']);

      const project = store.createProject(local, 'P');
      store.updateConversation(local, ids[0], { projectId: project.id });
      store.updateConversation(local, ids[2], { projectId: project.id });
      const members = store.listProjectConversations(local, project.id, { pageSize: 1 });
      expect(members.items.map((c) => c.title)).toEqual(['c']);
      expect(Object.keys(JSON.parse(members.nextCursor!)).sort()).toEqual([...CURSOR_KEYS.project].sort());
      expect(store.listProjectConversations(local, project.id, { pageSize: 1, cursor: members.nextCursor }).items.map((c) => c.title)).toEqual(['a']);
    });

    it('appends messages in sequence, stamps the reply and read marks and collects vendors', () => {
      const c = store.createConversation(local);
      const user = store.appendMessage(local, { conversationId: c.id, role: 'user', content: 'q' });
      const reply = store.appendMessage(local, { conversationId: c.id, role: 'assistant', content: 'a', previousMessageId: user.id, aiVendor: 'claude-code', activityJson: '[{"type":"x"}]' });
      expect([user.sequence, reply.sequence]).toEqual([1, 2]);
      let after = store.conversation(local, c.id)!;
      expect(after.lastReplyAt).toBe(reply.createdAt);
      expect(after.lastReadAt).toBe(user.createdAt);
      expect(after.vendors).toEqual(['claude-code']);
      expect(after.updatedAt > c.updatedAt).toBe(true);
      store.appendMessage(local, { conversationId: c.id, role: 'assistant', content: 'b', aiVendor: 'codex' });
      store.appendMessage(local, { conversationId: c.id, role: 'assistant', content: 'c', aiVendor: 'claude-code' });
      after = store.conversation(local, c.id)!;
      expect(after.vendors).toEqual(['claude-code', 'codex']);
      expect(store.messages(local, c.id).map((m) => m.content)).toEqual(['q', 'a', 'b', 'c']);
    });

    it('refuses an update or delete of a message, a job event or a diff chunk: they are append-only', () => {
      const c = store.createConversation(local);
      const m = store.appendMessage(local, { conversationId: c.id, role: 'user', content: 'q' });
      const job = store.putJob(local, { status: 'running' });
      store.appendJobEvents(local, job.id, [{ type: 'a' }]);
      store.appendJobDiff(local, job.id, 'd');
      expect(() => store.raw(`update build_messages set content = 'changed' where id = ?`, m.id)).toThrow(/append-only/);
      expect(() => store.raw(`delete from build_messages where id = ?`, m.id)).toThrow(/append-only/);
      expect(() => store.raw(`update build_job_events set event_json = '{}' where job_id = ?`, job.id)).toThrow(/append-only/);
      expect(() => store.raw(`delete from build_job_events where job_id = ?`, job.id)).toThrow(/append-only/);
      expect(() => store.raw(`update build_job_diffs set text = 'x' where job_id = ?`, job.id)).toThrow(/append-only/);
      expect(() => store.raw(`delete from build_job_diffs where job_id = ?`, job.id)).toThrow(/append-only/);
      expect(store.message(local, m.id)!.content).toBe('q');
      expect(store.jobDiff(local, job.id)).toBe('d');
      store.clearPending(local, 'build_messages', [{ id: m.id }]);
      expect(store.pendingChanges(local).build_messages).toEqual([]);
    });

    it('forks a conversation up to a message: fresh ids, the chain remapped, the parent named', () => {
      const project = store.createProject(local, 'P');
      const source = store.createConversation(local, { title: ' Source ', projectId: project.id, agentId: 'bundled:codex' });
      store.updateConversation(local, source.id, { pinnedAt: '2026-12-01T00:00:00.000Z' });
      const m1 = store.appendMessage(local, { conversationId: source.id, role: 'user', content: 'one' });
      const m2 = store.appendMessage(local, { conversationId: source.id, role: 'assistant', content: 'two', previousMessageId: m1.id, aiVendor: 'codex', activityJson: '[]' });
      store.appendMessage(local, { conversationId: source.id, role: 'user', content: 'three', previousMessageId: m2.id });
      const fork = store.forkConversation(local, source.id, m2.id)!;
      expect(fork.title).toBe('Forked Source');
      expect(fork.parentConversationId).toBe(source.id);
      expect(fork.projectId).toBe(project.id);
      expect(fork.agentId).toBe('bundled:codex');
      expect(fork.pinnedAt).not.toBeNull();
      expect(fork.pinnedAt).not.toBe('2026-12-01T00:00:00.000Z');
      const copies = store.messages(local, fork.id);
      expect(copies.map((m) => m.content)).toEqual(['one', 'two']);
      expect(copies.map((m) => m.forkedFromMessageId)).toEqual([m1.id, m2.id]);
      expect(copies[1].previousMessageId).toBe(copies[0].id);
      expect(copies[0].id).not.toBe(m1.id);
      expect(copies.map((m) => m.createdAt)).toEqual([m1.createdAt, m2.createdAt]);
      expect(fork.vendors).toEqual(['codex']);
      expect(store.messages(local, source.id).length).toBe(3);
      expect(store.forkConversation(local, source.id, 'nope')).toBeNull();
      expect(store.forkConversation(other, source.id, m1.id)).toBeNull();
      const untitled = store.createConversation(local);
      const u1 = store.appendMessage(local, { conversationId: untitled.id, role: 'user', content: 'x' });
      expect(store.forkConversation(local, untitled.id, u1.id)!.title).toBe('Forked conversation');
    });
  });

  describe('projects', () => {
    it('lists most recently updated first, renames, and deleting unassigns its conversations and tombstones it', () => {
      const p1 = store.createProject(local, 'one');
      const p2 = store.createProject(local, 'two');
      store.renameProject(local, p1.id, 'uno');
      expect(store.projects(local).map((p) => p.name)).toEqual(['uno', 'two']);
      const c = store.createConversation(local, { projectId: p2.id });
      store.savePreference(local, { scope: 'project', id: p2.id, level: 'edit' });
      expect(store.deleteProject(local, p2.id)).toBe(true);
      expect(store.project(local, p2.id)).toBeNull();
      expect(store.conversation(local, c.id)!.projectId).toBeNull();
      expect(store.preference(local, 'project', p2.id)).toBeNull();
      expect(store.deleteProject(local, p2.id)).toBe(false);
      expect(store.renameProject(local, p2.id, 'gone')).toBe(false);
      expect(store.raw('select deleted_at from build_projects where id = ?', p2.id)[0].deleted_at).not.toBeNull();
    });
  });

  describe('jobs', () => {
    it('keeps the audit record\'s fields, its events, diff chunks and questions', () => {
      const job = store.putJob(local, {
        id: 'job-1', status: 'running', agent: 'claude-code', agentId: 'bundled:claude-code', agentName: 'Claude Code', workspace: 'repo', maxLevel: 'edit',
        resolvedLevel: 'edit', resolvedFrom: 'chat', prompt: 'do it', conversationId: 'c', runId: 'r', nodeId: 'n', stepName: 'Code', timeLimitMinutes: 30,
        settings: { agent: 'claude-code', workspace: 'repo' }, preferences: { level: 'edit', source: 'chat' }, claimedAt: '2026-12-22T12:00:00.000Z',
      });
      expect(job).toMatchObject({ id: 'job-1', status: 'running', agent: 'claude-code', timeLimitMinutes: 30, testRun: false, settings: { agent: 'claude-code', workspace: 'repo' }, exitStatus: null, diffTruncated: null });
      store.updateJob(local, 'job-1', { folder: '/Users/me/repo', level: 'edit', startedAt: '2026-12-22T12:00:01.000Z', agentVersion: '2.0.0', approval: { by: 'dialog' } });
      store.putJob(local, { id: 'job-1', status: 'finished', exitStatus: 0, finalAnswer: 'done', filesChanged: ['a.ts'], diffBytes: 3, diffTruncated: false, usage: { inputTokens: 1 }, git: { branch: 'main' }, endedAt: '2026-12-22T12:05:00.000Z' });
      const ended = store.job(local, 'job-1')!;
      expect(ended).toMatchObject({ status: 'finished', exitStatus: 0, finalAnswer: 'done', filesChanged: ['a.ts'], diffBytes: 3, diffTruncated: false, usage: { inputTokens: 1 }, git: { branch: 'main' }, folder: '/Users/me/repo', approval: { by: 'dialog' } });
      expect(ended.createdAt).toBe(job.createdAt);
      store.putJob(local, { id: 'job-2', status: 'failed', errorCode: 'CLI_MISSING', errorParams: { agent: 'codex' }, testRun: true, conversationId: 'c' });
      expect(store.job(local, 'job-2')).toMatchObject({ errorCode: 'CLI_MISSING', errorParams: { agent: 'codex' }, testRun: true });
      expect(store.jobs(local, { conversationId: 'c' }).map((j) => j.id)).toEqual(['job-2', 'job-1']);
      expect(store.jobs(local, { status: 'failed' }).map((j) => j.id)).toEqual(['job-2']);

      expect(store.appendJobEvents(local, 'job-1', [{ type: 'a' }, { type: 'b' }])).toBe(2);
      store.appendJobEvents(local, 'job-1', [{ type: 'c' }]);
      expect(store.jobEvents(local, 'job-1').map((e) => [e.seq, (e.event as { type: string }).type])).toEqual([[1, 'a'], [2, 'b'], [3, 'c']]);
      expect(store.jobEvents(local, 'job-1', 3).length).toBe(1);
      expect(store.appendJobDiff(local, 'job-1', 'abc')).toBe(1);
      expect(store.appendJobDiff(local, 'job-1', 'def')).toBe(2);
      expect(store.jobDiff(local, 'job-1')).toBe('abcdef');
      expect(() => store.appendJobEvents(local, 'nope', [{}])).toThrow(/not in partition/);

      const q = store.askQuestion(local, { jobId: 'job-1', requestId: 'req-1', request: { question: 'ok?' } });
      expect(q.status).toBe('open');
      expect(store.questions(local, 'job-1', true).length).toBe(1);
      expect(store.answerQuestion(local, q.questionId, { reply: 'yes', selections: ['a'] })).toBe(true);
      expect(store.question(local, q.questionId)).toMatchObject({ status: 'answered', reply: 'yes', selections: ['a'] });
      expect(store.answerQuestion(local, q.questionId, { reply: 'again' })).toBe(false);
      store.askQuestion(local, { jobId: 'job-1', requestId: 'req-2', request: {} });
      expect(store.withdrawQuestions(local, 'job-1')).toBe(1);
      expect(store.questions(local, 'job-1', true)).toEqual([]);
    });
  });

  describe('coding preferences', () => {
    it('saves, keeps the servers when none are given, resolves chat before project, and clears with a tombstone', () => {
      const project = store.createProject(local, 'P');
      const c = store.createConversation(local, { projectId: project.id });
      expect(store.resolvePreference(local, { conversationId: c.id })).toMatchObject({ level: null, source: 'none', projectId: project.id, mcpServers: [] });
      store.savePreference(local, { scope: 'project', id: project.id, level: 'edit', mcpServers: [{ kind: 'local', id: 's1' }] });
      expect(store.resolvePreference(local, { conversationId: c.id })).toMatchObject({ level: 'edit', source: 'project', mcpServers: [{ kind: 'local', id: 's1' }] });
      store.savePreference(local, { scope: 'chat', id: c.id, level: 'read', mcpServers: [{ kind: 'connector', id: 'deepwiki' }] });
      expect(store.resolvePreference(local, { conversationId: c.id })).toMatchObject({ level: 'read', source: 'chat', conversationId: c.id, mcpServers: [{ kind: 'connector', id: 'deepwiki' }] });
      const kept = store.savePreference(local, { scope: 'chat', id: c.id, level: 'edit_and_run' });
      expect(kept.mcpServers).toEqual([{ kind: 'connector', id: 'deepwiki' }]);
      expect(kept.setBy).toBe('local');
      store.savePreference(local, { scope: 'agent', id: 'a1', level: 'edit' });
      expect(store.resolvePreference(local, { agentId: 'a1', testRun: true })).toMatchObject({ level: 'edit', source: 'agent', agentId: 'a1' });
      expect(store.resolvePreference(local, { agentId: 'zz' })).toMatchObject({ level: null, source: 'none' });
      expect(store.preferences(local).map((p) => p.scope)).toEqual(['agent', 'chat', 'project']);
      expect(store.clearPreference(local, 'chat', c.id)).toBe(true);
      expect(store.clearPreference(local, 'chat', c.id)).toBe(false);
      expect(store.preference(local, 'chat', c.id)).toBeNull();
      expect(store.resolvePreference(local, { conversationId: c.id }).source).toBe('project');
      store.savePreference(local, { scope: 'chat', id: c.id, level: 'read' });
      expect(store.preference(local, 'chat', c.id)!.mcpServers).toEqual([]);
    });
  });

  describe('local MCP servers', () => {
    it('keeps how to start a server and its secrets\' names, forgets its tools when the program changes, and leaves preferences when deleted', () => {
      const server = store.createLocalServer(local, { name: 'GitHub', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], secretNames: ['GITHUB_TOKEN'] });
      store.savePreference(local, { scope: 'chat', id: 'c1', level: 'edit', mcpServers: [{ kind: 'local', id: server.id }] });
      expect(server.tools).toEqual([]);
      expect(store.setLocalServerTools(local, server.id, [{ name: 'search', description: 'd' }])!.toolsReportedAt).not.toBeNull();
      const same = store.updateLocalServer(local, server.id, { name: 'GitHub 2', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], secretNames: ['GITHUB_TOKEN', 'OTHER'] })!;
      expect(same.tools.length).toBe(1);
      expect(same.secretNames).toEqual(['GITHUB_TOKEN', 'OTHER']);
      const changed = store.updateLocalServer(local, server.id, { name: 'GitHub 2', command: 'uvx', args: [], secretNames: ['GITHUB_TOKEN'] })!;
      expect(changed.tools).toEqual([]);
      expect(changed.toolsReportedAt).toBeNull();
      expect(store.localServers(local).map((s) => s.name)).toEqual(['GitHub 2']);
      expect(store.deleteLocalServer(local, server.id)).toBe(true);
      expect(store.localServer(local, server.id)).toBeNull();
      expect(store.preference(local, 'chat', 'c1')!.mcpServers).toEqual([]);
      expect(store.updateLocalServer(local, server.id, { name: 'x', command: 'y', args: [], secretNames: [] })).toBeNull();
      expect(store.deleteLocalServer(local, server.id)).toBe(false);
    });
  });

  describe('agents', () => {
    it('keeps local and cached agents, local first, with drafts and versions, and tombstones a deleted one', () => {
      store.putAgent(local, { id: 'cached-1', spec: { name: 'Cached' }, origin: 'account', updatedAt: '2026-12-01T00:00:00.000Z' });
      store.putAgent(local, { id: 'local-1', spec: { name: 'Mine' }, origin: 'local' });
      store.putAgent(local, { id: 'local-2', spec: { name: 'Mine too' }, origin: 'local' });
      expect(store.agents(local).map((a) => a.id)).toEqual(['local-2', 'local-1', 'cached-1']);
      expect(store.agents(local, 'account').map((a) => a.id)).toEqual(['cached-1']);
      expect(store.pendingChanges(local).build_agents).toEqual([{ id: 'local-1' }, { id: 'local-2' }]);
      store.putAgent(local, { id: 'local-1', spec: { name: 'Renamed' }, origin: 'local' });
      expect(store.agent(local, 'local-1')!.spec).toEqual({ name: 'Renamed' });
      expect(store.addVersion(local, 'local-1', { name: 'Mine' })).toBe(1);
      expect(store.addVersion(local, 'local-1', { name: 'Renamed' })).toBe(2);
      expect(store.versions(local, 'local-1').map((v) => v.version)).toEqual([1, 2]);
      store.saveDraft(local, 'local-1', { name: 'Draft' });
      expect(store.draft(local, 'local-1')!.draft).toEqual({ name: 'Draft' });
      store.savePreference(local, { scope: 'agent', id: 'local-1', level: 'read' });
      expect(store.deleteAgent(local, 'local-1')).toBe(true);
      expect(store.agent(local, 'local-1')).toBeNull();
      expect(store.draft(local, 'local-1')).toBeNull();
      expect(store.preference(local, 'agent', 'local-1')).toBeNull();
      expect(store.versions(local, 'local-1').length).toBe(2);
      expect(store.deleteAgent(local, 'local-1')).toBe(false);
      expect(() => store.addVersion(local, 'nope', {})).toThrow(/not in partition/);
    });
  });

  describe('sync bookkeeping', () => {
    it('marks every local write pending, lists the pending keys per table in push order, and clears them once pushed', () => {
      const c = store.createConversation(local, { title: 't' });
      const m = store.appendMessage(local, { conversationId: c.id, role: 'user', content: 'x' });
      const job = store.putJob(local, { id: 'j', status: 'running' });
      store.appendJobEvents(local, 'j', [{}]);
      store.appendJobDiff(local, 'j', 'd');
      store.savePreference(local, { scope: 'chat', id: c.id, level: 'read' });
      const server = store.createLocalServer(local, { name: 'n', command: 'c', args: [], secretNames: [] });
      const project = store.createProject(local, 'p');
      store.putAgent(local, { id: 'a', spec: {}, origin: 'local' });
      expect(Object.keys(store.pendingChanges(local))).toEqual(Object.keys(SYNCED_TABLES));
      const pending = store.pendingChanges(local);
      expect(pending.build_conversations).toEqual([{ id: c.id }]);
      expect(pending.build_messages).toEqual([{ id: m.id }]);
      expect(pending.build_jobs).toEqual([{ id: job.id }]);
      expect(pending.build_job_events).toEqual([{ job_id: 'j', seq: 1 }]);
      expect(pending.build_job_diffs).toEqual([{ job_id: 'j', chunk: 1 }]);
      expect(pending.build_coding_preferences).toEqual([{ scope: 'chat', id: c.id }]);
      expect(pending.build_local_mcp_servers).toEqual([{ id: server.id }]);
      expect(pending.build_projects).toEqual([{ id: project.id }]);
      expect(pending.build_agents).toEqual([{ id: 'a' }]);
      expect(store.pendingCount(local)).toBe(9);
      store.clearPending(local, 'build_conversations', [{ id: c.id }]);
      store.clearPending(local, 'build_job_events', [{ job_id: 'j', seq: 1 }]);
      expect(store.pendingCount(local)).toBe(7);
      store.updateConversation(local, c.id, { title: 'again' });
      expect(store.pendingChanges(local).build_conversations).toEqual([{ id: c.id }]);
      store.deleteConversation(local, c.id);
      expect(store.pendingChanges(local).build_conversations).toEqual([{ id: c.id }]);
      expect(store.pendingCount(other)).toBe(0);

      expect(store.syncState(local)).toBeNull();
      store.setSyncState(local, { cursor: 'c1', lastPushAt: '2026-12-22T12:00:00.000Z' });
      store.setSyncState(local, { lastError: 'offline' });
      expect(store.syncState(local)).toMatchObject({ cursor: 'c1', lastPushAt: '2026-12-22T12:00:00.000Z', lastError: 'offline' });
    });
  });
});
