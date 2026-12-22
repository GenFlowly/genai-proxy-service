import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type { FakeHome } from './fakeHomes';

/** The tables of opencode.db as OpenCode 2.5.1 makes them, the ones the importer reads and the ones it never may. */
const SCHEMA = `
CREATE TABLE \`project\` (
  \`id\` text PRIMARY KEY, \`worktree\` text NOT NULL, \`vcs\` text, \`name\` text, \`icon_url\` text, \`icon_url_override\` text, \`icon_color\` text,
  \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL, \`time_initialized\` integer, \`time_active\` integer DEFAULT 0 NOT NULL,
  \`time_archived\` integer, \`sandboxes\` text NOT NULL, \`commands\` text
);
CREATE TABLE \`worktree\` (
  \`project_id\` text NOT NULL, \`directory\` text NOT NULL, \`strategy\` text, \`time_created\` integer NOT NULL,
  CONSTRAINT \`worktree_pk\` PRIMARY KEY(\`project_id\`, \`directory\`),
  CONSTRAINT \`fk_worktree_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
);
CREATE TABLE \`session_v2\` (
  \`id\` text PRIMARY KEY, \`project_id\` text NOT NULL, \`workspace_id\` text, \`parent_id\` text, \`fork_session_id\` text, \`fork_boundary\` text,
  \`slug\` text NOT NULL, \`directory\` text NOT NULL, \`path\` text, \`title\` text, \`version\` text NOT NULL, \`share_url\` text,
  \`summary_additions\` integer, \`summary_deletions\` integer, \`summary_files\` integer, \`summary_diffs\` text, \`metadata\` text,
  \`cost\` real DEFAULT 0 NOT NULL, \`tokens_input\` integer DEFAULT 0 NOT NULL, \`tokens_output\` integer DEFAULT 0 NOT NULL,
  \`tokens_reasoning\` integer DEFAULT 0 NOT NULL, \`tokens_cache_read\` integer DEFAULT 0 NOT NULL, \`tokens_cache_write\` integer DEFAULT 0 NOT NULL,
  \`revert\` text, \`permission\` text, \`agent\` text, \`model\` text, \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL,
  \`time_busy\` integer, \`time_idle\` integer, \`time_viewed\` integer, \`idle_outcome\` text, \`time_compacting\` integer, \`time_archived\` integer,
  \`time_suspended\` integer, \`resume_attempts\` integer DEFAULT 0 NOT NULL,
  CONSTRAINT \`fk_session_v2_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
);
CREATE TABLE \`session_message\` (
  \`id\` text PRIMARY KEY, \`session_id\` text NOT NULL, \`type\` text NOT NULL, \`seq\` integer NOT NULL,
  \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL, \`data\` text NOT NULL,
  CONSTRAINT \`fk_session_message_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
);
CREATE TABLE \`session_part\` (
  \`message_id\` text NOT NULL, \`session_id\` text NOT NULL, \`ordinal\` integer NOT NULL, \`type\` text NOT NULL, \`call_id\` text,
  \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL, \`data\` text NOT NULL,
  CONSTRAINT \`session_part_pk\` PRIMARY KEY(\`message_id\`, \`ordinal\`),
  CONSTRAINT \`fk_session_part_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE,
  CONSTRAINT \`fk_session_part_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
);
CREATE TABLE \`instruction_entry\` (
  \`session_id\` text NOT NULL, \`key\` text NOT NULL, \`value\` text, \`removed\` integer DEFAULT false NOT NULL,
  \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL,
  CONSTRAINT \`instruction_entry_pk\` PRIMARY KEY(\`session_id\`, \`key\`)
);
CREATE TABLE \`credential\` (
  \`id\` text PRIMARY KEY, \`integration_id\` text, \`label\` text NOT NULL, \`value\` text NOT NULL, \`connector_id\` text, \`method_id\` text,
  \`active\` integer, \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL
);
CREATE TABLE \`env_secret\` (
  \`id\` text PRIMARY KEY, \`name\` text NOT NULL, \`scope\` text NOT NULL, \`scope_key\` text NOT NULL, \`project_id\` text, \`value\` text NOT NULL,
  \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL
);
CREATE TABLE \`account\` (
  \`id\` text PRIMARY KEY, \`email\` text NOT NULL, \`url\` text NOT NULL, \`access_token\` text NOT NULL, \`refresh_token\` text NOT NULL,
  \`token_expiry\` integer, \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL
);
CREATE TABLE \`account_state\` (\`id\` integer PRIMARY KEY, \`active_account_id\` text, \`active_org_id\` text);
CREATE TABLE \`control_account\` (
  \`email\` text NOT NULL, \`url\` text NOT NULL, \`access_token\` text NOT NULL, \`refresh_token\` text NOT NULL, \`token_expiry\` integer,
  \`active\` integer NOT NULL, \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL, CONSTRAINT \`control_account_pk\` PRIMARY KEY(\`email\`, \`url\`)
);
CREATE TABLE \`blob\` (\`hash\` text PRIMARY KEY, \`mime\` text NOT NULL, \`bytes\` integer NOT NULL, \`width\` integer, \`height\` integer, \`data\` blob NOT NULL, \`time_created\` integer NOT NULL);
CREATE TABLE \`kv\` (\`key\` text PRIMARY KEY, \`value\` text NOT NULL, \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL);
`;

