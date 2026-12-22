import path from 'path';
import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';
import type { AgentEvent } from '../../adapters/types';
import type { ConversationRecord } from '../model';
import { mayQuery } from '../neverRead';
import { titleFrom } from './types';

/**
 * The only tables the OpenCode importer reads from opencode.db. Every statement below is checked
 * against this list before it is prepared, so a table with sign-ins or secrets (neverRead.ts) can't
 * be named by mistake.
 */
export const READ_TABLES: readonly string[] = ['project', 'session_v2', 'session_message', 'session_part'];

export const OPENCODE_SQL = {
  countSessions: 'select count(*) as n from session_v2',
  projects: 'select id, worktree, name from project',
  sessions: `select id, project_id, parent_id, directory, title, version, agent, model, cost, tokens_input, tokens_output, tokens_reasoning,
    tokens_cache_read, tokens_cache_write, time_created, time_updated from session_v2 order by time_created, id`,
  messages: 'select id, type, seq, time_created, time_updated, data from session_message where session_id = ? order by seq, id',
  parts: 'select message_id, ordinal, type, call_id, time_created, time_updated, data from session_part where session_id = ? order by message_id, ordinal',
} as const;

export class ForbiddenTable extends Error {
  constructor(readonly table: string) {
    super(`Refused: the ${table} table is never read.`);
  }
}

/** The tables a statement names, after from, join, into or update. */
export function tablesNamed(sql: string): string[] {
  const found: string[] = [];
  for (const match of sql.matchAll(/\b(?:from|join|into|update)\s+`?(\w+)`?/gi)) found.push(match[1].toLowerCase());
  return found;
}

function prepare(db: DatabaseSync, sql: string): StatementSync {
  for (const table of tablesNamed(sql)) {
    if (!READ_TABLES.includes(table) || !mayQuery('opencode', table)) throw new ForbiddenTable(table);
  }
  return db.prepare(sql);
}

export interface ProjectRow {
  id: string;
  worktree: string;
  name: string | null;
}

export interface SessionRow {
  id: string;
  project_id: string;
  parent_id: string | null;
  directory: string;
  title: string | null;
  version: string;
  agent: string | null;
  model: string | null;
  cost: number;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  time_created: number;
  time_updated: number;
}

export interface MessageRow {
  id: string;
  type: string;
  seq: number;
  time_created: number;
  time_updated: number;
  data: string;
}

export interface PartRow {
  message_id: string;
  ordinal: number;
  type: string;
  call_id: string | null;
  time_created: number;
  time_updated: number;
  data: string;
}

/** One session as the database holds it: its row, then its messages in order with their parts. */
export interface SessionRows {
  session: SessionRow;
  messages: { message: MessageRow; parts: PartRow[] }[];
}

type Row = Record<string, SQLOutputValue>;

const text = (row: Row, key: string): string => (row[key] === null || row[key] === undefined ? '' : String(row[key]));
const textOrNull = (row: Row, key: string): string | null => (row[key] === null || row[key] === undefined ? null : String(row[key]));
const num = (row: Row, key: string): number => (typeof row[key] === 'number' ? (row[key] as number) : typeof row[key] === 'bigint' ? Number(row[key]) : Number(row[key] ?? 0) || 0);

export function countSessions(db: DatabaseSync): number {
  const row = prepare(db, OPENCODE_SQL.countSessions).get() as Row | undefined;
  return row ? num(row, 'n') : 0;
}

export function readProjects(db: DatabaseSync): ProjectRow[] {
  return (prepare(db, OPENCODE_SQL.projects).all() as Row[]).map((row) => ({ id: text(row, 'id'), worktree: text(row, 'worktree'), name: textOrNull(row, 'name') }));
}

export function readSessions(db: DatabaseSync): SessionRow[] {
  return (prepare(db, OPENCODE_SQL.sessions).all() as Row[]).map((row) => ({
    id: text(row, 'id'),
    project_id: text(row, 'project_id'),
    parent_id: textOrNull(row, 'parent_id'),
    directory: text(row, 'directory'),
    title: textOrNull(row, 'title'),
    version: text(row, 'version'),
    agent: textOrNull(row, 'agent'),
    model: textOrNull(row, 'model'),
    cost: num(row, 'cost'),
    tokens_input: num(row, 'tokens_input'),
    tokens_output: num(row, 'tokens_output'),
    tokens_reasoning: num(row, 'tokens_reasoning'),
    tokens_cache_read: num(row, 'tokens_cache_read'),
    tokens_cache_write: num(row, 'tokens_cache_write'),
    time_created: num(row, 'time_created'),
    time_updated: num(row, 'time_updated'),
  }));
}

