import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type { FakeHome } from './fakeHomes';

const at = (hour: number, minute: number, second = 0) => new Date(Date.UTC(2026, 11, 20, hour, minute, second));

/** The ids of the threads a laid Codex home holds. */
export const CODEX_THREADS = {
  /** Folder A: a command that ran and a patch that applied, recorded as items (codex-cli 0.177). */
  shipped: '01a29be1-9a78-7e33-881b-73d191b00a37',
  /** Folder A: a declined command and a declined patch, named by the person. */
  declined: '01a29be0-74f3-7f82-8b52-f1bd744f2b7f',
  /** Folder B: its row points at the home Codex had before it moved. */
  moved: '01a29be1-f650-7c80-9508-72e50301896b',
  /** Folder B: an older rollout (function calls, no items) that no thread row names. */
  legacy: '019b3c1e-5a2f-7a10-9d4e-2f6c8b1a0c77',
  /** A memory whose thread is gone from the table. */
  forgotten: '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000',
};

const line = (timestamp: Date, type: string, payload: unknown) => JSON.stringify({ timestamp: timestamp.toISOString(), type, payload });

function sessionMeta(cwd: string, id: string, when: Date): string {
  return line(when, 'session_meta', { account_scoped: true, session_id: id, id, timestamp: when.toISOString(), cwd, runtime_workspace_roots: [cwd], originator: 'codex_exec', cli_version: '0.177.4', source: 'exec', thread_source: 'user', model_provider: 'openai', base_instructions: { text: 'You are Codex.' }, history_mode: 'paginated', git: {} });
}

function userMessage(when: Date, text: string): string {
  return line(when, 'response_item', { type: 'message', id: `msg_${when.getTime()}`, role: 'user', content: [{ type: 'input_text', text }] });
}

function assistantMessage(when: Date, text: string, phase: 'commentary' | 'final_answer'): string {
  return line(when, 'response_item', { type: 'message', status: 'completed', id: `msg_${when.getTime()}`, role: 'assistant', content: [{ type: 'output_text', text, annotations: [], logprobs: [] }], phase });
}

/**
 * A rollout as codex-cli 0.177.4 writes one: the framing (developer messages, environment context,
 * turn context), the person's prompt, the agent's words, the JavaScript `exec` tool call that
 * wraps every command, and the items that say what actually ran.
 */