/** The strings planted in the tables the importer never reads; a test asserts none reaches the store. */
export const PLANTED_SECRETS = ['SECRET-NEVER-READ-credential', 'SECRET-NEVER-READ-env', 'SECRET-NEVER-READ-token', 'person@example.com'];

const at = (hour: number, minute: number, second = 0) => Date.UTC(2026, 11, 20, hour, minute, second);
const MODEL = JSON.stringify({ id: 'big-pickle', providerID: 'opencode' });

export interface FakeSession {
  id: string;
  projectId: string;
  directory: string;
  title: string | null;
  parentId?: string | null;
  agent?: string;
  created: number;
  updated: number;
}

function insertSession(db: DatabaseSync, s: FakeSession): void {
  db.prepare(`insert into session_v2 (id, project_id, parent_id, slug, directory, path, title, version, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, agent, model, time_created, time_updated)
    values (?, ?, ?, ?, ?, '', ?, '2.5.1', 0, 100, 20, 5, 0, 0, ?, ?, ?, ?)`)
    .run(s.id, s.projectId, s.parentId ?? null, 'fake-slug', s.directory, s.title, s.agent ?? 'build', MODEL, s.created, s.updated);
}

let seq = 0;

function insertMessage(db: DatabaseSync, sessionId: string, id: string, type: string, time: number, data: Record<string, unknown>): void {
  db.prepare('insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?, ?)').run(id, sessionId, type, ++seq, time, time, JSON.stringify({ time: { created: time }, ...data }));
}

function insertPart(db: DatabaseSync, sessionId: string, messageId: string, ordinal: number, time: number, data: Record<string, unknown>): void {
  db.prepare('insert into session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(messageId, sessionId, ordinal, String(data.type), data.type === 'tool' ? String(data.id) : null, time, time, JSON.stringify(data));
}

const assistant = (time: number) => ({ agent: 'build', model: { id: 'big-pickle', providerID: 'opencode', variant: 'default' }, content: [], finish: 'stop', cost: 0, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 0, write: 0 } }, time: { created: time, completed: time + 2_000 } });

const tool = (id: string, name: string, time: number, input: Record<string, unknown>, state: Record<string, unknown>) => ({ type: 'tool', id, name, executed: true, state: { input, ...state }, time: { created: time, ran: time + 10, completed: time + 500 } });
const completed = (text: string, metadata: Record<string, unknown> = {}) => ({ status: 'completed', content: [{ type: 'text', text }], metadata });

