import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { HistoryIndex } from '../../src/agent-data/historyIndex';
import { BuildStore, CURSOR_KEYS, decodeCursor, encodeCursor, ID_MAPPED_KINDS, LOCAL_PARTITION, PUSHED_TABLES, SYNC_TABLE_NAMES, syncTableOf } from '../../src/store/buildStore';
import { BUILD_STORE_TOO_NEW, BuildStoreTooNewError, buildSchemaVersion } from '../../src/store/migrations';
import { BUILD_SCHEMA_VERSION, MIGRATIONS, PARTITIONED_TABLES, SYNCED_TABLES } from '../../src/store/schema';

/** A clock that moves one second per call, so updatedAt orders rows the way the page lists them. */
function ticking(start = Date.UTC(2026, 11, 22, 12, 0, 0)) {
  let t = start;
  return () => new Date((t += 1000));
}

/** An instruction as the proxy serves it (InstructionResponse with blocks and parts). */
function instructionSnapshot(id: string, name: string, blocks: unknown[], version = 1): Record<string, unknown> {
  const parts = blocks.filter((b) => (b as { type: string }).type === 'part')
    .map((b) => ({ partId: (b as { partId: string }).partId, name: 'Part', version: (b as { version: number | null }).version }));
  return { id, version, name, instruction: `${name} rendered`, blocks, parts, role: 'OWNER' };
}

/** A part as the proxy serves it (PartResponse). */
function partSnapshot(id: string, name: string, text: string, version = 1): Record<string, unknown> {
  return { id, version, name, text, role: 'OWNER', creatorId: 'local', creatorName: null, visibility: 'private', createdAt: '2026-12-22T12:00:00.000Z', updatedAt: '2026-12-22T12:00:00.000Z' };
}

const partBlock = (partId: string, version: number | null = null) => ({ type: 'part', partId, version });
const textBlock = (text: string) => ({ type: 'text', text });

/** A row in every table a store of that version has, written the way that version's code wrote them. */
function seedPastStore(db: DatabaseSync, version: number): void {
  const t = '2026-12-20T10:00:00.000Z';
  db.prepare(`insert into build_accounts (id, kind, display_name, created_at, updated_at) values ('local', 'local', 'This Mac', ?, ?)`).run(t, t);
  db.prepare(`insert into build_conversations (id, account_id, title, agent_id, created_at, updated_at) values ('c1', 'local', 'Kept', 'a1', ?, ?)`).run(t, t);
  if (version >= 2) {
    db.prepare(`insert into build_messages (id, account_id, conversation_id, role, content, sequence, error_json, created_at) values ('m1', 'local', 'c1', 'user', 'hello', 1, '{"code":"X"}', ?)`).run(t);
  } else {
    db.prepare(`insert into build_messages (id, account_id, conversation_id, role, content, sequence, created_at) values ('m1', 'local', 'c1', 'user', 'hello', 1, ?)`).run(t);
  }
  db.prepare(`insert into build_projects (id, account_id, name, created_at, updated_at) values ('p1', 'local', 'Site', ?, ?)`).run(t, t);
  db.prepare(`insert into build_jobs (id, account_id, agent_id, status, conversation_id, created_at, updated_at) values ('j1', 'local', 'a1', 'finished', 'c1', ?, ?)`).run(t, t);
  db.prepare(`insert into build_job_events (job_id, seq, account_id, event_json, created_at) values ('j1', 1, 'local', '{"type":"final"}', ?)`).run(t);
  db.prepare(`insert into build_job_diffs (job_id, chunk, account_id, text, created_at) values ('j1', 1, 'local', 'diff', ?)`).run(t);
  db.prepare(`insert into build_job_questions (question_id, account_id, job_id, request_id, request_json, status, asked_at, updated_at) values ('q1', 'local', 'j1', 'r1', '{}', 'answered', ?, ?)`).run(t, t);
  db.prepare(`insert into build_coding_preferences (account_id, scope, id, level, set_by, set_at, updated_at) values ('local', 'chat', 'c1', 'edit', 'local', ?, ?)`).run(t, t);
  db.prepare(`insert into build_local_mcp_servers (id, account_id, name, command, created_at, updated_at) values ('s1', 'local', 'GitHub', 'npx', ?, ?)`).run(t, t);
  db.prepare(`insert into build_agents (id, account_id, spec_json, origin, created_at, updated_at) values ('a1', 'local', '{"graphId":"a1","name":"Fixer"}', 'local', ?, ?)`).run(t, t);
  db.prepare(`insert into build_agent_drafts (agent_id, account_id, draft_json, updated_at) values ('a1', 'local', '{"rev":1}', ?)`).run(t);
  db.prepare(`insert into build_agent_versions (agent_id, version, account_id, spec_json, created_at) values ('a1', 1, 'local', '{"name":"Fixer"}', ?)`).run(t);
  db.prepare(`insert into build_sync_state (account_id, cursor, updated_at) values ('local', 'c-9', ?)`).run(t);
}