export function codexRollout(cwd: string, threadId: string, options: { hour?: number; prompt?: string; declined?: boolean } = {}): string {
  const hour = options.hour ?? 10;
  const T = (second: number) => at(hour, 0, second);
  const turnId = `${threadId.slice(0, 8)}-turn`;
  const prompt = options.prompt ?? 'Create a file hello.txt containing the word hi using apply_patch, then run ls and tell me what files you see.';
  const hello = path.join(cwd, 'hello.txt');
  const lines = [
    sessionMeta(cwd, threadId, T(0)),
    line(T(1), 'event_msg', { type: 'task_started', turn_id: turnId, model_context_window: 258400 }),
    line(T(2), 'response_item', { type: 'additional_tools', id: 'at_1', role: 'developer', tools: [] }),
    line(T(2), 'response_item', { type: 'message', id: 'msg_dev_1', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex. DEVELOPER-FRAMING-NOT-A-TURN' }] }),
    line(T(2), 'response_item', { type: 'message', id: 'msg_env', role: 'user', content: [{ type: 'input_text', text: `<environment_context>\n  <cwd>${cwd}</cwd>\n  <shell>zsh</shell>\n</environment_context>` }] }),
    line(T(3), 'world_state', { full: true, state: {} }),
    line(T(3), 'turn_context', { turn_id: turnId, cwd, approval_policy: 'on-request', model: 'gpt-6.3-astra', effort: 'low', sandbox_policy: { type: options.declined ? 'read-only' : 'workspace-write' } }),
    line(T(3), 'event_msg', { type: 'thread_settings_applied', thread_id: threadId, thread_settings: { model: 'gpt-6.3-astra', cwd } }),
    userMessage(T(4), prompt),
    line(T(4), 'event_msg', { type: 'item_completed', thread_id: threadId, turn_id: turnId, item: { type: 'UserMessage', id: 'um_1', content: [{ type: 'text', text: prompt, text_elements: [] }] } }),
    line(T(6), 'event_msg', { type: 'item_completed', thread_id: threadId, turn_id: turnId, item: { type: 'AgentMessage', id: 'msg_c', content: [{ type: 'Text', text: 'I’ll create `hello.txt` with `apply_patch`, then run `ls`.' }], phase: 'commentary' } }),
    assistantMessage(T(6), 'I’ll create `hello.txt` with `apply_patch`, then run `ls`.', 'commentary'),
    line(T(7), 'response_item', { type: 'custom_tool_call', id: 'ctc_1', status: 'completed', call_id: 'call_1', name: 'exec', input: 'text(await tools.apply_patch("*** Begin Patch\\n*** Add File: hello.txt\\n+hi\\n*** End Patch"));text((await tools.exec_command({cmd:"ls"})).output)\n' }),
    line(T(7), 'response_item', { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Thinking about files. REASONING-NOT-A-TURN' }], content: null, encrypted_content: 'gAAAA-ENCRYPTED' }),
    line(T(8), 'token_usage_record', { thread_id: threadId, turn_id: turnId, model: 'gpt-6.3-astra', usage: { input_tokens: 10840, output_tokens: 69 } }),
  ];
  if (options.declined) {
    lines.push(
      line(T(9), 'event_msg', { type: 'item_completed', thread_id: threadId, turn_id: turnId, item: { type: 'CommandExecution', id: 'exec-d1', command: ['/bin/zsh', '-lc', 'printf hi > hello.txt && cat hello.txt'], cwd: `file://${cwd}`, source: 'agent', status: 'declined', aggregated_output: '' } }),
      line(T(10), 'event_msg', { type: 'item_completed', thread_id: threadId, turn_id: turnId, item: { type: 'FileChange', id: 'exec-d2', changes: { [hello]: { type: 'add', content: 'hi\n' } }, status: 'declined', stdout: '', stderr: 'approval request failed' } }),
      line(T(11), 'response_item', { type: 'custom_tool_call_output', id: 'ctco_1', call_id: 'call_1', output: [{ type: 'input_text', text: 'Script failed\nWall time 1.3 seconds\nOutput:\n' }, { type: 'input_text', text: 'Script error:\napproval request failed' }] }),
      line(T(12), 'event_msg', { type: 'item_completed', thread_id: threadId, turn_id: turnId, item: { type: 'AgentMessage', id: 'msg_f', content: [{ type: 'Text', text: 'Couldn’t create `hello.txt` because write approval failed.' }], phase: 'final_answer' } }),
      assistantMessage(T(12), 'Couldn’t create `hello.txt` because write approval failed.', 'final_answer'),
      line(T(13), 'event_msg', { type: 'task_complete', turn_id: turnId, last_agent_message: 'Couldn’t create `hello.txt` because write approval failed.' }),
    );
  } else {
    lines.push(
      line(T(9), 'event_msg', { type: 'item_completed', thread_id: threadId, turn_id: turnId, item: { type: 'FileChange', id: 'exec-f1', changes: { [hello]: { type: 'add', content: 'hi\n' } }, status: 'completed', stdout: 'Success. Updated the following files:\nA hello.txt\n', stderr: '' } }),
      line(T(10), 'event_msg', { type: 'item_started', thread_id: threadId, turn_id: turnId, item: { type: 'CommandExecution', id: 'exec-c1', command: ['/bin/zsh', '-lc', 'ls'], cwd: `file://${cwd}`, source: 'unified_exec_startup', status: 'inProgress' } }),
      line(T(10), 'event_msg', { type: 'item_completed', thread_id: threadId, turn_id: turnId, item: { type: 'CommandExecution', id: 'exec-c1', process_id: '86083', command: ['/bin/zsh', '-lc', 'ls'], cwd: `file://${cwd}`, parsed_cmd: [{ type: 'list_files', cmd: 'ls', path: null }], source: 'unified_exec_startup', status: 'completed', aggregated_output: 'hello.txt\nnotes.txt\n', exit_code: 0, duration: { secs: 0, nanos: 147625 } } }),
      line(T(11), 'response_item', { type: 'custom_tool_call_output', id: 'ctco_1', call_id: 'call_1', output: [{ type: 'input_text', text: 'Script completed\nWall time 0.2 seconds\nOutput:\n' }, { type: 'input_text', text: '{}' }, { type: 'input_text', text: 'hello.txt\nnotes.txt\n' }] }),
      line(T(12), 'event_msg', { type: 'item_completed', thread_id: threadId, turn_id: turnId, item: { type: 'AgentMessage', id: 'msg_f', content: [{ type: 'Text', text: 'Created `hello.txt`. `ls` shows hello.txt and notes.txt.' }], phase: 'final_answer' } }),
      assistantMessage(T(12), 'Created `hello.txt`. `ls` shows hello.txt and notes.txt.', 'final_answer'),
      line(T(13), 'event_msg', { type: 'task_complete', turn_id: turnId, last_agent_message: 'Created `hello.txt`. `ls` shows hello.txt and notes.txt.' }),
    );
  }
  return lines.join('\n') + '\n';
}

/** A rollout from a Codex before items were recorded: the calls are function_call response items with their outputs. */
export function legacyCodexRollout(cwd: string, threadId: string, hour = 14): string {
  const T = (second: number) => at(hour, 0, second);
  const lines = [
    line(T(0), 'session_meta', { id: threadId, timestamp: T(0).toISOString(), cwd, originator: 'codex_cli_rs', cli_version: '0.98.0', instructions: null, git: { branch: 'main' } }),
    line(T(1), 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<user_instructions>\nAlways run the tests.\n</user_instructions>' }] }),
    line(T(1), 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run the tests and fix what fails.' }] }),
    line(T(1), 'event_msg', { type: 'user_message', message: 'Run the tests and fix what fails.' }),
    line(T(2), 'response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'REASONING-NOT-A-TURN' }] }),
    line(T(3), 'response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test'], timeout_ms: 120000 }), call_id: 'call_s1' }),
    line(T(4), 'response_item', { type: 'function_call_output', call_id: 'call_s1', output: JSON.stringify({ output: 'FAIL src/a.test.ts\n1 failed', metadata: { exit_code: 1, duration_seconds: 2.1 } }) }),
    line(T(5), 'response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_p1', input: `*** Begin Patch\n*** Update File: ${cwd}/src/a.ts\n@@\n-old\n+new\n*** End Patch` }),
    line(T(5), 'response_item', { type: 'custom_tool_call_output', call_id: 'call_p1', output: 'Success. Updated the following files:\nM src/a.ts\n' }),
    line(T(6), 'response_item', { type: 'function_call', name: 'mcp__grafana__query', arguments: '{"q":"up"}', call_id: 'call_m1' }),
    line(T(6), 'response_item', { type: 'function_call_output', call_id: 'call_m1', output: '{"content":[{"type":"text","text":"1"}]}' }),
    line(T(7), 'response_item', { type: 'local_shell_call', call_id: 'call_l1', status: 'completed', action: { type: 'exec', command: ['bash', '-lc', 'npm test'] } }),
    line(T(8), 'response_item', { type: 'function_call_output', call_id: 'call_l1', output: 'Exit code: 0\nWall time: 1.9 seconds\nOutput:\n1 passed' }),
    line(T(9), 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed: a.ts compared the wrong field.' }] }),
    line(T(9), 'event_msg', { type: 'agent_message', message: 'Fixed: a.ts compared the wrong field.' }),
    line(T(9), 'event_msg', { type: 'token_count', info: null }),
  ];
  return lines.join('\n') + '\n';
}

const THREADS_TABLE = `create table threads (
  id text primary key, rollout_path text not null, created_at integer not null, updated_at integer not null, source text not null,
  model_provider text not null, cwd text not null, title text not null, sandbox_policy text not null, approval_mode text not null,
  tokens_used integer not null default 0, archived integer not null default 0, git_sha text, git_branch text, git_origin_url text,
  cli_version text not null default '', first_user_message text not null default '', model text, reasoning_effort text,
  created_at_ms integer, updated_at_ms integer, preview text not null default '', name text, is_pinned integer not null default 0, project_id text
)`;

const STAGE1_TABLE = `create table stage1_outputs (
  thread_id text primary key, source_updated_at integer not null, raw_memory text not null, rollout_summary text not null, rollout_slug text,
  generated_at integer not null, usage_count integer, last_usage integer, selected_for_phase2 integer not null default 0, selected_for_phase2_source_updated_at integer
)`;

interface ThreadSeed {
  id: string;
  rolloutPath: string;
  cwd: string;
  title: string;
  name?: string;
  created: Date;
  updated: Date;
}

function writeStateDb(file: string, threads: ThreadSeed[]): void {
  const db = new DatabaseSync(file);
  try {
    db.exec(THREADS_TABLE);
    const insert = db.prepare(`insert into threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, tokens_used, cli_version, first_user_message, model, reasoning_effort, created_at_ms, updated_at_ms, preview, name)
      values (?, ?, ?, ?, 'exec', 'openai', ?, ?, '{"type":"read-only"}', 'on-request', 11000, '0.177.4', ?, 'gpt-6.3-astra', 'low', ?, ?, ?, ?)`);
    for (const t of threads) {
      const created = Math.floor(t.created.getTime() / 1000);
      const updated = Math.floor(t.updated.getTime() / 1000);
      insert.run(t.id, t.rolloutPath, created, updated, t.cwd, t.title, t.title, t.created.getTime(), t.updated.getTime(), t.title, t.name ?? null);
    }
  } finally {
    db.close();
  }
}

function writeMemoriesDb(file: string, rows: { threadId: string; memory: string; summary: string; updatedAt: number }[]): void {
  const db = new DatabaseSync(file);
  try {
    db.exec(STAGE1_TABLE);
    const insert = db.prepare('insert into stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) values (?, ?, ?, ?, ?, ?)');
    for (const row of rows) insert.run(row.threadId, row.updatedAt, row.memory, row.summary, 'slug', row.updatedAt + 60);
  } finally {
    db.close();
  }
}

export interface CodexHomeOptions {
  /** The number in state_<n>.sqlite; 5 is the one the importer knows. */
  stateVersion?: number;
  /** Add a thread whose rollout file is gone. */
  missingRollout?: boolean;
}

/**
 * Lays a Codex home in the fake home: three threads over two folders plus an older rollout no
 * thread names, the memories, AGENTS.md, a skill, config.toml, and the things never read.
 */
export function layCodexHome(home: FakeHome, options: CodexHomeOptions = {}): { folderA: string; folderB: string; codex: string } {
  const folderA = home.project('website');
  const folderB = home.project('api');
  const codex = path.join(home.root, '.codex');
  const day = 'sessions/2026/12/20';
  const rollout = (time: string, id: string) => `${day}/rollout-2026-12-20T${time}-${id}.jsonl`;

  const shipped = home.file(`.codex/${rollout('10-00-00', CODEX_THREADS.shipped)}`, codexRollout(folderA, CODEX_THREADS.shipped), 1_700_000_000_000);
  const declined = home.file(`.codex/${rollout('11-00-00', CODEX_THREADS.declined)}`, codexRollout(folderA, CODEX_THREADS.declined, { hour: 11, declined: true, prompt: 'Create a file hello.txt containing the word hi, then say done.' }), 1_700_000_100_000);
  home.file(`.codex/${rollout('12-00-00', CODEX_THREADS.moved)}`, codexRollout(folderB, CODEX_THREADS.moved, { hour: 12, prompt: 'Read notes.txt and tell me its second line.' }), 1_700_000_200_000);
  home.file(`.codex/${rollout('14-00-00', CODEX_THREADS.legacy)}`, legacyCodexRollout(folderB, CODEX_THREADS.legacy), 1_700_000_300_000);

  const threads: ThreadSeed[] = [
    { id: CODEX_THREADS.shipped, rolloutPath: shipped, cwd: folderA, title: 'Create a file hello.txt containing the word hi using apply_patch, then run ls and tell me what files you see.', created: at(10, 0), updated: at(10, 0, 13) },
    { id: CODEX_THREADS.declined, rolloutPath: declined, cwd: folderA, title: 'Create a file hello.txt containing the word hi, then say done.', name: 'Hello, declined', created: at(11, 0), updated: at(11, 0, 13) },
    { id: CODEX_THREADS.moved, rolloutPath: `/Users/old-mac/.codex/${rollout('12-00-00', CODEX_THREADS.moved)}`, cwd: folderB, title: 'Read notes.txt and tell me its second line.', created: at(12, 0), updated: at(12, 0, 13) },
    ...(options.missingRollout ? [{ id: '0000aaaa-0000-7000-8000-000000000000', rolloutPath: path.join(codex, 'sessions/2026/12/19/rollout-2026-12-19T09-00-00-0000aaaa-0000-7000-8000-000000000000.jsonl'), cwd: folderA, title: 'Gone', created: at(9, 0), updated: at(9, 0, 5) }] : []),
  ];
  home.dir('.codex');
  writeStateDb(path.join(codex, `state_${options.stateVersion ?? 5}.sqlite`), threads);
  writeMemoriesDb(path.join(codex, 'memories_1.sqlite'), [
    { threadId: CODEX_THREADS.shipped, memory: '# Memory\n\nThe website project keeps notes in notes.txt; hello.txt was added by Codex.\n', summary: 'Added hello.txt and listed the folder.\nSecond line of the summary.', updatedAt: 1_766_229_600_000 },
    { threadId: CODEX_THREADS.forgotten, memory: 'The person prefers short answers.\n', summary: 'A thread whose row is gone, with a summary long enough to be cut: ' + 'x'.repeat(220), updatedAt: 1_766_229_700_000 },
  ]);
  home.file('.codex/memories/MEMORY.md', '# Codex memory\n\n- Prefers zsh.\n');
  home.file('.codex/AGENTS.md', '# Global Codex rules\n\nAlways run the tests.\n');
  home.file('.codex/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: Ships the thing\n---\nRun the deploy script.\n');
  home.file('.codex/skills/deploy/scripts/deploy.sh', 'echo deploy');
  home.file('.codex/skills/.system/skill-creator/SKILL.md', '---\nname: skill-creator\n---\nCodex’s own.\n');
  home.file('.codex/config.toml', [
    'model = "gpt-5.6-sol"',
    'model_reasoning_effort = "low"',
    '',
    '[tui]',
    'screen_reader_detection_done = true',
    '',
    '# The servers',
    '[mcp_servers.grafana]',
    'command = "npx"',
    'args = [',
    '  "-y",',
    '  "grafana-mcp", # pinned later',
    ']',
    'env = { GRAFANA_TOKEN = "glsa_FAKE_TOKEN", GRAFANA_URL = "https://grafana.example.com" }',
    'startup_timeout_sec = 20',
    '',
    '[mcp_servers.docs]',
    'url = "https://mcp.example.com/docs"',
    'bearer_token_env_var = "DOCS_TOKEN"',
    '',
    '[mcp_servers.docs.http_headers]',
    '"X-Client" = \'unbiase\'',
    '',
    '[mcp_servers.broken]',
    'enabled = false',
    '',
  ].join('\n'));
  home.file('.codex/auth.json', '{"OPENAI_API_KEY":null,"tokens":{"access_token":"eyJ-SECRET-NEVER-READ","account_id":"acct_person"},"last_refresh":"2026-12-20T00:00:00Z"}');
  home.file('.codex/auth.json.lock', '');
  home.file('.codex/logs_2.sqlite', 'SQLite format 3\u0000 SECRET-NEVER-READ in a log line');
  home.file('.codex/models_cache.json', '{"models":[{"slug":"gpt-6.3-astra","SECRET-NEVER-READ":1}]}');
  home.file('.codex/.tmp/plugins.sync.lock', 'SECRET-NEVER-READ');
  home.file('.codex/shell_snapshots/snap.sh', 'export TOKEN=SECRET-NEVER-READ');
  home.file('.codex/slash_command_usage.json', '{"/review": 3}');
  home.file('.codex/version.json', '{"latest_version":"0.177.4"}');
  home.file('.codex/installation_id', 'SECRET-NEVER-READ');
  return { folderA, folderB, codex };
}