/** The user's words as a message, and the agent's reply with its parts, into one session. */
export function addTurn(db: DatabaseSync, sessionId: string, prefix: string, time: number, prompt: string, answer: string, parts: Record<string, unknown>[] = []): void {
  insertMessage(db, sessionId, `${prefix}-user`, 'user', time, { text: prompt, files: [], agents: [] });
  insertMessage(db, sessionId, `${prefix}-assistant`, 'assistant', time + 1_000, assistant(time + 1_000));
  let ordinal = 0;
  insertPart(db, sessionId, `${prefix}-assistant`, ordinal++, time + 1_100, { type: 'reasoning', text: 'Thinking about it, privately.', time: { created: time + 1_100, completed: time + 1_200 } });
  for (const part of parts) insertPart(db, sessionId, `${prefix}-assistant`, ordinal++, time + 1_200 + ordinal * 100, part);
  insertPart(db, sessionId, `${prefix}-assistant`, ordinal, time + 2_000, { type: 'text', text: answer });
  insertMessage(db, sessionId, `${prefix}-idle`, 'idle', time + 2_100, { outcome: 'succeeded' });
  db.prepare('update session_v2 set time_updated = ? where id = ?').run(time + 2_100, sessionId);
}

export function addSession(db: DatabaseSync, session: FakeSession, prompt: string, answer: string): void {
  insertSession(db, session);
  addTurn(db, session.id, `${session.id}-m1`, session.created, prompt, answer);
}

/** The session ids the fake home holds: A and its sub-session C in folder A, B in folder B. */
export const FAKE_SESSIONS = { a: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa', b: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb', c: 'ses_cccccccccccccccccccccccccc' };

/**
 * Lays an OpenCode home in the fake home: opencode.db (in WAL mode, as OpenCode keeps it) with
 * two projects, three sessions and planted secrets in the tables never read; a config with
 * instructions, MCP servers and a skill; and the folders never opened.
 */