/** Every Build table's row count. */
function rowCounts(db: DatabaseSync): Record<string, number> {
  const tables = db.prepare(`select name from sqlite_master where type = 'table' and name like 'build_%' and name != 'build_schema_version' order by name`).all().map((r) => String(r.name));
  return Object.fromEntries(tables.map((table) => [table, Number(db.prepare(`select count(*) as n from ${table}`).get()!.n)]));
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

    it("nothing a removed account wrote can be read in the store's files afterwards (UA-841)", () => {
      const file = path.join(fs.mkdtempSync(path.join(dir, 'removal-')), 'index.sqlite');
      const kept = new BuildStore(file);
      const held = () => fs.readdirSync(path.dirname(file)).filter((name) => fs.readFileSync(path.join(path.dirname(file), name)).includes('quittenmus'));
      try {
        kept.upsertAccount({ id: other, kind: 'customer', displayName: 'Them' });
        const c = kept.createConversation(other, { title: 'quittenmus' });
        for (let i = 0; i < 40; i++) kept.appendMessage(other, { conversationId: c.id, role: 'user', content: 'quittenmus '.repeat(200) });
        kept.createConversation(local, { title: 'mine' });
        expect(held()).not.toEqual([]);
        kept.removePartition(other);
        expect(held()).toEqual([]);
        expect(kept.listConversations(local).items.map((i) => i.title)).toEqual(['mine']);
      } finally {
        kept.close();
      }
    });

    it('removes a partition holding messages, job events and diff chunks, which stay append-only to everything else', () => {
      for (const partition of [local, other]) {
        const c = store.createConversation(partition, { title: partition });
        const m = store.appendMessage(partition, { conversationId: c.id, role: 'user', content: 'hello', instructionId: 'ins', instructionVersion: '1' });
        store.appendMessage(partition, { conversationId: c.id, role: 'assistant', content: 'hi', previousMessageId: m.id });
        const job = store.putJob(partition, { status: 'finished', conversationId: c.id });
        store.appendJobEvents(partition, job.id, [{ type: 'a' }, { type: 'b' }]);
        store.appendJobDiff(partition, job.id, 'diff');
      }
      store.upsertAccount({ id: other, kind: 'customer', displayName: 'Them' });
      store.removePartition(other);
      for (const table of PARTITIONED_TABLES) expect([table, store.raw(`select count(*) as n from ${table} where account_id = ?`, other)[0].n]).toEqual([table, 0]);
      expect(store.counts(local)).toMatchObject({ conversations: 1, messages: 2, jobs: 1 });
      const [message] = store.messages(local, store.listConversations(local).items[0].id);
      for (const sql of [`delete from build_messages`, `delete from build_job_events`, `delete from build_job_diffs`, `update build_messages set instruction_id = 'other'`, `update build_messages set content = 'x'`]) {
        expect(() => store.raw(sql)).toThrow(/append-only/);
      }
      expect(store.message(local, message.id)).toMatchObject({ content: 'hello', instructionId: 'ins' });
      store.removePartition(local);
      expect(store.counts(local)).toMatchObject({ conversations: 0, messages: 0, jobs: 0 });
      expect(store.raw('select count(*) as n from build_guard_release')[0].n).toBe(0);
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

  describe('remote connectors (P-UA-41)', () => {
    const DEEPWIKI = { id: 'deepwiki', kind: 'mcp' as const, label: 'DeepWiki', ref: 'https://mcp.deepwiki.com/mcp', credentialRef: '', tools: [{ name: 'ask_question', description: 'Asks.', inputSchema: { type: 'object' } }] };

    it('keeps a connector by partition, never a key, and marks it for sync, not yet in the cloud', () => {
      const kept = store.putConnector(local, { ...DEEPWIKI, headers: { Authorization: 'Bearer {{credential.token}}' }, credentialRef: 'DEEPWIKI' });
      expect(kept).toMatchObject({ id: 'deepwiki', accountId: local, kind: 'mcp', label: 'DeepWiki', credentialRef: 'DEEPWIKI', headers: { Authorization: 'Bearer {{credential.token}}' }, inCloud: false, operations: [] });
      expect(kept.tools).toEqual(DEEPWIKI.tools);
      expect(store.connector(other, 'deepwiki')).toBeNull();
      expect(store.connectors(local).map((c) => c.id)).toEqual(['deepwiki']);
      expect(store.pendingChanges(local).build_connectors).toEqual([{ id: 'deepwiki' }]);
      expect(store.connectorRefOf(local, 'deepwiki')).toBe(DEEPWIKI.ref);
      expect(store.connectorRefOf(local, 'other')).toBeNull();
    });

    it('a reconnect replaces it whole and keeps when it was first connected; a removed one comes back new', () => {
      const first = store.putConnector(local, DEEPWIKI);
      const again = store.putConnector(local, { ...DEEPWIKI, label: 'Wiki', tools: [] });
      expect(again).toMatchObject({ label: 'Wiki', tools: [], createdAt: first.createdAt });
      expect(again.updatedAt > first.updatedAt).toBe(true);
      store.savePreference(local, { scope: 'chat', id: 'c1', level: 'read', mcpServers: [{ kind: 'connector', id: 'deepwiki' }, { kind: 'local', id: 'lms_1' }] });
      expect(store.deleteConnector(local, 'deepwiki')).toBe(true);
      expect(store.connector(local, 'deepwiki')).toBeNull();
      expect(store.connectors(local)).toEqual([]);
      expect(store.preference(local, 'chat', 'c1')!.mcpServers).toEqual([{ kind: 'local', id: 'lms_1' }]);
      expect(store.deleteConnector(local, 'deepwiki')).toBe(false);
      // The id stays held by its address while tombstoned, so another server isn't given it.
      expect(store.connectorRefOf(local, 'deepwiki')).toBe(DEEPWIKI.ref);
      const back = store.putConnector(local, DEEPWIKI);
      expect(back.createdAt > first.createdAt).toBe(true);
    });

    it("moves with the partition on attach and goes with it on removal, and keeps a local job's own connector calls in order", () => {
      store.putConnector(local, DEEPWIKI);
      store.putJob(local, { id: 'j1', status: 'running' });
      expect(store.addJobMcpCall(local, 'j1', { tool: 'ask_question', status: 'used' })).toBe(1);
      expect(store.addJobMcpCall(local, 'j1', { tool: 'read_wiki_structure', status: 'failed', code: 'MCP_TIMEOUT' })).toBe(2);
      expect(store.addJobMcpCall(other, 'j1', { tool: 'x' })).toBeNull();
      expect(store.jobMcpCalls(local, 'j1')).toEqual([{ tool: 'ask_question', status: 'used', call: 1 }, { tool: 'read_wiki_structure', status: 'failed', code: 'MCP_TIMEOUT', call: 2 }]);
      store.attachPartition(local, 'cust_1');
      expect(store.connector('cust_1', 'deepwiki')).toMatchObject({ accountId: 'cust_1' });
      expect(store.jobMcpCalls('cust_1', 'j1')).toHaveLength(2);
      expect(store.pendingChanges('cust_1').build_connectors).toEqual([{ id: 'deepwiki' }]);
      store.removePartition('cust_1');
      expect(store.connectors('cust_1')).toEqual([]);
      expect(store.jobMcpCalls('cust_1', 'j1')).toEqual([]);
    });
  });

  describe('settings sync (UA-573)', () => {
    const DEEPWIKI = { id: 'deepwiki', kind: 'mcp' as const, label: 'DeepWiki', ref: 'https://mcp.deepwiki.com/mcp', credentialRef: '', tools: [{ name: 'ask_question', description: 'Asks.' }] };
    const SERVER = `lms_${'c'.repeat(32)}`;
    const pulled = (id: string, ref: string, updatedAt: string, extra: Record<string, unknown> = {}) => ({ id, kind: 'mcp' as const, label: id, ref, credentialRef: '', tools: [{ name: 't' }], updatedAt, ...extra });
    const refs = (partition: string) => store.connectors(partition).map((c) => [c.id, c.ref]);

    it('takes a snapshot: rows it names written unless changed here later and not pushed, a removal here kept, rows it lacks removed unless pending or refused', () => {
      store.putConnector(other, DEEPWIKI);
      store.putConnector(other, { ...DEEPWIKI, id: 'pending', ref: 'https://pending.example/mcp' });
      store.putConnector(other, { ...DEEPWIKI, id: 'gone', ref: 'https://gone.example/mcp', credentialRef: 'GONE' });
      store.putConnector(other, { ...DEEPWIKI, id: 'refused', ref: 'https://refused.example/mcp' });
      store.putConnector(other, { ...DEEPWIKI, id: 'removed', ref: 'https://removed.example/mcp' });
      store.markPushed(other, ['deepwiki', 'gone', 'refused', 'removed'].map((id) => ({ table: 'build_connectors', key: { id } })), {
        refused: [{ table: 'build_connectors', key: { id: 'refused' }, code: 'SYNC_TOOL_NAME_TAKEN' }],
      });
      store.deleteConnector(other, 'removed');
      store.createLocalServer(other, { id: SERVER, name: 'Playwright', command: 'npx', args: [], secretNames: ['TOKEN'] });
      store.clearPending(other, 'build_local_mcp_servers', [{ id: SERVER }]);
      store.savePreference(other, { scope: 'agent', id: 'bundled:codex', level: 'edit' });
      store.clearPending(other, 'build_coding_preferences', [{ scope: 'agent', id: 'bundled:codex' }]);
      const later = '2027-01-01T00:00:00Z';

      const applied = store.applySettings(other, {
        hash: 'h1',
        connectors: [
          pulled('deepwiki', DEEPWIKI.ref, '2026-01-01T00:00:00Z', { label: 'Older but pushed', cloud: true }),
          pulled('pending', 'https://pending.example/mcp', '2026-01-01T00:00:00Z', { label: 'Older' }),
          pulled('removed', 'https://removed.example/mcp', later),
          pulled('website', 'https://website.example/mcp', later, { credentialRef: 'WEB', cloud: true, headers: { Authorization: 'Bearer {{credential.token}}', n: 1 } }),
          { id: 'spec-1a2b3c4d', kind: 'openapi', label: 'api.example.com', ref: 'https://api.example.com/openapi.json', credentialRef: 'API', updatedAt: later, cloud: false,
            operations: [{ name: 'list', description: 'Lists.', parameters: { type: 'object' }, request: { method: 'GET', url: 'https://api.example.com/x' }, responseTransform: null }] },
        ],
        localMcpServers: [],
        codingPreferences: [{ scope: 'chat', id: 'c1', level: 'read', mcpServers: [{ kind: 'connector', id: 'website' }, { kind: 'odd', id: 'x' }], updatedAt: later }],
      });

      expect(applied).toEqual({ written: 4, removed: 2, removedRefs: ['GONE'], removedServers: [{ id: SERVER, secretNames: ['TOKEN'] }] });
      expect(store.connector(other, 'deepwiki')).toMatchObject({ label: 'Older but pushed', inCloud: true });
      expect(store.connector(other, 'pending')).toMatchObject({ label: 'DeepWiki' });
      expect(store.connector(other, 'removed')).toBeNull();
      expect(store.connector(other, 'gone')).toBeNull();
      expect(store.connector(other, 'refused')).not.toBeNull();
      expect(store.connector(other, 'website')).toMatchObject({ credentialRef: 'WEB', headers: { Authorization: 'Bearer {{credential.token}}' }, inCloud: true, tools: [{ name: 't', description: '' }] });
      expect(store.connector(other, 'spec-1a2b3c4d')!.operations).toEqual([expect.objectContaining({
        name: 'list', parameters: '{"type":"object"}', request: '{"method":"GET","url":"https://api.example.com/x"}', responseTransform: '', credentialRef: 'API', originRef: 'https://api.example.com/openapi.json', status: 'active',
      })]);
      expect(store.localServer(other, SERVER)).toBeNull();
      expect(store.preference(other, 'chat', 'c1')).toMatchObject({ level: 'read', mcpServers: [{ kind: 'connector', id: 'website' }], updatedAt: later });
      expect(store.preference(other, 'agent', 'bundled:codex')).not.toBeNull();
      expect(store.pendingChanges(other).build_connectors).toEqual([{ id: 'pending' }, { id: 'removed' }]);
      expect(store.syncedConnectors(other)).toEqual(['deepwiki', 'spec-1a2b3c4d', 'website']);
      expect(store.connector(other, 'spec-1a2b3c4d')?.inCloud).toBe(false);
      store.markKeyInCloud(other, 'API');
      expect(store.connector(other, 'spec-1a2b3c4d')?.inCloud).toBe(true);
      expect(store.credentialRefInUse(other, 'API')).toBe(true);
      expect(store.credentialRefInUse(other, 'GONE')).toBe(false);
      // Another account's connector is no use of this one's key.
      expect(store.credentialRefInUse('cus_none', 'API')).toBe(false);
    });

    it('renames connectors all at once as the server named them, a pending one in the way stepping aside, and the preferences follow', () => {
      store.putConnector(other, { ...DEEPWIKI, id: 'notion', ref: 'https://a.example/mcp' });
      store.putConnector(other, { ...DEEPWIKI, id: 'notion_2', ref: 'https://b.example/mcp' });
      store.putConnector(other, { ...DEEPWIKI, id: 'wiki', ref: DEEPWIKI.ref });
      store.putConnector(other, { ...DEEPWIKI, id: 'deepwiki', ref: DEEPWIKI.ref });
      store.putConnector(other, { ...DEEPWIKI, id: 'linear', ref: 'https://linear.example/mcp' });
      store.putConnector(other, { ...DEEPWIKI, id: 'linear_2', ref: 'https://not-yet-pushed.example/mcp' });
      store.markPushed(other, ['notion', 'notion_2', 'wiki', 'deepwiki', 'linear'].map((id) => ({ table: 'build_connectors', key: { id } })), {});
      store.savePreference(other, { scope: 'chat', id: 'c1', level: 'read', mcpServers: [{ kind: 'connector', id: 'notion' }, { kind: 'connector', id: 'notion_2' }, { kind: 'connector', id: 'wiki' }, { kind: 'connector', id: 'linear_2' }] });

      store.renameConnectors(other, { notion: 'notion_2', notion_2: 'notion_2_2', wiki: 'deepwiki', linear: 'linear_2', missing: 'x' });

      expect(refs(other).sort()).toEqual([
        ['deepwiki', DEEPWIKI.ref], ['linear_2', 'https://linear.example/mcp'], ['linear_2_2', 'https://not-yet-pushed.example/mcp'], ['notion_2', 'https://a.example/mcp'], ['notion_2_2', 'https://b.example/mcp'],
      ]);
      expect(store.pendingChanges(other).build_connectors).toEqual([{ id: 'linear_2_2' }]);
      expect(store.preference(other, 'chat', 'c1')!.mcpServers).toEqual([
        { kind: 'connector', id: 'notion_2' }, { kind: 'connector', id: 'notion_2_2' }, { kind: 'connector', id: 'deepwiki' }, { kind: 'connector', id: 'linear_2_2' },
      ]);
    });

    it("settles the connectors an attach brings: the same address is one connector, the later change kept; another takes a free id; removed ones never move", () => {
      store.putConnector('cust_1', { ...DEEPWIKI, label: 'Account copy', credentialRef: 'WIKI' });
      store.putConnector('cust_1', { ...DEEPWIKI, id: 'notion', ref: 'https://mcp.notion.com/mcp' });
      store.putConnector('cust_1', { ...DEEPWIKI, id: 'gone', ref: 'https://gone.example/mcp' });
      store.deleteConnector('cust_1', 'gone');
      store.markPushed('cust_1', ['deepwiki', 'notion', 'gone'].map((id) => ({ table: 'build_connectors', key: { id } })), {});
      store.markKeyInCloud('cust_1', 'WIKI');
      store.putConnector(local, { ...DEEPWIKI, label: 'Mac copy', credentialRef: 'WIKI' });
      store.putConnector(local, { ...DEEPWIKI, id: 'notion', ref: 'https://notes.example/mcp' });
      store.putConnector(local, { ...DEEPWIKI, id: 'gone', ref: 'https://other.example/mcp' });
      store.putConnector(local, { ...DEEPWIKI, id: 'dropped', ref: 'https://dropped.example/mcp' });
      store.deleteConnector(local, 'dropped');
      store.createLocalServer(local, { id: SERVER, name: 'Gone', command: 'x', args: [], secretNames: [] });
      store.deleteLocalServer(local, SERVER);
      store.savePreference(local, { scope: 'chat', id: 'c1', level: 'read', mcpServers: [{ kind: 'connector', id: 'notion' }] });

      store.attachPartition(local, 'cust_1');

      expect(refs('cust_1').sort()).toEqual([['deepwiki', DEEPWIKI.ref], ['gone', 'https://other.example/mcp'], ['notion', 'https://mcp.notion.com/mcp'], ['notion_2', 'https://notes.example/mcp']]);
      expect(store.connector('cust_1', 'deepwiki')).toMatchObject({ label: 'Mac copy', inCloud: true });
      expect(store.preference('cust_1', 'chat', 'c1')!.mcpServers).toEqual([{ kind: 'connector', id: 'notion_2' }]);
      expect(store.raw('select id from build_connectors where account_id = ? and id = ?', 'cust_1', 'dropped')).toEqual([]);
      expect(store.raw('select id from build_local_mcp_servers')).toEqual([]);
      expect(store.connectors(local)).toEqual([]);
      expect(store.pendingChanges('cust_1').build_connectors).toEqual([{ id: 'deepwiki' }, { id: 'gone' }, { id: 'notion_2' }]);
    });

    it('keeps the settings hash with the sync state, and counts connectors and Mac-run servers', () => {
      store.setSyncState(other, { cursor: 'c1' });
      store.setSyncState(other, { settingsHash: 'abc' });
      expect(store.syncState(other)).toMatchObject({ cursor: 'c1', settingsHash: 'abc' });
      store.putConnector(other, DEEPWIKI);
      store.createLocalServer(other, { id: SERVER, name: 'Playwright', command: 'npx', args: [], secretNames: [] });
      expect(store.counts(other).connectors).toBe(2);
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
  describe('instructions and parts (UA-544)', () => {
    const PART = '6f1c2b3a-4d5e-4f60-8a1b-2c3d4e5f6a7b';
    const PART_2 = '7a2d3c4b-5e6f-4a71-9b2c-3d4e5f6a7b8c';
    const INS = '8b3e4d5c-6f7a-4b82-8c3d-4e5f6a7b8c9d';
    const INS_2 = '9c4f5e6d-7a8b-4c93-9d4e-5f6a7b8c9d0e';

    it('migrates a v1 and a v2 store to the latest with every row kept, the new tables empty and the new columns null', () => {
      store.close();
      for (const past of [1, 2]) {
        const old = path.join(dir, `kept-v${past}.sqlite`);
        const db = new DatabaseSync(old);
        db.exec('create table build_schema_version (version integer not null)');
        db.prepare('insert into build_schema_version (version) values (0)').run();
        for (const migration of MIGRATIONS.filter((m) => m.version <= past)) {
          for (const statement of migration.statements) db.exec(statement);
          db.prepare('update build_schema_version set version = ?').run(migration.version);
        }
        seedPastStore(db, past);
        const before = rowCounts(db);
        db.close();

        const migrated = new BuildStore(old, { now: ticking() });
        expect(migrated.migrated).toEqual({ from: past, to: BUILD_SCHEMA_VERSION });
        const check = new DatabaseSync(old);
        const after = rowCounts(check);
        check.close();
        expect(Object.keys(before).length).toBe(14);
        for (const [table, n] of Object.entries(before)) expect([table, after[table]]).toEqual([table, n]);
        for (const table of ['build_parts', 'build_part_drafts', 'build_part_versions', 'build_instructions', 'build_instruction_drafts', 'build_instruction_versions', 'build_part_followers', 'build_instruction_usage', 'build_guard_release', 'build_connectors', 'build_job_mcp_calls']) {
          expect([table, after[table]]).toEqual([table, 0]);
        }
        expect(migrated.message(local, 'm1')).toMatchObject({ content: 'hello', errorJson: past >= 2 ? '{"code":"X"}' : null, instructionId: null, instructionVersion: null });
        expect(migrated.job(local, 'j1')).toMatchObject({ status: 'finished', agentId: 'a1', instructionId: null, instructionVersion: null });
        expect(migrated.agent(local, 'a1')!.spec).toEqual({ graphId: 'a1', name: 'Fixer' });
        expect(migrated.versions(local, 'a1')).toHaveLength(1);
        expect(migrated.syncState(local)!.cursor).toBe('c-9');
        expect(migrated.counts(local)).toEqual({ conversations: 1, projects: 1, messages: 1, agents: 1, localAgents: 1, jobs: 1, instructions: 0, parts: 0, connectors: 1 });
        expect(() => migrated.raw(`update build_messages set content = 'changed' where id = 'm1'`)).toThrow(/append-only/);
        migrated.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'New', [textBlock('x')]), origin: 'local' });
        expect(migrated.instructions(local).map((i) => i.id)).toEqual([INS]);
        migrated.removePartition(local);
        expect(migrated.counts(local)).toEqual({ conversations: 0, projects: 0, messages: 0, agents: 0, localAgents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 });
        migrated.close();
      }
      store = new BuildStore(file, { now: ticking() });
    });

    it('keeps an instruction whole, with its name, role and version from the snapshot unless given, and lists the live ones most recently updated first', () => {
      const first = store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'Early-stage VC', [textBlock('Be brief.')]), origin: 'local' });
      expect(first).toMatchObject({ id: INS, accountId: local, name: 'Early-stage VC', origin: 'local', role: 'OWNER', version: 1, deletedAt: null });
      expect((first.snapshot as { blocks: unknown[] }).blocks).toEqual([textBlock('Be brief.')]);
      store.putInstruction(local, { id: INS_2, name: 'Given name', role: 'EDIT', version: 4, snapshot: instructionSnapshot(INS_2, 'Ignored', []), origin: 'account', updatedAt: '2026-12-01T00:00:00.000Z' });
      expect(store.instruction(local, INS_2)).toMatchObject({ name: 'Given name', role: 'EDIT', version: 4, origin: 'account', updatedAt: '2026-12-01T00:00:00.000Z' });
      expect(store.instructions(local).map((i) => i.id)).toEqual([INS, INS_2]);
      expect(store.instructions(local, 'account').map((i) => i.id)).toEqual([INS_2]);
      const minted = store.putPart(local, { snapshot: { name: 'Citations', text: 'Cite sources.' }, origin: 'local' });
      expect(minted.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(minted).toMatchObject({ name: 'Citations', version: 0, role: 'OWNER' });
      expect(store.parts(local).map((p) => p.id)).toEqual([minted.id]);
      expect(store.part(other, minted.id)).toBeNull();
    });

    it('keeps the seven tables apart per partition', () => {
      store.putPart(local, { id: PART, snapshot: partSnapshot(PART, 'Citations', 'Cite.'), origin: 'local' });
      store.savePartDraft(local, PART, { snapshot: { name: 'Citations', text: 'Cite more.' } });
      store.addPartVersion(local, PART, { snapshot: { name: 'Citations', text: 'Cite.' } });
      store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'Mine', [partBlock(PART)]), origin: 'local' });
      store.saveInstructionDraft(local, INS, { snapshot: { name: 'Mine', blocks: [] } });
      store.addInstructionVersion(local, INS, { snapshot: { name: 'Mine' } });

      expect(store.instructions(other)).toEqual([]);
      expect(store.instruction(other, INS)).toBeNull();
      expect(store.instructionDraft(other, INS)).toBeNull();
      expect(store.instructionVersions(other, INS)).toEqual([]);
      expect(store.parts(other)).toEqual([]);
      expect(store.part(other, PART)).toBeNull();
      expect(store.partDraft(other, PART)).toBeNull();
      expect(store.partVersions(other, PART)).toEqual([]);
      expect(store.followersOf(other, PART)).toEqual([]);
      expect(store.counts(other)).toMatchObject({ instructions: 0, parts: 0 });
      expect(store.deleteInstruction(other, INS)).toBe(false);
      expect(store.deletePart(other, PART)).toBe(false);
      expect(() => store.addInstructionVersion(other, INS, {})).toThrow(/not in partition/);
      expect(() => store.addPartVersion(other, PART, {})).toThrow(/not in partition/);
      store.putInstruction(other, { id: INS, snapshot: instructionSnapshot(INS, 'Theirs, same id', []), origin: 'account' });
      expect(store.instruction(other, INS)!.name).toBe('Theirs, same id');
      expect(store.instruction(local, INS)!.name).toBe('Mine');
      expect(store.followersOf(local, PART).map((f) => f.instructionId)).toEqual([INS]);
      for (const table of ['build_parts', 'build_part_drafts', 'build_part_versions', 'build_instructions', 'build_instruction_drafts', 'build_instruction_versions', 'build_part_followers']) {
        expect(PARTITIONED_TABLES).toContain(table);
      }
    });

    it('attaches them to an account: rows move with their ids, committed ones are marked, version-0 ones stay unmarked, and the account\'s drafts win', () => {
      store.putPart(local, { id: PART, snapshot: partSnapshot(PART, 'Citations', 'Cite.'), origin: 'local' });
      store.savePartDraft(local, PART, { from: 'local' });
      store.addPartVersion(local, PART, { v: 1 });
      store.putPart(local, { id: PART_2, snapshot: partSnapshot(PART_2, 'Draft only', '', 0), origin: 'local' });
      store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'Mine', [partBlock(PART, 1)]), origin: 'local' });
      store.saveInstructionDraft(local, INS, { from: 'local' });
      store.addInstructionVersion(local, INS, { v: 1 });
      store.clearPending(local, 'build_parts', [{ id: PART }]);
      store.clearPending(local, 'build_instructions', [{ id: INS }]);
      store.saveInstructionDraft('cust_1', INS, { from: 'account' });

      store.attachPartition(local, 'cust_1');

      for (const table of PARTITIONED_TABLES) expect([table, store.raw(`select count(*) as n from ${table} where account_id = 'local'`)[0].n]).toEqual([table, 0]);
      expect(store.part('cust_1', PART)).toMatchObject({ id: PART, name: 'Citations', version: 1 });
      expect(store.partDraft('cust_1', PART)!.draft).toEqual({ from: 'local' });
      expect(store.partVersions('cust_1', PART).map((v) => v.version)).toEqual([1]);
      expect(store.instruction('cust_1', INS)).toMatchObject({ id: INS, name: 'Mine' });
      expect(store.instructionDraft('cust_1', INS)!.draft).toEqual({ from: 'account' });
      expect(store.instructionVersions('cust_1', INS).map((v) => v.version)).toEqual([1]);
      expect(store.followersOf('cust_1', PART)).toEqual([{ instructionId: INS, name: 'Mine', mode: 'pinned', pinnedVersion: 1 }]);
      expect(store.pendingChanges('cust_1').build_parts).toEqual([{ id: PART }]);
      expect(store.pendingChanges('cust_1').build_instructions).toEqual([{ id: INS }]);
      expect(store.pendingParts('cust_1').map((p) => p.id)).toEqual([PART]);
      expect(store.part('cust_1', PART_2)!.version).toBe(0);
      expect(store.counts('cust_1')).toMatchObject({ instructions: 1, parts: 2 });
    });

    it('removes them with the partition, versions and followers included, and leaves the other partition alone', () => {
      for (const partition of [local, other]) {
        store.putPart(partition, { id: PART, snapshot: partSnapshot(PART, 'Citations', 'Cite.'), origin: 'local' });
        store.savePartDraft(partition, PART, {});
        store.addPartVersion(partition, PART, {});
        store.putInstruction(partition, { id: INS, snapshot: instructionSnapshot(INS, 'Mine', [partBlock(PART)]), origin: 'local' });
        store.saveInstructionDraft(partition, INS, {});
        store.addInstructionVersion(partition, INS, {});
      }
      store.upsertAccount({ id: other, kind: 'customer', displayName: 'Them' });
      store.removePartition(other);
      const left = (table: string, partition: string) => Number(store.raw(`select count(*) as n from ${table} where account_id = ?`, partition)[0].n);
      for (const table of ['build_parts', 'build_part_drafts', 'build_part_versions', 'build_instructions', 'build_instruction_drafts', 'build_instruction_versions', 'build_part_followers']) {
        expect([table, left(table, other), left(table, local)]).toEqual([table, 0, 1]);
      }
      expect(store.raw('select count(*) as n from build_guard_release')[0].n).toBe(0);
      expect(() => store.raw('delete from build_instruction_versions where account_id = ?', local)).toThrow(/append-only/);
    });

    it('keeps drafts per partition and versions numbered one past the last, for both kinds', () => {
      store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'Mine', [], 0), origin: 'local' });
      store.putPart(local, { id: PART, snapshot: partSnapshot(PART, 'Citations', '', 0), origin: 'local' });
      expect(store.instructionDraft(local, INS)).toBeNull();
      store.saveInstructionDraft(local, INS, { baseVersion: 0, rev: 1, snapshot: { name: 'Mine', blocks: [textBlock('a')] } });
      store.saveInstructionDraft(local, INS, { baseVersion: 0, rev: 2, snapshot: { name: 'Mine', blocks: [textBlock('ab')] } });
      expect(store.instructionDraft(local, INS)).toMatchObject({ draft: { rev: 2, snapshot: { blocks: [textBlock('ab')] } } });
      store.savePartDraft(local, PART, { rev: 1 });
      expect(store.partDraft(local, PART)!.draft).toEqual({ rev: 1 });
      expect(store.addInstructionVersion(local, INS, { reason: 'CREATED' })).toBe(1);
      expect(store.addInstructionVersion(local, INS, { reason: 'COMMITTED' })).toBe(2);
      expect(store.addPartVersion(local, PART, { reason: 'CREATED' })).toBe(1);
      expect(store.instructionVersions(local, INS)).toEqual([
        { itemId: INS, version: 1, record: { reason: 'CREATED' }, createdAt: expect.any(String) },
        { itemId: INS, version: 2, record: { reason: 'COMMITTED' }, createdAt: expect.any(String) },
      ]);
      expect(store.partVersions(local, PART).map((v) => [v.itemId, v.version])).toEqual([[PART, 1]]);
      expect(store.deleteInstructionDraft(local, INS)).toBe(true);
      expect(store.deleteInstructionDraft(local, INS)).toBe(false);
      expect(store.deletePartDraft(local, PART)).toBe(true);
      expect(store.instructionDraft(local, INS)).toBeNull();
      expect(() => store.addInstructionVersion(local, 'nope', {})).toThrow(/not in partition/);
    });

    it('refuses any change or delete of a version: they are append-only, while attach still moves them', () => {
      store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'Mine', []), origin: 'local' });
      store.putPart(local, { id: PART, snapshot: partSnapshot(PART, 'Citations', 'Cite.'), origin: 'local' });
      store.addInstructionVersion(local, INS, { text: 'v1' });
      store.addPartVersion(local, PART, { text: 'v1' });
      for (const [table, column] of [['build_instruction_versions', 'instruction_id'], ['build_part_versions', 'part_id']]) {
        expect(() => store.raw(`update ${table} set record_json = '{}'`)).toThrow(/append-only/);
        expect(() => store.raw(`update ${table} set version = 9`)).toThrow(/append-only/);
        expect(() => store.raw(`update ${table} set ${column} = 'other'`)).toThrow(/append-only/);
        expect(() => store.raw(`update ${table} set created_at = 'then'`)).toThrow(/append-only/);
        expect(() => store.raw(`delete from ${table}`)).toThrow(/append-only/);
      }
      expect(store.instructionVersions(local, INS)[0].record).toEqual({ text: 'v1' });
      store.attachPartition(local, 'cust_1');
      expect(store.instructionVersions('cust_1', INS)[0].record).toEqual({ text: 'v1' });
      expect(store.partVersions('cust_1', PART)[0].record).toEqual({ text: 'v1' });
      expect(store.deleteInstruction('cust_1', INS)).toBe(true);
      expect(store.instructionVersions('cust_1', INS)).toHaveLength(1);
    });

    it('keeps the followers index on every put: parts added, changed between following and pinned, and removed', () => {
      store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'First', [textBlock('Intro'), partBlock(PART), partBlock(PART_2, 3)]), origin: 'local' });
      store.putInstruction(local, { id: INS_2, snapshot: instructionSnapshot(INS_2, 'Second', [partBlock(PART, 2), partBlock(PART, null)]), origin: 'local' });
      expect(store.followersOf(local, PART)).toEqual([
        { instructionId: INS, name: 'First', mode: 'latest', pinnedVersion: null },
        { instructionId: INS_2, name: 'Second', mode: 'pinned', pinnedVersion: 2 },
      ]);
      expect(store.followersOf(local, PART_2)).toEqual([{ instructionId: INS, name: 'First', mode: 'pinned', pinnedVersion: 3 }]);

      store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'First', [partBlock(PART, 5), textBlock('Outro')]), origin: 'local' });
      expect(store.followersOf(local, PART)[0]).toEqual({ instructionId: INS, name: 'First', mode: 'pinned', pinnedVersion: 5 });
      expect(store.followersOf(local, PART_2)).toEqual([]);

      store.putInstruction(local, { id: INS_2, snapshot: instructionSnapshot(INS_2, 'Second', [textBlock('no parts now')]), origin: 'local' });
      expect(store.followersOf(local, PART).map((f) => f.instructionId)).toEqual([INS]);

      store.putInstruction(local, { id: INS_2, snapshot: { name: 'No blocks at all', instruction: 'text' }, origin: 'local' });
      store.putInstruction(local, { id: INS_2, snapshot: instructionSnapshot(INS_2, 'Second', [partBlock(PART)]), origin: 'local' });
      expect(store.deleteInstruction(local, INS)).toBe(true);
      expect(store.followersOf(local, PART)).toEqual([{ instructionId: INS_2, name: 'Second', mode: 'latest', pinnedVersion: null }]);
      expect(store.raw(`select count(*) as n from build_part_followers where instruction_id = ?`, INS)[0].n).toBe(0);
    });

    it('counts the live instructions and parts of a partition', () => {
      store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'A', []), origin: 'local' });
      store.putInstruction(local, { id: INS_2, snapshot: instructionSnapshot(INS_2, 'B', [], 0), origin: 'local' });
      store.putPart(local, { id: PART, snapshot: partSnapshot(PART, 'P', 't'), origin: 'local' });
      store.putPart(local, { id: PART_2, snapshot: partSnapshot(PART_2, 'Q', 't'), origin: 'account' });
      expect(store.counts(local)).toMatchObject({ instructions: 2, parts: 2 });
      store.deleteInstruction(local, INS);
      store.deletePart(local, PART_2);
      expect(store.counts(local)).toEqual({ conversations: 0, projects: 0, messages: 0, agents: 0, localAgents: 0, jobs: 0, instructions: 1, parts: 1, connectors: 0 });
    });

    it('never marks an item with version 0 for sync, and marks it once its first commit gives it v1', () => {
      const heard: string[] = [];
      store.onChange((partition) => heard.push(partition));
      store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'Draft', [], 0), origin: 'local' });
      store.putPart(local, { id: PART, snapshot: partSnapshot(PART, 'Draft', '', 0), origin: 'local', pendingSync: true });
      store.saveInstructionDraft(local, INS, { baseVersion: 0 });
      expect(store.pendingChanges(local).build_instructions).toEqual([]);
      expect(store.pendingChanges(local).build_parts).toEqual([]);
      expect(store.pendingInstructions(local)).toEqual([]);
      expect(store.pendingParts(local)).toEqual([]);
      expect(store.pendingCount(local, PUSHED_TABLES)).toBe(0);
      expect(heard).toEqual([]);
      store.raw(`update build_parts set pending_sync = 1 where id = ?`, PART);
      expect(store.pendingParts(local)).toEqual([]);
      store.raw(`update build_parts set pending_sync = 0 where id = ?`, PART);

      store.atomically(() => {
        store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'Draft', [textBlock('done')], 1), origin: 'local' });
        store.addInstructionVersion(local, INS, { reason: 'CREATED' });
      });
      expect(store.pendingInstructions(local).map((i) => [i.id, i.version])).toEqual([[INS, 1]]);
      expect(store.pendingCount(local, PUSHED_TABLES)).toBe(1);
      expect(heard).toEqual([local]);

      const discarded = store.putPart(local, { id: PART_2, snapshot: partSnapshot(PART_2, 'Gone', '', 0), origin: 'local' });
      expect(store.deletePart(local, discarded.id)).toBe(true);
      expect(store.pendingChanges(local).build_parts).toEqual([]);
      expect(store.raw('select pending_sync from build_parts where id = ?', PART_2)[0].pending_sync).toBe(0);
      expect(heard).toEqual([local]);
    });

    it('tombstones a delete: hidden, marked, drafts gone, versions kept; and a pull obeys last writer wins, tombstones and local deletes', () => {
      store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'Mine', []), origin: 'local' });
      store.saveInstructionDraft(local, INS, { rev: 1 });
      store.addInstructionVersion(local, INS, {});
      expect(store.deleteInstruction(local, INS)).toBe(true);
      expect(store.instruction(local, INS)).toBeNull();
      expect(store.instructionDraft(local, INS)).toBeNull();
      expect(store.instructionVersions(local, INS)).toHaveLength(1);
      expect(store.raw('select deleted_at from build_instructions where id = ?', INS)[0].deleted_at).not.toBeNull();
      expect(store.pendingInstructions(local).map((i) => [i.id, i.deletedAt !== null])).toEqual([[INS, true]]);
      expect(store.deleteInstruction(local, INS)).toBe(false);

      const P = 'cust_1';
      const applied = store.applyPull(P, {
        parts: [
          { id: 'PRT-lib', updatedAt: '2026-12-10T00:00:00.000Z', snapshot: { id: 'PRT-lib', version: 3, name: 'Library part', text: 'Public text' } },
          { id: 'PRT-mine', updatedAt: '2026-12-10T00:00:00.000Z', role: 'OWNER', snapshot: partSnapshot('PRT-mine', 'Mine on the server', 'x', 2) },
        ],
        instructions: [{ id: 'INS-1', updatedAt: '2026-12-10T00:00:00.000Z', snapshot: instructionSnapshot('INS-1', 'Server one', [partBlock('PRT-lib', 3)], 7) }],
      });
      expect(applied).toMatchObject({ parts: 2, instructions: 1 });
      expect(store.part(P, 'PRT-lib')).toMatchObject({ origin: 'account', role: 'VIEW', version: 3, name: 'Library part' });
      expect(store.part(P, 'PRT-mine')).toMatchObject({ origin: 'account', role: 'OWNER', version: 2 });
      expect(store.instruction(P, 'INS-1')).toMatchObject({ origin: 'account', role: 'OWNER', version: 7, name: 'Server one' });
      expect(store.followersOf(P, 'PRT-lib').map((f) => [f.instructionId, f.mode, f.pinnedVersion])).toEqual([['INS-1', 'pinned', 3]]);
      expect(store.pendingCount(P)).toBe(0);

      const older = store.applyPull(P, { instructions: [{ id: 'INS-1', updatedAt: '2026-12-09T00:00:00.000Z', snapshot: instructionSnapshot('INS-1', 'Older', [], 6) }] });
      expect(older.instructions).toBe(0);
      expect(store.instruction(P, 'INS-1')!.name).toBe('Server one');
      store.putInstruction(P, { id: 'INS-1', snapshot: instructionSnapshot('INS-1', 'Edited here', [], 8), origin: 'account', pendingSync: true, updatedAt: '2026-12-11T00:00:00.000Z' });
      store.applyPull(P, { instructions: [{ id: 'INS-1', updatedAt: '2026-12-10T12:00:00.000Z', snapshot: instructionSnapshot('INS-1', 'Not newer', [], 8) }] });
      expect(store.instruction(P, 'INS-1')!.name).toBe('Edited here');
      store.applyPull(P, { instructions: [{ id: 'INS-1', updatedAt: '2026-12-12T00:00:00.000Z', name: 'Newer on the server', snapshot: instructionSnapshot('INS-1', 'x', [], 9) }] });
      expect(store.instruction(P, 'INS-1')).toMatchObject({ name: 'Newer on the server', version: 9 });
      expect(store.pendingChanges(P).build_instructions).toEqual([]);

      store.deletePart(P, 'PRT-mine');
      store.applyPull(P, { parts: [{ id: 'PRT-mine', updatedAt: '2027-01-01T00:00:00.000Z', snapshot: partSnapshot('PRT-mine', 'Edited elsewhere', 'y', 3) }] });
      expect(store.part(P, 'PRT-mine')).toBeNull();
      expect(store.raw('select name from build_parts where account_id = ? and id = ?', P, 'PRT-mine')[0].name).toBe('Mine on the server');

      store.saveInstructionDraft(P, 'INS-1', { rev: 1 });
      const gone = store.applyPull(P, { tombstones: [{ table: 'instructions', id: 'INS-1', deletedAt: '2026-12-13T00:00:00.000Z' }, { table: 'parts', id: 'PRT-lib', deletedAt: '2026-12-13T00:00:00.000Z' }] });
      expect(gone.tombstones).toBe(2);
      expect(store.instruction(P, 'INS-1')).toBeNull();
      expect(store.part(P, 'PRT-lib')).toBeNull();
      expect(store.instructionDraft(P, 'INS-1')).toBeNull();
      expect(store.followersOf(P, 'PRT-lib')).toEqual([]);
      store.applyPull(P, { instructions: [{ id: 'INS-1', updatedAt: '2027-01-01T00:00:00.000Z', snapshot: instructionSnapshot('INS-1', 'After the tombstone', []) }] });
      expect(store.instruction(P, 'INS-1')).toBeNull();
      expect(store.pendingCount(P)).toBe(1);
    });

    it('takes a clamp into a part or an instruction just before the server\'s time, so the version the server made then wins the next pull (UA-549)', () => {
      store.putPart(local, { id: PART, snapshot: partSnapshot(PART, 'P', 't'), origin: 'local' });
      store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'I', []), origin: 'local' });
      store.markPushed(local, [{ table: 'build_parts', key: { id: PART } }, { table: 'build_instructions', key: { id: INS } }], {
        clamped: [{ table: 'parts', id: PART, updatedAt: '2026-12-22T00:00:00.000Z' }, { table: 'instructions', id: INS, updatedAt: '2026-12-22T00:00:01.000Z' }],
      });
      expect(store.part(local, PART)!.updatedAt).toBe('2026-12-21T23:59:59.999Z');
      expect(store.instruction(local, INS)!.updatedAt).toBe('2026-12-22T00:00:00.999Z');
      expect(store.pendingCount(local)).toBe(0);
      store.applyPull(local, { instructions: [{ id: INS, updatedAt: '2026-12-22T00:00:01.000Z', version: 2, snapshot: instructionSnapshot(INS, 'Server kept', []) }] });
      expect(store.instruction(local, INS)!.name).toBe('Server kept');
    });

    it('pushes parts, then instructions, then agents: the registries and the order their id maps are applied in', () => {
      expect(ID_MAPPED_KINDS).toEqual(['part', 'instruction', 'agent']);
      expect(PUSHED_TABLES.slice(0, 3)).toEqual(['build_parts', 'build_instructions', 'build_agents']);
      expect(Object.keys(SYNCED_TABLES).slice(0, 3)).toEqual(['build_parts', 'build_instructions', 'build_agents']);
      expect(SYNC_TABLE_NAMES.parts).toBe('build_parts');
      expect(SYNC_TABLE_NAMES.instructions).toBe('build_instructions');
      expect(PUSHED_TABLES).not.toContain('build_part_followers');
    });

    describe('rewriteIds', () => {
      it('gives a part the server\'s id on its row, drafts and versions, and inside every instruction, draft and version that names it', () => {
        store.putPart(local, { id: PART, snapshot: partSnapshot(PART, 'Citations', 'Cite.'), origin: 'local' });
        store.savePartDraft(local, PART, { snapshot: { name: 'Citations', text: 'Cite more.' } });
        store.addPartVersion(local, PART, { snapshot: { name: 'Citations', text: 'Cite.' } });
        store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'Uses it', [textBlock(`mentions ${PART} in text`), partBlock(PART), partBlock(PART_2, 1)]), origin: 'local' });
        store.saveInstructionDraft(local, INS, { baseVersion: 1, snapshot: { name: 'Uses it', blocks: [partBlock(PART, 1), textBlock('more')] } });
        store.addInstructionVersion(local, INS, {
          reason: 'CREATED',
          snapshot: { name: 'Uses it', instruction: 'Cite.', blocks: [partBlock(PART)], frozen: { [PART]: { name: 'Citations', version: 1, text: 'Cite.' }, [PART_2]: { name: 'Other', version: 1, text: 'o' } } },
        });
        store.putInstruction(local, { id: INS_2, snapshot: instructionSnapshot(INS_2, 'Unrelated', [partBlock(PART_2)]), origin: 'local' });
        const unrelated = store.raw('select snapshot_json from build_instructions where id = ?', INS_2)[0].snapshot_json;

        store.rewriteIds(local, 'part', { [PART]: 'PRT-server' });

        expect(store.part(local, PART)).toBeNull();
        const part = store.part(local, 'PRT-server')!;
        expect(part).toMatchObject({ id: 'PRT-server', name: 'Citations', origin: 'local' });
        expect((part.snapshot as { id: string }).id).toBe('PRT-server');
        expect(store.pendingChanges(local).build_parts).toEqual([]);
        expect(store.partDraft(local, 'PRT-server')!.draft).toEqual({ snapshot: { name: 'Citations', text: 'Cite more.' } });
        expect(store.partVersions(local, 'PRT-server').map((v) => v.itemId)).toEqual(['PRT-server']);
        const snapshot = store.instruction(local, INS)!.snapshot as { blocks: { partId?: string; text?: string }[]; parts: { partId: string }[] };
        expect(snapshot.blocks).toEqual([textBlock(`mentions ${PART} in text`), partBlock('PRT-server'), partBlock(PART_2, 1)]);
        expect(snapshot.parts.map((p) => p.partId)).toEqual(['PRT-server', PART_2]);
        expect(store.instructionDraft(local, INS)!.draft).toEqual({ baseVersion: 1, snapshot: { name: 'Uses it', blocks: [partBlock('PRT-server', 1), textBlock('more')] } });
        const version = store.instructionVersions(local, INS)[0].record as { snapshot: { blocks: unknown[]; frozen: Record<string, unknown> } };
        expect(version.snapshot.blocks).toEqual([partBlock('PRT-server')]);
        expect(Object.keys(version.snapshot.frozen).sort()).toEqual([PART_2, 'PRT-server'].sort());
        expect(version.snapshot.frozen['PRT-server']).toEqual({ name: 'Citations', version: 1, text: 'Cite.' });
        expect(store.followersOf(local, 'PRT-server').map((f) => f.instructionId)).toEqual([INS]);
        expect(store.followersOf(local, PART)).toEqual([]);
        expect(store.raw('select snapshot_json from build_instructions where id = ?', INS_2)[0].snapshot_json).toBe(unrelated);
        expect(store.pendingInstructions(local).map((i) => i.id).sort()).toEqual([INS, INS_2].sort());
        expect(store.raw('select count(*) as n from build_guard_release')[0].n).toBe(0);
        expect(() => store.raw(`update build_instruction_versions set record_json = '{}'`)).toThrow(/append-only/);
      });

      it('gives an instruction the server\'s id on its row, drafts, versions and followers rows, and on the messages and jobs that ran with it', () => {
        store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'Mine', [partBlock(PART)]), origin: 'local' });
        store.saveInstructionDraft(local, INS, { rev: 3 });
        store.addInstructionVersion(local, INS, { reason: 'CREATED' });
        const conversation = store.createConversation(local, { title: 'With it' });
        const message = store.appendMessage(local, { conversationId: conversation.id, role: 'user', content: 'q', instructionId: INS, instructionVersion: '1' });
        const plain = store.appendMessage(local, { conversationId: conversation.id, role: 'assistant', content: 'a', previousMessageId: message.id });
        const job = store.putJob(local, { status: 'finished', conversationId: conversation.id, instructionId: INS, instructionVersion: '1' });
        expect(store.message(local, message.id)).toMatchObject({ instructionId: INS, instructionVersion: '1' });

        store.markPushed(local, [{ table: 'build_instructions', key: { id: INS } }], { instructionIds: { [INS]: 'INS-server' } });

        expect(store.instruction(local, INS)).toBeNull();
        const moved = store.instruction(local, 'INS-server')!;
        expect((moved.snapshot as { id: string }).id).toBe('INS-server');
        expect(store.instructionDraft(local, 'INS-server')!.draft).toEqual({ rev: 3 });
        expect(store.instructionVersions(local, 'INS-server').map((v) => v.version)).toEqual([1]);
        expect(store.followersOf(local, PART).map((f) => f.instructionId)).toEqual(['INS-server']);
        expect(store.message(local, message.id)).toMatchObject({ content: 'q', instructionId: 'INS-server', instructionVersion: '1' });
        expect(store.message(local, plain.id)!.instructionId).toBeNull();
        expect(store.job(local, job.id)).toMatchObject({ instructionId: 'INS-server', instructionVersion: '1' });
        expect(store.pendingChanges(local).build_instructions).toEqual([]);
        expect(store.syncState(local)!.lastPushAt).not.toBeNull();
      });

      it('drops the local copy when the server\'s id is already here, for every kind, and points the references at the server\'s', () => {
        store.putPart(local, { id: 'PRT-server', snapshot: partSnapshot('PRT-server', 'Pulled', 'server text', 2), origin: 'account', pendingSync: false });
        store.putPart(local, { id: PART, snapshot: partSnapshot(PART, 'Local copy', 'local text'), origin: 'local' });
        store.savePartDraft(local, PART, { local: true });
        store.addPartVersion(local, PART, { local: true });
        store.putInstruction(local, { id: 'INS-server', snapshot: instructionSnapshot('INS-server', 'Pulled', [partBlock('PRT-server')], 4), origin: 'account', pendingSync: false });
        store.putInstruction(local, { id: INS, snapshot: instructionSnapshot(INS, 'Local copy', [partBlock(PART)]), origin: 'local' });
        store.saveInstructionDraft(local, INS, { blocks: [partBlock(PART)] });
        store.addInstructionVersion(local, INS, { blocks: [partBlock(PART)] });
        const conversation = store.createConversation(local, { title: 'c', agentId: 'agent-local' });
        const message = store.appendMessage(local, { conversationId: conversation.id, role: 'user', content: 'q', instructionId: INS, instructionVersion: '1' });
        const job = store.putJob(local, { status: 'running', agentId: 'agent-local', instructionId: INS });
        store.putAgent(local, { id: 'agent-server', spec: { graphId: 'agent-server', name: 'Pulled' }, origin: 'account', pendingSync: false });
        store.putAgent(local, { id: 'agent-local', spec: { graphId: 'agent-local', name: 'Local copy' }, origin: 'local' });
        store.saveDraft(local, 'agent-local', { d: 1 });
        store.addVersion(local, 'agent-local', {});
        store.savePreference(local, { scope: 'agent', id: 'agent-local', level: 'edit' });

        store.markPushed(local, [], { partIds: { [PART]: 'PRT-server' }, instructionIds: { [INS]: 'INS-server' }, agentIds: { 'agent-local': 'agent-server' } });

        expect(store.parts(local).map((p) => [p.id, p.name])).toEqual([['PRT-server', 'Pulled']]);
        expect(store.raw('select count(*) as n from build_parts where id = ?', PART)[0].n).toBe(0);
        expect(store.partDraft(local, PART)).toBeNull();
        expect(store.partVersions(local, PART)).toEqual([]);
        expect(store.partVersions(local, 'PRT-server')).toEqual([]);
        expect(store.instructions(local).map((i) => [i.id, i.name])).toEqual([['INS-server', 'Pulled']]);
        expect(store.instructionDraft(local, INS)).toBeNull();
        expect(store.instructionVersions(local, INS)).toEqual([]);
        expect(store.followersOf(local, 'PRT-server').map((f) => f.instructionId)).toEqual(['INS-server']);
        expect(store.raw('select count(*) as n from build_part_followers')[0].n).toBe(1);
        expect(store.message(local, message.id)!.instructionId).toBe('INS-server');
        expect(store.job(local, job.id)).toMatchObject({ instructionId: 'INS-server', agentId: 'agent-server' });
        expect(store.agents(local).map((a) => [a.id, (a.spec as { name: string }).name])).toEqual([['agent-server', 'Pulled']]);
        expect(store.draft(local, 'agent-local')).toBeNull();
        expect(store.versions(local, 'agent-local')).toEqual([]);
        expect(store.preference(local, 'agent', 'agent-local')).toBeNull();
        expect(store.conversation(local, conversation.id)!.agentId).toBe('agent-server');
      });

      it('rewrites nothing outside the partition, skips empty or identity mappings, and rolls back whole when a write fails', () => {
        for (const partition of [local, other]) {
          store.putPart(partition, { id: PART, snapshot: partSnapshot(PART, 'P', 't'), origin: 'local' });
          store.putInstruction(partition, { id: INS, snapshot: instructionSnapshot(INS, 'I', [partBlock(PART)]), origin: 'local' });
        }
        store.rewriteIds(local, 'part', { [PART]: 'PRT-server', '': 'x', [PART_2]: '' });
        store.rewriteIds(local, 'instruction', { [INS]: INS });
        expect(store.part(other, PART)).not.toBeNull();
        expect((store.instruction(other, INS)!.snapshot as { blocks: { partId: string }[] }).blocks[0].partId).toBe(PART);
        expect((store.instruction(local, INS)!.snapshot as { blocks: { partId: string }[] }).blocks[0].partId).toBe('PRT-server');

        store.addInstructionVersion(local, INS, { blocks: [partBlock('PRT-server')] });
        store.raw(`create trigger refuse_rename before update of id on build_instructions when new.id = 'INS-boom' begin select raise(abort, 'boom'); end`);
        expect(() => store.rewriteIds(local, 'instruction', { [INS]: 'INS-boom' })).toThrow(/boom/);
        expect(store.instruction(local, INS)).not.toBeNull();
        expect(store.instructionVersions(local, INS)).toHaveLength(1);
        expect(store.raw('select count(*) as n from build_guard_release')[0].n).toBe(0);
        expect(() => store.raw('delete from build_instruction_versions')).toThrow(/append-only/);
      });
    });
  });
  describe('instruction use (UA-547)', () => {
    const INS = '8b3e4d5c-6f7a-4b82-8c3d-4e5f6a7b8c9d';

    it('notes a conversation\'s use of an instruction once, forgets it with the conversation, locally or by a pulled tombstone, and moves it on attach', () => {
      const a = store.createConversation(local, { title: 'A' });
      const b = store.createConversation(local, { title: 'B' });
      expect(store.noteInstructionUse(local, INS, a.id)).toBe(true);
      expect(store.noteInstructionUse(local, INS, a.id)).toBe(false);
      store.noteInstructionUse(local, INS, b.id);
      store.noteInstructionUse(local, 'other', b.id);
      expect(store.instructionUses(local, INS).map((u) => [u.conversationId, u.title])).toEqual([[b.id, 'B'], [a.id, 'A']]);
      expect(store.instructionUses(other, INS)).toEqual([]);
      store.deleteConversation(local, a.id);
      expect(store.instructionUses(local, INS).map((u) => u.conversationId)).toEqual([b.id]);
      expect(PARTITIONED_TABLES).toContain('build_instruction_usage');

      store.attachPartition(local, 'cust_1');
      expect(store.instructionUses('cust_1', INS).map((u) => u.conversationId)).toEqual([b.id]);
      store.applyPull('cust_1', { tombstones: [{ table: 'conversations', id: b.id, deletedAt: '2027-01-01T00:00:00.000Z' }] });
      expect(store.raw('select count(*) as n from build_instruction_usage where conversation_id = ?', b.id)[0].n).toBe(0);
    });

    it('gives the usage rows the server\'s instruction id with the messages and jobs, and keeps one row when the server\'s copy was used here too', () => {
      store.putInstruction(local, { id: INS, snapshot: { id: INS, version: 1, name: 'I', instruction: 't', blocks: [] }, origin: 'local' });
      store.putInstruction(local, { id: 'INS-pulled', snapshot: { id: 'INS-pulled', version: 1, name: 'I', instruction: 't', blocks: [] }, origin: 'account', pendingSync: false });
      const a = store.createConversation(local, { title: 'A' });
      const b = store.createConversation(local, { title: 'B' });
      store.noteInstructionUse(local, INS, a.id);
      store.noteInstructionUse(local, INS, b.id);
      store.noteInstructionUse(local, 'INS-pulled', b.id);
      store.rewriteIds(local, 'instruction', { [INS]: 'INS-pulled' });
      expect(store.instructionUses(local, 'INS-pulled').map((u) => u.conversationId).sort()).toEqual([a.id, b.id].sort());
      expect(store.instructionUses(local, INS)).toEqual([]);
      expect(store.raw('select count(*) as n from build_instruction_usage')[0].n).toBe(2);
    });
  });

  describe('the server\'s table names', () => {
    it('resolves a server\'s table name by the map\'s own names only, never an object\'s built-in key', () => {
      expect(syncTableOf('instructions')).toBe('build_instructions');
      expect(syncTableOf('pins')).toBe('build_conversations');
      for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', '', 'build_jobs']) expect([name, syncTableOf(name)]).toEqual([name, null]);
      expect(syncTableOf(42)).toBeNull();
      expect(syncTableOf(null)).toBeNull();
      expect(Object.keys(SYNC_TABLE_NAMES)).not.toContain('constructor');

      const c = store.createConversation(local, { title: 't' });
      const before = store.conversation(local, c.id)!.updatedAt;
      expect(() => store.markPushed(local, [], { clamped: [
        { table: 'constructor', id: c.id, updatedAt: '2026-01-01T00:00:00.000Z' },
        { table: '__proto__', id: c.id, updatedAt: '2026-01-01T00:00:00.000Z' },
        { table: 'toString', id: c.id, updatedAt: '2026-01-01T00:00:00.000Z' },
      ] })).not.toThrow();
      expect(store.conversation(local, c.id)!.updatedAt).toBe(before);
      store.applyPull(local, { tombstones: [{ table: 'constructor' as 'conversations', id: c.id, deletedAt: '2027-01-01T00:00:00.000Z' }] });
      expect(store.conversation(local, c.id)).not.toBeNull();
    });
  });
});