export function readSessionRows(db: DatabaseSync, session: SessionRow): SessionRows {
  const messages = (prepare(db, OPENCODE_SQL.messages).all(session.id) as Row[]).map((row): MessageRow => ({
    id: text(row, 'id'),
    type: text(row, 'type'),
    seq: num(row, 'seq'),
    time_created: num(row, 'time_created'),
    time_updated: num(row, 'time_updated'),
    data: text(row, 'data'),
  }));
  const parts = new Map<string, PartRow[]>();
  for (const row of prepare(db, OPENCODE_SQL.parts).all(session.id) as Row[]) {
    const part: PartRow = {
      message_id: text(row, 'message_id'),
      ordinal: num(row, 'ordinal'),
      type: text(row, 'type'),
      call_id: textOrNull(row, 'call_id'),
      time_created: num(row, 'time_created'),
      time_updated: num(row, 'time_updated'),
      data: text(row, 'data'),
    };
    const list = parts.get(part.message_id) ?? [];
    list.push(part);
    parts.set(part.message_id, list);
  }
  return { session, messages: messages.map((message) => ({ message, parts: (parts.get(message.id) ?? []).sort((a, b) => a.ordinal - b.ordinal) })) };
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');

function parseJson(data: string): Json {
  try {
    const value: unknown = JSON.parse(data);
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * The session's rows as JSON Lines, the raw copy the store keeps since OpenCode has no file per
 * session: the session row first, then each message with its parts, the JSON columns parsed.
 */
export function exportSession(rows: SessionRows): string {
  const lines = [JSON.stringify({ type: 'session', ...rows.session })];
  for (const { message, parts } of rows.messages) {
    lines.push(JSON.stringify({
      type: 'message',
      message: { ...message, data: parseJson(message.data) },
      parts: parts.map((part) => ({ ...part, data: parseJson(part.data) })),
    }));
  }
  return `${lines.join('\n')}\n`;
}

const EXCERPT = 2_000;
const SHELL_TOOLS = new Set(['shell', 'bash']);
const EDIT_TOOLS = new Set(['edit', 'write', 'patch', 'apply_patch', 'multiedit']);
/** How OpenCode words a tool its permissions refused. */
const REFUSAL = /blocked by .*policy|permission .*(denied|needs approval)|not allowed|user declined|rejected/i;

function excerpt(value: string): string {
  return value.length > EXCERPT ? `${value.slice(0, EXCERPT)}…` : value;
}

function iso(ms: unknown): string | null {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

/** A tool's result as text: the content blocks of OpenCode 2 or the output string of OpenCode 1. */
function resultText(state: Json): string {
  if (Array.isArray(state.content)) return state.content.filter(isObject).map((block) => (block.type === 'text' ? str(block.text) : block.type === 'file' ? str(block.name) || str(block.uri) : '')).filter(Boolean).join('\n');
  return str(state.output);
}

/** The model as "provider/id" from the session's JSON, or the string as it is. */
export function modelName(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (isObject(parsed)) {
      const id = str(parsed.id) || str(parsed.modelID);
      const provider = str(parsed.providerID);
      return id ? (provider ? `${provider}/${id}` : id) : null;
    }
  } catch {
    // A plain model name, not JSON.
  }
  return value;
}

export interface ConvertOptions {
  /** `opencode:<session id>` */
  id: string;
  folderId: string;
  rawPath: string | null;
  /** The parent session's title, for a sub-session (an agent's task). */
  parentTitle?: string | null;
  /** The MCP servers' names from the config, to split `<server>_<tool>` tool names. */
  servers?: string[];
}

/**
 * Turns one session's rows into a conversation: the person's and the agent's words as turns, the
 * tools as events, in message order. Reasoning, steps and OpenCode's own messages (idle,
 * compaction, agent and model switches) carry nothing for the record and are dropped.
 */
export function convertSession(rows: SessionRows, options: ConvertOptions): ConversationRecord {
  const { session } = rows;
  const folder = session.directory;
  const servers = [...(options.servers ?? [])].sort((a, b) => b.length - a.length);
  const turns: ConversationRecord['turns'] = [];
  const events: ConversationRecord['events'] = [];
  let model = modelName(session.model);

  for (const { message, parts } of rows.messages) {
    const data = parseJson(message.data);
    const at = iso(message.time_created);
    if (message.type === 'user') {
      const spoken = parts.filter((part) => part.type === 'text').map((part) => str(parseJson(part.data).text)).filter((t) => t.trim());
      const text = spoken.length ? spoken.join('\n\n') : str(data.text);
      if (text.trim()) turns.push({ role: 'user', text, at });
    } else if (message.type === 'assistant') {
      if (!model && isObject(data.model)) model = modelName(JSON.stringify(data.model));
      const said: string[] = [];
      for (const part of parts) {
        const value = parseJson(part.data);
        if (part.type === 'text') {
          const text = str(value.text);
          if (text.trim() && value.synthetic !== true) said.push(text);
        } else if (part.type === 'tool') {
          const partAt = iso(part.time_created) ?? at;
          for (const event of toolEvents(value, part.call_id, folder, servers)) events.push({ at: partAt, event });
        } else if (part.type === 'subtask') {
          const about = str(value.description) || str(value.prompt);
          events.push({ at: iso(part.time_created) ?? at, event: { type: 'tool', status: 'used', tool: str(value.agent) ? `subtask:${str(value.agent)}` : 'subtask', ...(about && { text: excerpt(about) }) } });
        }
      }
      if (said.length) turns.push({ role: 'assistant', text: said.join('\n\n'), at });
    } else if (message.type === 'shell') {
      const command = str(data.command);
      if (!command) continue;
      const id = str(data.shellID) || message.id;
      const output = isObject(data.output) ? str(data.output.output) : str(data.output);
      events.push({ at, event: { type: 'command', status: 'started', id, command } });
      if (data.status !== 'running') events.push({ at: iso(isObject(data.time) ? data.time.completed : undefined) ?? at, event: { type: 'command', status: 'finished', id, command, exitCode: typeof data.exit === 'number' ? data.exit : 0, output: excerpt(output) } });
    }
  }

  const firstPrompt = turns.find((t) => t.role === 'user')?.text ?? '';
  const own = session.title?.trim() || titleFrom(firstPrompt, 'Untitled conversation');
  return {
    conversation: {
      id: options.id,
      vendor: 'opencode',
      vendorId: session.id,
      folderId: options.folderId,
      title: options.parentTitle ? `${options.parentTitle} › ${own}` : own,
      startedAt: iso(session.time_created),
      endedAt: iso(session.time_updated),
      model,
      rawPath: options.rawPath,
    },
    turns,
    events,
  };
}

/**
 * A tool part's events. OpenCode 2 keeps `name`, `id` and a state with `content`; OpenCode 1 kept
 * `tool`, `callID` and a state with `output`. A tool still running when the session ended has no
 * result, and is left out.
 */
function toolEvents(part: Json, callId: string | null, folder: string, servers: string[]): AgentEvent[] {
  const name = str(part.name) || str(part.tool) || 'tool';
  const id = str(part.id) || str(part.callID) || callId || '';
  const state = isObject(part.state) ? part.state : {};
  const status = str(state.status);
  if (status !== 'completed' && status !== 'error') return [];
  const input = isObject(state.input) ? state.input : {};
  const failed = status === 'error';
  const reason = isObject(state.error) ? str(state.error.message) || str(state.error.type) : str(state.error);
  const refused = failed && REFUSAL.test(reason);
  const output = resultText(state);
  const metadata = isObject(state.metadata) ? state.metadata : {};
  const details = isObject(metadata.metadata) ? metadata.metadata : metadata;
  const time = isObject(part.time) ? part.time : isObject(state.time) ? state.time : {};
  const started = typeof time.created === 'number' ? time.created : typeof time.start === 'number' ? time.start : 0;
  const ended = typeof time.completed === 'number' ? time.completed : typeof time.end === 'number' ? time.end : 0;
  const filePath = (value: unknown): string => {
    const file = str(value);
    return file && !path.isAbsolute(file) && folder ? path.join(folder, file) : file;
  };

  const server = servers.find((s) => name.startsWith(`${s}_`));
  if (server) {
    const text = failed ? reason : output;
    return [{
      type: 'mcp_call', status: refused ? 'refused' : failed ? 'failed' : 'used', server, tool: `mcp__${server}__${name.slice(server.length + 1)}`,
      arguments: excerpt(JSON.stringify(input)), ...(text && { text: excerpt(text) }), ...(started && ended && { durationMs: Math.max(0, ended - started) }),
    }];
  }
  if (SHELL_TOOLS.has(name)) {
    const command = str(input.command);
    if (refused) return [{ type: 'command', status: 'refused', id, command, text: excerpt(reason) }];
    const exitCode = typeof details.exit === 'number' ? details.exit : failed ? 1 : 0;
    return [
      { type: 'command', status: 'started', id, command },
      { type: 'command', status: 'finished', id, command, exitCode, output: excerpt(failed ? reason || output : output) },
    ];
  }
  if (failed) return [{ type: 'tool', status: refused ? 'refused' : 'failed', tool: name, ...(reason && { text: excerpt(reason) }) }];
  if (name === 'read') return [{ type: 'file_read', path: filePath(input.path ?? input.filePath ?? input.file_path) }];
  if (EDIT_TOOLS.has(name)) {
    const own = str(input.path ?? input.filePath ?? input.file_path);
    const files = Array.isArray(details.files) ? details.files.filter(isObject).map((f) => str(f.file)).filter(Boolean) : [];
    return (own ? [own] : files).map((file) => ({ type: 'file_edit' as const, path: filePath(file) }));
  }
  const about = str(input.pattern) || str(input.url) || str(input.query) || str(input.description) || str(input.prompt) || str(input.path);
  return [{ type: 'tool', status: 'used', tool: name, ...(about && { text: excerpt(about) }) }];
}