export function layOpenCodeHome(home: FakeHome): { folderA: string; folderB: string; dbPath: string; configPath: string } {
  const folderA = home.project('website');
  const folderB = home.project('api');
  const dbPath = path.join(home.dir('.local/share/opencode'), 'opencode.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('pragma journal_mode = wal');
    db.exec(SCHEMA);
    db.prepare("insert into project (id, worktree, vcs, time_created, time_updated, sandboxes) values (?, ?, 'git', ?, ?, '[]')").run('proj-a', folderA, at(9, 0), at(9, 0));
    db.prepare("insert into project (id, worktree, vcs, time_created, time_updated, sandboxes) values (?, ?, 'git', ?, ?, '[]')").run('proj-b', folderB, at(9, 0), at(9, 0));
    db.prepare('insert into worktree (project_id, directory, time_created) values (?, ?, ?)').run('proj-a', folderA, at(9, 0));

    insertSession(db, { id: FAKE_SESSIONS.a, projectId: 'proj-a', directory: folderA, title: 'Flaky retrieval test', created: at(10, 0), updated: at(10, 7) });
    addTurn(db, FAKE_SESSIONS.a, 'a1', at(10, 0), 'Fix the flaky test in retrieval', "I'll look at the test.", [
      tool('call-1', 'read', at(10, 1), { filePath: `${folderA}/tests/test_x.py` }, completed('def test_x(): ...')),
      tool('call-2', 'bash', at(10, 2), { command: 'pytest tests/test_x.py', description: 'Run the test' }, completed('1 passed', { exit: 0 })),
    ]);
    addTurn(db, FAKE_SESSIONS.a, 'a2', at(10, 4), 'Now fix it', 'Fixed: the test waited on the wrong port.', [
      tool('call-3', 'edit', at(10, 5), { filePath: `${folderA}/tests/test_x.py`, oldString: 'a', newString: 'b' }, completed('', { files: [{ file: `${folderA}/tests/test_x.py` }] })),
      tool('call-4', 'grafana_query', at(10, 5, 10), { q: 'up' }, completed('1')),
      tool('call-5', 'webfetch', at(10, 5, 20), { url: 'https://example.com' }, { status: 'error', error: { type: 'fetch', message: 'timed out' } }),
      tool('call-6', 'glob', at(10, 5, 30), { pattern: '**/*.py' }, { status: 'running', metadata: {} }),
    ]);
    insertMessage(db, FAKE_SESSIONS.a, 'a-shell', 'shell', at(10, 6), { shellID: 'sh-1', command: 'git status', status: 'completed', exit: 0, output: { output: 'clean', cursor: 5, size: 5, truncated: false }, time: { created: at(10, 6), completed: at(10, 6, 1) } });
    db.prepare('update session_v2 set time_updated = ? where id = ?').run(at(10, 7), FAKE_SESSIONS.a);

    insertSession(db, { id: FAKE_SESSIONS.c, projectId: 'proj-a', directory: folderA, title: 'Find the test', parentId: FAKE_SESSIONS.a, agent: 'explore', created: at(10, 0, 30), updated: at(10, 1) });
    addTurn(db, FAKE_SESSIONS.c, 'c1', at(10, 0, 30), 'Where is the retrieval test?', 'tests/test_x.py');

    insertSession(db, { id: FAKE_SESSIONS.b, projectId: 'proj-b', directory: folderB, title: null, created: at(11, 0), updated: at(11, 3) });
    addTurn(db, FAKE_SESSIONS.b, 'b1', at(11, 0), 'Why does the build fail?', 'The build fails on a missing module.', [
      tool('call-7', 'bash', at(11, 1), { command: 'npm run build' }, { status: 'error', error: { type: 'exit', message: 'FAILED' }, metadata: { exit: 1 } }),
    ]);

    db.prepare("insert into credential (id, label, value, time_created, time_updated) values ('cred-1', 'github', ?, 1, 1)").run(PLANTED_SECRETS[0]);
    db.prepare("insert into env_secret (id, name, scope, scope_key, value, time_created, time_updated) values ('env-1', 'API_KEY', 'global', 'global', ?, 1, 1)").run(PLANTED_SECRETS[1]);
    db.prepare("insert into account (id, email, url, access_token, refresh_token, time_created, time_updated) values ('acc-1', ?, 'https://opencode.ai', ?, 'refresh', 1, 1)").run(PLANTED_SECRETS[3], PLANTED_SECRETS[2]);
    db.prepare("insert into account_state (id, active_account_id) values (1, 'acc-1')").run();
    db.prepare("insert into control_account (email, url, access_token, refresh_token, active, time_created, time_updated) values (?, 'https://opencode.ai', ?, 'refresh', 1, 1, 1)").run(PLANTED_SECRETS[3], PLANTED_SECRETS[2]);
    db.prepare("insert into kv (key, value, time_created, time_updated) values ('models-dev:v7:catalog', '{}', 1, 1)").run();
  } finally {
    db.close();
  }

  home.file('.local/share/opencode/log/opencode.log', `INFO token=${PLANTED_SECRETS[2]}\n`);
  home.file('.local/share/opencode/shell/abc/snapshot.sh', 'export TOKEN=nope\n');
  home.file('.local/share/opencode/snapshot/.keep', '');
  home.file('.local/share/opencode/repos/.keep', '');

  home.file('notes/style.md', '# Style\n\nShort sentences.\n');
  home.file('code/website/AGENTS.local.md', '# Local\n');
  home.file('.config/opencode/AGENTS.md', '# Global rules\n\nAlways run the tests.\n');
  home.file('.config/opencode/service.json', '{"password":"SECRET-NEVER-READ-service"}\n');
  home.file('.config/opencode/skills/probe/SKILL.md', '---\nname: probe\ndescription: Says the token\n---\nSay PROBE-OK.\n');
  home.file('.config/opencode/skills/probe/extra.txt', 'x');
  const configPath = home.file('.config/opencode/opencode.json', `{
  // The schema line OpenCode writes.
  "$schema": "https://opencode.ai/config.json",
  "model": "opencode/big-pickle",
  "instructions": ["~/notes/style.md", "docs/guidelines/*.md", "${folderA}/AGENTS.local.md", "https://example.com/rules.md"],
  "mcp": {
    "servers": {
      "grafana": { "type": "local", "command": ["npx", "-y", "grafana-mcp"], "environment": { "GRAFANA_TOKEN": "glsa_FAKE_TOKEN" } },
      "docs": { "type": "remote", "url": "https://mcp.example.com/docs", "headers": { "Authorization": "Bearer fake" }, "oauth": false },
      "broken": { "type": "local" },
    },
  },
  "skills": ["https://example.com/.well-known/skills/"],
}
`);
  return { folderA, folderB, dbPath, configPath };
}
