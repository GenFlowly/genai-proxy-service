import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { restrictSqliteFileModes } from './sqliteFileModes';
import { migrateBuildStore } from './migrations';
import { PARTITIONED_TABLES, SYNCED_TABLES, SyncedTable } from './schema';
import type { ConnectionChange, ToolPermission } from '../agentConnections/types';

/** The Build store's partition: `local` before any sign-in, else the customer id. */
export type Partition = string;

export const LOCAL_PARTITION: Partition = 'local';

export interface Account {
  id: Partition;
  kind: 'local' | 'customer';
  displayName: string | null;
  attachedAt: string | null;
  detachedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Conversation {
  id: string;
  accountId: Partition;
  title: string | null;
  projectId: string | null;
  pinnedAt: string | null;
  lastReadAt: string | null;
  lastReplyAt: string | null;
  agentId: string | null;
  space: 'build';
  origin: 'mac' | 'server';
  parentConversationId: string | null;
  vendors: string[] | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface NewConversation {
  id?: string;
  title?: string | null;
  projectId?: string | null;
  agentId?: string | null;
  origin?: 'mac' | 'server';
  parentConversationId?: string | null;
  pinnedAt?: string | null;
  createdAt?: string;
}

export type ConversationPatch = Partial<Pick<Conversation, 'title' | 'projectId' | 'pinnedAt' | 'lastReadAt' | 'lastReplyAt' | 'agentId' | 'vendors'>>;

export interface Message {
  id: string;
  accountId: Partition;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  previousMessageId: string | null;
  sequence: number;
  activityJson: string | null;
  aiVendor: string | null;
  model: string | null;
  forkedFromMessageId: string | null;
  /** How the turn failed, when it did: the proxy's `error` on a message ({error, code, params}), as JSON. */
  errorJson: string | null;
  /** The instruction the turn ran with and its version (the proxy's Message.instructionId and instructionVersion). */
  instructionId: string | null;
  instructionVersion: string | null;
  createdAt: string;
}

export interface NewMessage {
  id?: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  previousMessageId?: string | null;
  activityJson?: string | null;
  errorJson?: string | null;
  aiVendor?: string | null;
  model?: string | null;
  forkedFromMessageId?: string | null;
  instructionId?: string | null;
  instructionVersion?: string | null;
  createdAt?: string;
}

export interface Project {
  id: string;
  accountId: Partition;
  name: string;
  space: 'build';
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/** The coding audit record's fields (CodingAuditRepository.kt), as the Mac keeps them. */
export interface Job {
  id: string;
  accountId: Partition;
  runnerId: string | null;
  agent: string | null;
  agentId: string | null;
  agentName: string | null;
  agentVersion: string | null;
  model: string | null;
  workspace: string | null;
  folder: string | null;
  level: string | null;
  maxLevel: string | null;
  resolvedLevel: string | null;
  resolvedFrom: string | null;
  approval: unknown | null;
  preferences: unknown | null;
  settings: unknown | null;
  prompt: string | null;
  conversationId: string | null;
  projectId: string | null;
  runId: string | null;
  nodeId: string | null;
  stepName: string | null;
  timeLimitMinutes: number | null;
  status: string;
  exitStatus: number | null;
  finalAnswer: string | null;
  filesChanged: unknown | null;
  diffBytes: number | null;
  diffTruncated: boolean | null;
  usage: unknown | null;
  git: unknown | null;
  errorCode: string | null;
  errorParams: unknown | null;
  testRun: boolean;
  /** The instruction the run was handed and its version (design rule 30). */
  instructionId: string | null;
  instructionVersion: string | null;
  claimedAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type NewJob = Partial<Omit<Job, 'id' | 'accountId' | 'createdAt' | 'updatedAt' | 'status'>> & { id?: string; status: string };
export type JobPatch = Partial<Omit<Job, 'id' | 'accountId' | 'createdAt' | 'updatedAt'>>;

export interface JobEvent {
  jobId: string;
  seq: number;
  event: unknown;
  createdAt: string;
}

export interface JobQuestion {
  questionId: string;
  accountId: Partition;
  jobId: string;
  requestId: string;
  request: unknown;
  status: 'open' | 'answered' | 'withdrawn';
  reply: string | null;
  selections: unknown | null;
  askedAt: string;
  answeredAt: string | null;
  updatedAt: string;
}

export type CodingScope = 'chat' | 'project' | 'agent';

export interface McpServerRef {
  kind: 'connector' | 'local';
  id: string;
}

export interface CodingPreference {
  accountId: Partition;
  scope: CodingScope;
  id: string;
  level: string;
  mcpServers: McpServerRef[];
  setBy: string;
  setAt: string;
  updatedAt: string;
}

export interface LocalMcpTool {
  name: string;
  description?: string | null;
}

/** A Mac, as the account names the ones that hold a Mac-run server's secrets. */
export interface MacRef {
  id: string;
  name: string;
}

/** A local MCP server: how to start it and the names of its secrets. Never a value (design rule 33). */
export interface LocalMcpServer {
  id: string;
  accountId: Partition;
  name: string;
  command: string;
  args: string[];
  secretNames: string[];
  tools: LocalMcpTool[];
  toolsReportedAt: string | null;
  /** The Macs the account says hold all its secrets, as the last pull had them. */
  macs: MacRef[];
  /** An agent asks before it uses this server's tools; unless the person chose, on when it holds secrets. */
  askBeforeAgentUse: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface NewLocalMcpServer {
  id?: string;
  name: string;
  command: string;
  args: string[];
  secretNames: string[];
  /** Left out: the person hasn't chosen, so the default applies; on a change, what was chosen stays. */
  askBeforeAgentUse?: boolean;
}

/** A tool an MCP connector offers, as the person approved it: what a run is told, whatever the server says later. */
export interface ConnectorTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export type ConnectorKind = 'mcp' | 'openapi';

/**
 * A remote connector this Mac keeps (P-UA-41): an MCP server by its address, or the operations of an
 * OpenAPI spec. Never a key: that is the vault's, under `credentialRef`.
 */
export interface StoredConnector {
  id: string;
  accountId: Partition;
  kind: ConnectorKind;
  label: string;
  /** The MCP server's address, or the spec's. */
  ref: string;
  /** The name the vault keeps its key under; empty when it needs none. */
  credentialRef: string;
  /** The MCP server's request headers: each a literal, or a `{{credential.x}}` filled in at call time. */
  headers: Record<string, string>;
  tools: ConnectorTool[];
  /** The OpenAPI operations, each a tool record as the cloud's import keeps it. */
  operations: unknown[];
  /** Whether the cloud has it. */
  inCloud: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface NewConnector {
  id: string;
  kind: ConnectorKind;
  label: string;
  ref: string;
  credentialRef: string;
  headers?: Record<string, string>;
  tools?: ConnectorTool[];
  operations?: unknown[];
}

export interface StoredAgent {
  id: string;
  accountId: Partition;
  /** The agent as the proxy serves it (AgentResponse). */
  spec: unknown;
  origin: 'local' | 'account';
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface AgentVersion {
  agentId: string;
  version: number;
  spec: unknown;
  createdAt: string;
}

/** An instruction or a part (design rule 27). */
export interface StoredItem {
  id: string;
  accountId: Partition;
  name: string;
  /** The item as the proxy serves it: InstructionResponse with `blocks` and `parts`, or PartResponse. */
  snapshot: unknown;
  origin: 'local' | 'account';
  /** The caller's share role on it: OWNER, EDIT or VIEW. */
  role: string;
  /** The published version; 0 while only a draft exists, and such an item is never pushed (rule 37). */
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export type StoredInstruction = StoredItem;
export type StoredPart = StoredItem;

export interface NewItem {
  id?: string;
  /** The snapshot's `name` when not given. */
  name?: string;
  snapshot: unknown;
  origin: StoredItem['origin'];
  /** The snapshot's `role` when not given, else OWNER. */
  role?: string;
  /** The snapshot's `version` when not given, else 0. */
  version?: number;
  updatedAt?: string;
  /** Pending when not given and the item is local; never while its version is 0. */
  pendingSync?: boolean;
}

/** A version of an instruction or a part: what the facade records for it, whole. */
export interface ItemVersion {
  itemId: string;
  version: number;
  record: unknown;
  createdAt: string;
}

/** A conversation an instruction was used in, and when first (InstructionUsageSeen). */
export interface InstructionUse {
  conversationId: string;
  title: string | null;
  firstUsedAt: string;
}

/** An instruction holding a part (the followers index, kept on every instruction put). */
export interface PartFollower {
  instructionId: string;
  name: string;
  mode: 'latest' | 'pinned';
  pinnedVersion: number | null;
}

export interface SyncState {
  accountId: Partition;
  cursor: string | null;
  lastPushAt: string | null;
  lastPullAt: string | null;
  lastError: string | null;
  /** The hash of the settings snapshot the last pull applied, sent with every pull. */
  settingsHash: string | null;
  updatedAt: string;
}

/** How much of a partition there is, for the attach offer and the Account page. */
export interface PartitionCounts {
  conversations: number;
  projects: number;
  messages: number;
  agents: number;
  localAgents: number;
  jobs: number;
  instructions: number;
  parts: number;
  /** Remote connectors and Mac-run servers. */
  connectors: number;
}

/** The tables the server's sync routes take, in push order: the settings (connectors, Mac-run servers, coding preferences) after the rest. */
export const PUSHED_TABLES: readonly SyncedTable[] = [
  'build_parts', 'build_instructions', 'build_agents', 'build_projects', 'build_conversations', 'build_messages', 'build_jobs', 'build_job_events', 'build_job_diffs',
  'build_connectors', 'build_local_mcp_servers', 'build_coding_preferences',
];

/** The tables a pull answers as one snapshot; a row the server refused stays on this Mac, kept apart by `sync_refused`. */
export const SETTINGS_TABLES = ['build_connectors', 'build_local_mcp_servers', 'build_coding_preferences'] as const satisfies readonly SyncedTable[];

/** The server's table names in a push reply, mapped to the store's. Read it through `syncTableOf`: the names come from the server. */
export const SYNC_TABLE_NAMES: Readonly<Record<string, SyncedTable>> = {
  parts: 'build_parts',
  instructions: 'build_instructions',
  agents: 'build_agents',
  projects: 'build_projects',
  conversations: 'build_conversations',
  pins: 'build_conversations',
  messages: 'build_messages',
  jobs: 'build_jobs',
  connectors: 'build_connectors',
  localMcpServers: 'build_local_mcp_servers',
  codingPreferences: 'build_coding_preferences',
};

/** The store's table for a table name the server sent, or null: only the map's own names count, never one of an object's built-in keys. */
export function syncTableOf(name: unknown): SyncedTable | null {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(SYNC_TABLE_NAMES, name) ? SYNC_TABLE_NAMES[name] : null;
}

/** A coding preference's id in a push, its tombstones and the server's refusals: `{scope}#{id}`. */
export const preferenceKey = (preference: { scope: string; id: string }): string => `${preference.scope}#${preference.id}`;

/** The row key of a row the server named by its sync id: a coding preference's `{scope}#{id}` split, else the id. Null when it can't be one. */
export function syncKeyOf(table: SyncedTable, id: unknown): Record<string, string> | null {
  if (typeof id !== 'string' || !id) return null;
  if (table !== 'build_coding_preferences') return { id };
  const at = id.indexOf('#');
  return at > 0 && at < id.length - 1 ? { scope: id.slice(0, at), id: id.slice(at + 1) } : null;
}

/** The conversation `client` this Mac writes; a pulled conversation from any other client was run on the server. */
export const MAC_CLIENT = 'MAC_APP';

/** What one page of the server's pull carries, as the engine hands it to the store. */
export interface PullBatch {
  conversations?: PulledConversation[];
  messages?: PulledMessage[];
  projects?: PulledProject[];
  pins?: { id: string; pinnedAt: string | null; updatedAt: string }[];
  tombstones?: { table: 'conversations' | 'projects' | 'agents' | 'instructions' | 'parts'; id: string; deletedAt: string }[];
  agents?: { id: string; updatedAt: string; spec: unknown }[];
  parts?: PulledItem[];
  instructions?: PulledItem[];
}

/**
 * The pull's settings snapshot (BuildSyncService.settings): every connector, Mac-run server and
 * coding preference of the account. A row missing from it was removed.
 */
export interface PulledSettings {
  hash: string;
  connectors?: PulledConnector[];
  localMcpServers?: PulledLocalServer[];
  codingPreferences?: PulledPreference[];
}

/** A connector as the snapshot carries it: an mcp one's headers and tools, or an openapi one's operations; `cloud` when the cloud holds its key or it needs none. */
export interface PulledConnector {
  id: string;
  kind: ConnectorKind;
  label?: string;
  ref: string;
  credentialRef?: string;
  headers?: Record<string, unknown>;
  tools?: unknown[];
  operations?: { name?: unknown; description?: unknown; parameters?: unknown; request?: unknown; responseTransform?: unknown }[];
  updatedAt: string;
  cloud?: boolean;
}

export interface PulledLocalServer {
  id: string;
  name: string;
  command: string;
  args?: unknown[];
  secretNames?: unknown[];
  tools?: { name?: unknown; description?: unknown }[];
  toolsReportedAt?: string | null;
  updatedAt: string;
  macs?: { id?: unknown; name?: unknown }[];
}

export interface PulledPreference {
  scope: string;
  id: string;
  level: string;
  mcpServers?: { kind?: unknown; id?: unknown }[];
  updatedAt: string;
}

/** What a settings snapshot changed, and the keys its removals leave no connector for. */
export interface SettingsApplied {
  written: number;
  removed: number;
  /** The credentialRefs of the connectors it removed. */
  removedRefs: string[];
  /** The Mac-run servers it removed, with the names of their secrets. */
  removedServers: { id: string; secretNames: string[] }[];
}

/** An account's instruction or part, latest version (design rule 34). Name, role and version default to the snapshot's. */
export interface PulledItem {
  id: string;
  updatedAt: string;
  snapshot: unknown;
  name?: string;
  role?: string;
  version?: number;
  /** The Mac id the server made it from: that local row is this item under its server id (rewritten before the write). */
  clientId?: string | null;
  /** A part's creator and who else can see it (PartResponse's), kept on the row for the part boxes. */
  creatorId?: string;
  creatorName?: string | null;
  visibility?: string;
}

/** The fields of a pulled row kept on the stored snapshot, beside what the snapshot itself carries. */
const PULLED_META = ['version', 'role', 'creatorId', 'creatorName', 'visibility'] as const;

export interface PulledConversation {
  id: string;
  title?: string | null;
  projectId?: string | null;
  pinnedAt?: string | null;
  lastReadAt?: string | null;
  lastReplyAt?: string | null;
  agentId?: string | null;
  parentConversationId?: string | null;
  client?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PulledMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  text: string;
  previousMessageId?: string | null;
  sequence?: number | null;
  createdAt: string;
  aiConfig?: { aiVendor?: string | null; model?: string | null }[] | null;
  activityJson?: string | null;
  instructionId?: string | null;
  instructionVersion?: string | number | null;
}

export interface PulledProject {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface PullApplied {
  conversations: number;
  messages: number;
  projects: number;
  pins: number;
  tombstones: number;
  agents: number;
  parts: number;
  instructions: number;
}

/** The kinds whose ids the server maps on their first push (design rule 33), in the order they are pushed and their maps applied. */
export const ID_MAPPED_KINDS = ['part', 'instruction', 'agent'] as const;

export type IdKind = typeof ID_MAPPED_KINDS[number];

/** Where a push reply carries each kind's id map. */
export const ID_MAP_REPLY_KEYS = { part: 'partIds', instruction: 'instructionIds', agent: 'agentIds' } as const satisfies Record<IdKind, string>;

export type IdMaps = Partial<Record<typeof ID_MAP_REPLY_KEYS[IdKind], Record<string, string>>>;

/** A pushed row's key, for clearing its mark once the server took it. */
export interface PushedKey {
  table: SyncedTable;
  key: Record<string, string | number>;
}

export interface Page<T> {
  items: T[];
  /** Where the next page starts, or null when this was the last one. */
  nextCursor: string | null;
}

export interface PageQuery {
  pageSize?: number;
  cursor?: string | null;
}

export const MAX_PAGE_SIZE = 50;

export interface BuildStoreOptions {
  now?: () => Date;
  /** Mints row ids; UUIDv4 unless a test needs predictable ones. */
  newId?: () => string;
}

type Row = Record<string, SQLOutputValue>;

const str = (value: SQLOutputValue): string | null => (value === null || value === undefined ? null : String(value));
const num = (value: SQLOutputValue): number | null => (value === null || value === undefined ? null : Number(value));
const bool = (value: SQLOutputValue): boolean | null => (value === null || value === undefined ? null : Number(value) === 1);
const json = (value: SQLOutputValue): unknown | null => {
  const text = str(value);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const jsonList = <T>(value: SQLOutputValue): T[] => {
  const parsed = json(value);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
};
const toJson = (value: unknown | null | undefined): string | null => (value === null || value === undefined ? null : JSON.stringify(value));

/**
 * The cursor of a listing page, in the proxy's form: a JSON object of the index's key names to
 * their values (ConversationRepository.encodeStartKey). The page treats it as opaque, so a page
 * read locally and one read from the server page the same way.
 */
export function encodeCursor(keys: Record<string, string>): string {
  return JSON.stringify(keys);
}

/** The cursor's keys, or null for anything but an object with exactly the expected keys: the listing then starts over, as the proxy does. */
export function decodeCursor(cursor: string | null | undefined, expected: string[]): Record<string, string> | null {
  if (!cursor) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed as object).sort();
  if (keys.join('\u0000') !== [...expected].sort().join('\u0000')) return null;
  const out: Record<string, string> = {};
  for (const key of keys) out[key] = String((parsed as Record<string, unknown>)[key] ?? '');
  return out;
}

function accountFrom(row: Row): Account {
  return {
    id: String(row.id),
    kind: String(row.kind) as Account['kind'],
    displayName: str(row.display_name),
    attachedAt: str(row.attached_at),
    detachedAt: str(row.detached_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function conversationFrom(row: Row): Conversation {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    title: str(row.title),
    projectId: str(row.project_id),
    pinnedAt: str(row.pinned_at),
    lastReadAt: str(row.last_read_at),
    lastReplyAt: str(row.last_reply_at),
    agentId: str(row.agent_id),
    space: 'build',
    origin: (str(row.origin) === 'server' ? 'server' : 'mac'),
    parentConversationId: str(row.parent_conversation_id),
    vendors: row.vendors === null || row.vendors === undefined ? null : jsonList<string>(row.vendors),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    deletedAt: str(row.deleted_at),
  };
}

function messageFrom(row: Row): Message {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    conversationId: String(row.conversation_id),
    role: String(row.role) as Message['role'],
    content: String(row.content),
    previousMessageId: str(row.previous_message_id),
    sequence: Number(row.sequence),
    activityJson: str(row.activity_json),
    aiVendor: str(row.ai_vendor),
    model: str(row.model),
    forkedFromMessageId: str(row.forked_from_message_id),
    errorJson: str(row.error_json),
    instructionId: str(row.instruction_id),
    instructionVersion: str(row.instruction_version),
    createdAt: String(row.created_at),
  };
}

function projectFrom(row: Row): Project {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    name: String(row.name),
    space: 'build',
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    deletedAt: str(row.deleted_at),
  };
}

function jobFrom(row: Row): Job {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    runnerId: str(row.runner_id),
    agent: str(row.agent),
    agentId: str(row.agent_id),
    agentName: str(row.agent_name),
    agentVersion: str(row.agent_version),
    model: str(row.model),
    workspace: str(row.workspace),
    folder: str(row.folder),
    level: str(row.level),
    maxLevel: str(row.max_level),
    resolvedLevel: str(row.resolved_level),
    resolvedFrom: str(row.resolved_from),
    approval: json(row.approval_json),
    preferences: json(row.preferences_json),
    settings: json(row.settings_json),
    prompt: str(row.prompt),
    conversationId: str(row.conversation_id),
    projectId: str(row.project_id),
    runId: str(row.run_id),
    nodeId: str(row.node_id),
    stepName: str(row.step_name),
    timeLimitMinutes: num(row.time_limit_minutes),
    status: String(row.status),
    exitStatus: num(row.exit_status),
    finalAnswer: str(row.final_answer),
    filesChanged: json(row.files_changed_json),
    diffBytes: num(row.diff_bytes),
    diffTruncated: bool(row.diff_truncated),
    usage: json(row.usage_json),
    git: json(row.git_json),
    errorCode: str(row.error_code),
    errorParams: json(row.error_params_json),
    testRun: Number(row.test_run) === 1,
    instructionId: str(row.instruction_id),
    instructionVersion: str(row.instruction_version),
    claimedAt: str(row.claimed_at),
    startedAt: str(row.started_at),
    endedAt: str(row.ended_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** The job's columns, one per patchable field, with how a value becomes a column value. */
const JOB_COLUMNS: Record<keyof JobPatch, { column: string; toSql: (value: unknown) => SQLInputValue }> = {
  runnerId: { column: 'runner_id', toSql: (v) => (v as string | null) ?? null },
  agent: { column: 'agent', toSql: (v) => (v as string | null) ?? null },
  agentId: { column: 'agent_id', toSql: (v) => (v as string | null) ?? null },
  agentName: { column: 'agent_name', toSql: (v) => (v as string | null) ?? null },
  agentVersion: { column: 'agent_version', toSql: (v) => (v as string | null) ?? null },
  model: { column: 'model', toSql: (v) => (v as string | null) ?? null },
  workspace: { column: 'workspace', toSql: (v) => (v as string | null) ?? null },
  folder: { column: 'folder', toSql: (v) => (v as string | null) ?? null },
  level: { column: 'level', toSql: (v) => (v as string | null) ?? null },
  maxLevel: { column: 'max_level', toSql: (v) => (v as string | null) ?? null },
  resolvedLevel: { column: 'resolved_level', toSql: (v) => (v as string | null) ?? null },
  resolvedFrom: { column: 'resolved_from', toSql: (v) => (v as string | null) ?? null },
  approval: { column: 'approval_json', toSql: toJson },
  preferences: { column: 'preferences_json', toSql: toJson },
  settings: { column: 'settings_json', toSql: toJson },
  prompt: { column: 'prompt', toSql: (v) => (v as string | null) ?? null },
  conversationId: { column: 'conversation_id', toSql: (v) => (v as string | null) ?? null },
  projectId: { column: 'project_id', toSql: (v) => (v as string | null) ?? null },
  runId: { column: 'run_id', toSql: (v) => (v as string | null) ?? null },
  nodeId: { column: 'node_id', toSql: (v) => (v as string | null) ?? null },
  stepName: { column: 'step_name', toSql: (v) => (v as string | null) ?? null },
  timeLimitMinutes: { column: 'time_limit_minutes', toSql: (v) => (v as number | null) ?? null },
  status: { column: 'status', toSql: (v) => String(v) },
  exitStatus: { column: 'exit_status', toSql: (v) => (v as number | null) ?? null },
  finalAnswer: { column: 'final_answer', toSql: (v) => (v as string | null) ?? null },
  filesChanged: { column: 'files_changed_json', toSql: toJson },
  diffBytes: { column: 'diff_bytes', toSql: (v) => (v as number | null) ?? null },
  diffTruncated: { column: 'diff_truncated', toSql: (v) => (v === null || v === undefined ? null : v ? 1 : 0) },
  usage: { column: 'usage_json', toSql: toJson },
  git: { column: 'git_json', toSql: toJson },
  errorCode: { column: 'error_code', toSql: (v) => (v as string | null) ?? null },
  errorParams: { column: 'error_params_json', toSql: toJson },
  testRun: { column: 'test_run', toSql: (v) => (v ? 1 : 0) },
  instructionId: { column: 'instruction_id', toSql: (v) => (v as string | null) ?? null },
  instructionVersion: { column: 'instruction_version', toSql: (v) => (v as string | null) ?? null },
  claimedAt: { column: 'claimed_at', toSql: (v) => (v as string | null) ?? null },
  startedAt: { column: 'started_at', toSql: (v) => (v as string | null) ?? null },
  endedAt: { column: 'ended_at', toSql: (v) => (v as string | null) ?? null },
};

function questionFrom(row: Row): JobQuestion {
  return {
    questionId: String(row.question_id),
    accountId: String(row.account_id),
    jobId: String(row.job_id),
    requestId: String(row.request_id),
    request: json(row.request_json),
    status: String(row.status) as JobQuestion['status'],
    reply: str(row.reply),
    selections: json(row.selections_json),
    askedAt: String(row.asked_at),
    answeredAt: str(row.answered_at),
    updatedAt: String(row.updated_at),
  };
}

function preferenceFrom(row: Row): CodingPreference {
  return {
    accountId: String(row.account_id),
    scope: String(row.scope) as CodingScope,
    id: String(row.id),
    level: String(row.level),
    mcpServers: jsonList<McpServerRef>(row.mcp_servers_json),
    setBy: String(row.set_by),
    setAt: String(row.set_at),
    updatedAt: String(row.updated_at),
  };
}

const TOOL_PERMISSIONS: readonly string[] = ['allow', 'ask', 'off'];

function connectionChangeFrom(row: Row): ConnectionChange {
  let permissions: Record<string, ToolPermission> = {};
  try {
    const parsed = JSON.parse(String(row.permissions_json)) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      permissions = Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, ToolPermission] => TOOL_PERMISSIONS.includes(entry[1] as string)));
    }
  } catch {
    // An unreadable edit is no edit.
  }
  return { connectionId: String(row.connection_id), off: Number(row.off) === 1, permissions, updatedAt: String(row.updated_at) };
}

function askColumn(ask: boolean | undefined): number | null {
  return ask === undefined ? null : ask ? 1 : 0;
}

function serverFrom(row: Row): LocalMcpServer {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    name: String(row.name),
    command: String(row.command),
    args: jsonList<string>(row.args_json),
    secretNames: jsonList<string>(row.secret_names_json),
    tools: jsonList<LocalMcpTool>(row.tools_json),
    toolsReportedAt: str(row.tools_reported_at),
    macs: jsonList<MacRef>(row.macs_json),
    askBeforeAgentUse: row.ask_before_agent_use === null || row.ask_before_agent_use === undefined
      ? jsonList<string>(row.secret_names_json).length > 0
      : Number(row.ask_before_agent_use) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function connectorFrom(row: Row): StoredConnector {
  const headers = json(row.headers_json);
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    kind: String(row.kind) as ConnectorKind,
    label: String(row.label),
    ref: String(row.ref),
    credentialRef: String(row.credential_ref),
    headers: headers && typeof headers === 'object' && !Array.isArray(headers) ? (headers as Record<string, string>) : {},
    tools: jsonList<ConnectorTool>(row.tools_json),
    operations: jsonList<unknown>(row.operations_json),
    inCloud: Number(row.in_cloud) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function agentFrom(row: Row): StoredAgent {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    spec: json(row.spec_json),
    origin: String(row.origin) as StoredAgent['origin'],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    deletedAt: str(row.deleted_at),
  };
}

function itemFrom(row: Row): StoredItem {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    name: String(row.name),
    snapshot: json(row.snapshot_json),
    origin: String(row.origin) as StoredItem['origin'],
    role: String(row.role),
    version: Number(row.version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    deletedAt: str(row.deleted_at),
  };
}

type ItemKind = Exclude<IdKind, 'agent'>;

/** The tables of instructions and parts, and the column their drafts and versions name the item by. */
const ITEM_TABLES = {
  part: { items: 'build_parts', drafts: 'build_part_drafts', versions: 'build_part_versions', idColumn: 'part_id' },
  instruction: { items: 'build_instructions', drafts: 'build_instruction_drafts', versions: 'build_instruction_versions', idColumn: 'instruction_id' },
} as const satisfies Record<ItemKind, { items: SyncedTable; drafts: string; versions: string; idColumn: string }>;

/** The store's table for each kind of tombstone the server sends. */
const TOMBSTONE_TABLES = new Map<string, SyncedTable>([
  ['conversations', 'build_conversations'], ['projects', 'build_projects'], ['agents', 'build_agents'], ['instructions', 'build_instructions'], ['parts', 'build_parts'],
]);

/** An MCP connector's id: a tool name, as the cloud's validator has it (ConnectorsService NAME_SHAPE). */
const CONNECTOR_ID = /^[a-z][a-z0-9_]{2,63}$/;

/** The coding preferences' scopes. */
const PREFERENCE_SCOPES = ['chat', 'project', 'agent'];

/** A preference for one of the agents bundled with the app: this Mac's alone, since no account has the agent. */
export const isBundledPreference = (preference: { scope: string; id: string }): boolean => preference.scope === 'agent' && preference.id.startsWith('bundled:');

/** Who may edit an item the server sent without saying: nobody (design rule 34: referenced Library parts are read-only). */
const PULLED_ROLE_DEFAULT = 'VIEW';

/** A column that names an item by its id; `where` narrows the table to the rows that do. */
interface IdColumn {
  table: string;
  column: string;
  where?: string;
}

/**
 * Where an item's id is written, for `rewriteIds`: its own row and the copy of the id inside the
 * row's JSON; the rows that are the item's own (drafts, versions), renamed with the row or dropped
 * with a local copy; the columns elsewhere that name it; and JSON documents that name it inside them.
 */
interface IdPlaces {
  table: SyncedTable;
  self: { column: string; path: string };
  owned: IdColumn[];
  references: IdColumn[];
  embedded: { table: string; column: string; rename: (doc: unknown, from: string, to: string) => boolean }[];
}

/** The local usage rows' instruction column: rewritten with the messages' and the jobs'. */
const INSTRUCTION_USAGE_REFERENCES: IdColumn[] = [{ table: 'build_instruction_usage', column: 'instruction_id' }];

const ID_PLACES: Record<IdKind, IdPlaces> = {
  agent: {
    table: 'build_agents',
    self: { column: 'spec_json', path: '$.graphId' },
    owned: [
      { table: 'build_agent_versions', column: 'agent_id' },
      { table: 'build_agent_drafts', column: 'agent_id' },
      { table: 'build_coding_preferences', column: 'id', where: `scope = 'agent'` },
    ],
    references: [{ table: 'build_conversations', column: 'agent_id' }, { table: 'build_jobs', column: 'agent_id' }],
    embedded: [],
  },
  part: {
    table: 'build_parts',
    self: { column: 'snapshot_json', path: '$.id' },
    owned: [{ table: 'build_part_versions', column: 'part_id' }, { table: 'build_part_drafts', column: 'part_id' }],
    references: [{ table: 'build_part_followers', column: 'part_id' }],
    embedded: [
      { table: 'build_instructions', column: 'snapshot_json', rename: renamePart },
      { table: 'build_instruction_drafts', column: 'draft_json', rename: renamePart },
      { table: 'build_instruction_versions', column: 'record_json', rename: renamePart },
    ],
  },
  instruction: {
    table: 'build_instructions',
    self: { column: 'snapshot_json', path: '$.id' },
    owned: [
      { table: 'build_instruction_versions', column: 'instruction_id' },
      { table: 'build_instruction_drafts', column: 'instruction_id' },
      { table: 'build_part_followers', column: 'instruction_id' },
    ],
    references: [{ table: 'build_messages', column: 'instruction_id' }, { table: 'build_jobs', column: 'instruction_id' }, ...INSTRUCTION_USAGE_REFERENCES],
    embedded: [],
  },
};

/**
 * Renames a part inside an instruction's JSON, at any depth: every `partId` that names it (blocks,
 * the response's `parts`), and its key in a `frozen` map (the published snapshot's). Whether anything changed.
 */
function renamePart(doc: unknown, from: string, to: string): boolean {
  if (Array.isArray(doc)) return doc.reduce((changed: boolean, item) => renamePart(item, from, to) || changed, false);
  if (!doc || typeof doc !== 'object') return false;
  const record = doc as Record<string, unknown>;
  let changed = false;
  if (record.partId === from) {
    record.partId = to;
    changed = true;
  }
  const frozen = record.frozen;
  if (frozen && typeof frozen === 'object' && !Array.isArray(frozen) && Object.prototype.hasOwnProperty.call(frozen, from)) {
    record.frozen = Object.fromEntries(Object.entries(frozen as Record<string, unknown>).map(([key, value]) => [key === from ? to : key, value]));
    changed = true;
  }
  for (const value of Object.values(record)) changed = renamePart(value, from, to) || changed;
  return changed;
}

/** The part blocks of an instruction's snapshot, once per part (design rule 4), with how each follows it. */
function partBlocksOf(snapshot: unknown): { partId: string; mode: PartFollower['mode']; pinnedVersion: number | null }[] {
  const blocks = snapshot && typeof snapshot === 'object' ? (snapshot as { blocks?: unknown }).blocks : null;
  if (!Array.isArray(blocks)) return [];
  const seen = new Set<string>();
  const out: { partId: string; mode: PartFollower['mode']; pinnedVersion: number | null }[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const { type, partId, version } = block as { type?: unknown; partId?: unknown; version?: unknown };
    if (type !== 'part' || typeof partId !== 'string' || !partId || seen.has(partId)) continue;
    seen.add(partId);
    const pinned = typeof version === 'number' && Number.isInteger(version);
    out.push({ partId, mode: pinned ? 'pinned' : 'latest', pinnedVersion: pinned ? version : null });
  }
  return out;
}

/** A field of a snapshot object, when it has the given type. */
function fieldOf<T extends 'string' | 'number'>(snapshot: unknown, key: string, type: T): (T extends 'string' ? string : number) | undefined {
  if (!snapshot || typeof snapshot !== 'object') return undefined;
  const value = (snapshot as Record<string, unknown>)[key];
  return typeof value === type ? (value as T extends 'string' ? string : number) : undefined;
}

function syncStateFrom(row: Row): SyncState {
  return {
    accountId: String(row.account_id),
    cursor: str(row.cursor),
    lastPushAt: str(row.last_push_at),
    lastPullAt: str(row.last_pull_at),
    lastError: str(row.last_error),
    settingsHash: str(row.settings_hash),
    updatedAt: String(row.updated_at),
  };
}

/** The listing cursors' key names, the proxy's index keys for each listing (ConversationRepository). */
export const CURSOR_KEYS = {
  conversations: ['buildCustomerId', 'updatedAt', 'customerId', 'conversationId'],
  pinned: ['customerId', 'pinnedAt', 'conversationId'],
  project: ['projectId', 'updatedAt', 'customerId', 'conversationId'],
} as const;

/**
 * The Build store: everything the Build page, the local job source and the sync engine keep on
 * this Mac, in the agent data folder's `index.sqlite` (design rules 11-13). Every read and write
 * names its partition and is filtered by it, so two accounts on one Mac never see each other's
 * rows. Ids are UUIDv4 minted here; times are UTC ISO-8601; deletes are tombstones; messages,
 * job events and diff chunks are append-only (the database's own triggers refuse an update).
 * Every local write marks the row `pending_sync` for the sync engine.
 */
export class BuildStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;
  private readonly newId: () => string;
  /** The schema version the store had on disk before this open, and the one it has now. */
  readonly migrated: { from: number; to: number };

  constructor(readonly file: string, options: BuildStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => crypto.randomUUID());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('pragma journal_mode = wal');
    this.db.exec('pragma foreign_keys = on');
    // A deleted row's bytes are overwritten: they stay in the file otherwise.
    this.db.exec('pragma secure_delete = on');
    this.migrated = migrateBuildStore(this.db);
    restrictSqliteFileModes(file);
  }

  close(): void {
    this.db.close();
  }

  /** A consistent copy of the whole store in a new file (VACUUM INTO), for the engine's one-time import. */
  snapshotTo(file: string): void {
    this.db.exec(`vacuum into '${file.replace(/'/g, "''")}'`);
  }

  /** The time now, UTC ISO-8601, from the store's clock: the one every row is stamped with, so a time a handler writes orders with the rows' own. */
  stamp(): string {
    return this.now().toISOString();
  }

  private depth = 0;
  private readonly changeListeners: ((partition: Partition) => void)[] = [];
  private readonly touchedPartitions = new Set<Partition>();
  private readonly messageListeners: ((partition: Partition, message: Message) => void)[] = [];
  private writtenMessages: Message[] = [];

  /** Runs the work atomically; a transaction inside another becomes a savepoint of it. */
  private transaction<T>(work: () => T): T {
    const outer = this.depth === 0;
    const savepoint = `sp${this.depth}`;
    this.db.exec(outer ? 'begin' : `savepoint ${savepoint}`);
    this.depth++;
    try {
      const result = work();
      this.depth--;
      this.db.exec(outer ? 'commit' : `release ${savepoint}`);
      if (outer) this.flushTouched();
      return result;
    } catch (error) {
      this.depth--;
      this.db.exec(outer ? 'rollback' : `rollback to ${savepoint}; release ${savepoint}`);
      if (outer) {
        this.touchedPartitions.clear();
        this.writtenMessages = [];
      }
      throw error;
    }
  }

  /** Runs the work as one transaction, or as a savepoint of the one running: a facade write that spans items, such as a part's commit and its followers' (design rule 29). */
  atomically<T>(work: () => T): T {
    return this.transaction(work);
  }

  private readonly released = new Map<Partition, number>();

  /** Runs the work in one transaction with the partition's releasable append-only guards stood aside (schema.ts, `build_guard_release`). */
  private withRelease<T>(partition: Partition, work: () => T): T {
    return this.transaction(() => {
      const depth = this.released.get(partition) ?? 0;
      if (!depth) this.db.prepare('insert or ignore into build_guard_release (account_id) values (?)').run(partition);
      this.released.set(partition, depth + 1);
      try {
        return work();
      } finally {
        if (depth) {
          this.released.set(partition, depth);
        } else {
          this.released.delete(partition);
          this.db.prepare('delete from build_guard_release where account_id = ?').run(partition);
        }
      }
    });
  }

  /** Hears every partition a local write marked for sync, once the write is committed. Returns the unsubscribe. */
  onChange(listener: (partition: Partition) => void): () => void {
    this.changeListeners.push(listener);
    return () => {
      const at = this.changeListeners.indexOf(listener);
      if (at >= 0) this.changeListeners.splice(at, 1);
    };
  }

  private touched(partition: Partition): void {
    this.touchedPartitions.add(partition);
    if (this.depth === 0) this.flushTouched();
  }

  private flushTouched(): void {
    const partitions = [...this.touchedPartitions];
    this.touchedPartitions.clear();
    for (const partition of partitions) for (const listener of this.changeListeners) listener(partition);
    const messages = this.writtenMessages;
    this.writtenMessages = [];
    for (const message of messages) for (const listener of this.messageListeners) listener(message.accountId, message);
  }

  /** Hears every message written to the store, local or pulled from the account, once it is committed (the search index follows them). Returns the unsubscribe. */
  onMessage(listener: (partition: Partition, message: Message) => void): () => void {
    this.messageListeners.push(listener);
    return () => {
      const at = this.messageListeners.indexOf(listener);
      if (at >= 0) this.messageListeners.splice(at, 1);
    };
  }

  private wrote(message: Message | null): void {
    if (!message) return;
    this.writtenMessages.push(message);
    if (this.depth === 0) this.flushTouched();
  }

  /**
   * Messages of every partition's live conversations, oldest first, after a cursor (the search
   * index's backfill): `after` is the last message taken, by its time and id.
   */
  messagesForSearch(after: { createdAt: string; id: string } | null, limit = 500): Message[] {
    const rows = this.db.prepare(`select m.* from build_messages m join build_conversations c on c.account_id = m.account_id and c.id = m.conversation_id
      where c.deleted_at is null and (? is null or m.created_at > ? or (m.created_at = ? and m.id > ?)) order by m.created_at, m.id limit ?`)
      .all(after?.createdAt ?? null, after?.createdAt ?? '', after?.createdAt ?? '', after?.id ?? '', Math.max(1, limit));
    return rows.map(messageFrom);
  }

  /** The conversations that are tombstoned or gone, among the given (partition, id) pairs: what the search index should forget. */
  deadConversations(pairs: { partition: Partition; id: string }[]): { partition: Partition; id: string }[] {
    const alive = this.db.prepare('select 1 from build_conversations where account_id = ? and id = ? and deleted_at is null');
    return pairs.filter((pair) => !alive.get(pair.partition, pair.id));
  }

  // Accounts

  upsertAccount(account: { id: Partition; kind: Account['kind']; displayName?: string | null }): Account {
    const now = this.stamp();
    this.db.prepare(`insert into build_accounts (id, kind, display_name, created_at, updated_at) values (?, ?, ?, ?, ?)
      on conflict(id) do update set kind = excluded.kind, display_name = coalesce(excluded.display_name, build_accounts.display_name), updated_at = excluded.updated_at`)
      .run(account.id, account.kind, account.displayName ?? null, now, now);
    return this.account(account.id)!;
  }

  account(id: Partition): Account | null {
    const row = this.db.prepare('select * from build_accounts where id = ?').get(id);
    return row ? accountFrom(row) : null;
  }

  accounts(): Account[] {
    return this.db.prepare('select * from build_accounts order by created_at').all().map(accountFrom);
  }

  /** The server no longer knows this account (design rule 3): the page offers to remove its data. */
  markDetached(id: Partition, detached = true): void {
    const now = this.stamp();
    this.db.prepare('update build_accounts set detached_at = ?, updated_at = ? where id = ?').run(detached ? now : null, now, id);
  }

  /**
   * Attaches the `from` partition to the `to` account (design rule 2): every row's `account_id`
   * is rewritten in one transaction, nothing else changes, and the rows are marked for sync.
   * Row ids stay what they were. Preferences, drafts and sync state that `to` already has win over
   * `from`'s. An instruction or a part with no version yet stays unmarked: it is never pushed. A
   * removed connector, Mac-run server or preference of `from` goes: nothing ever heard of it. A
   * connector `to` has under the same id is the same one when it has the same address (the later
   * of the two stays), else `from`'s takes a free id (connectorIds then names it as the server does).
   */
  attachPartition(from: Partition, to: Partition): { rows: number } {
    if (from === to) return { rows: 0 };
    return this.transaction(() => {
      const now = this.stamp();
      let rows = 0;
      for (const table of SETTINGS_TABLES) this.db.prepare(`delete from ${table} where account_id = ? and deleted_at is not null`).run(from);
      this.settleConnectorIds(from, to);
      this.db.prepare(`delete from build_coding_preferences where account_id = ? and (scope, id) in (select scope, id from build_coding_preferences where account_id = ?)`).run(from, to);
      this.db.prepare('delete from build_agent_drafts where account_id = ? and agent_id in (select agent_id from build_agent_drafts where account_id = ?)').run(from, to);
      for (const { drafts, idColumn } of Object.values(ITEM_TABLES)) {
        this.db.prepare(`delete from ${drafts} where account_id = ? and ${idColumn} in (select ${idColumn} from ${drafts} where account_id = ?)`).run(from, to);
      }
      this.db.prepare('delete from build_sync_state where account_id = ? and exists (select 1 from build_sync_state where account_id = ?)').run(from, to);
      this.db.prepare('delete from build_agent_connection_changes where account_id = ? and connection_id in (select connection_id from build_agent_connection_changes where account_id = ?)').run(from, to);
      const itemTables: string[] = Object.values(ITEM_TABLES).map((t) => t.items);
      for (const table of PARTITIONED_TABLES) {
        const settings = (SETTINGS_TABLES as readonly string[]).includes(table) ? ', sync_refused = null' : '';
        const mark = !(table in SYNCED_TABLES) ? '' : itemTables.includes(table) ? ', pending_sync = (version > 0)' : `, pending_sync = 1${settings}`;
        const result = this.db.prepare(`update ${table} set account_id = ?${mark} where account_id = ?`).run(to, from);
        rows += Number(result.changes);
      }
      this.db.prepare('update build_accounts set attached_at = ?, updated_at = ? where id = ?').run(now, now, from);
      this.db.prepare(`insert into build_accounts (id, kind, display_name, created_at, updated_at) values (?, 'customer', null, ?, ?)
        on conflict(id) do update set updated_at = excluded.updated_at`).run(to, now, now);
      if (rows) this.touched(to);
      return { rows };
    });
  }

  /** Removes every row of a partition (the Account page's "Remove this account's data from this Mac"), out of the store's log too. */
  removePartition(partition: Partition): void {
    this.withRelease(partition, () => {
      for (const table of PARTITIONED_TABLES) this.db.prepare(`delete from ${table} where account_id = ?`).run(partition);
      this.db.prepare('delete from build_accounts where id = ?').run(partition);
    });
    this.db.exec('pragma wal_checkpoint(truncate)');
  }

  // Conversations

  createConversation(partition: Partition, input: NewConversation = {}): Conversation {
    const now = this.stamp();
    const id = input.id ?? this.newId();
    this.db.prepare(`insert into build_conversations (id, account_id, title, project_id, pinned_at, agent_id, origin, parent_conversation_id, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, partition, input.title ?? null, input.projectId ?? null, input.pinnedAt ?? null, input.agentId ?? null, input.origin ?? 'mac', input.parentConversationId ?? null, input.createdAt ?? now, now);
    this.touched(partition);
    return this.conversation(partition, id)!;
  }

  /** A live conversation of the partition, or null (gone, tombstoned, or another account's). */
  conversation(partition: Partition, id: string): Conversation | null {
    const row = this.db.prepare('select * from build_conversations where account_id = ? and id = ? and deleted_at is null').get(partition, id);
    return row ? conversationFrom(row) : null;
  }

  /** The partition's conversations, most recently updated first, paged the proxy's way (`getConversationsByCustomerPaginated`). */
  listConversations(partition: Partition, query: PageQuery = {}): Page<Conversation> {
    const limit = pageSize(query.pageSize);
    const cursor = decodeCursor(query.cursor, [...CURSOR_KEYS.conversations]);
    const rows = cursor
      ? this.db.prepare(`select * from build_conversations where account_id = ? and deleted_at is null and (updated_at < ? or (updated_at = ? and id < ?))
          order by updated_at desc, id desc limit ?`).all(partition, cursor.updatedAt, cursor.updatedAt, cursor.conversationId, limit + 1)
      : this.db.prepare('select * from build_conversations where account_id = ? and deleted_at is null order by updated_at desc, id desc limit ?').all(partition, limit + 1);
    return this.page(rows, limit, (last) => encodeCursor({ buildCustomerId: partition, updatedAt: last.updatedAt, customerId: partition, conversationId: last.id }));
  }

  /** The partition's pinned conversations, most recently pinned first (`getPinnedConversationsByCustomer`). */
  listPinned(partition: Partition, query: PageQuery = {}): Page<Conversation> {
    const limit = pageSize(query.pageSize);
    const cursor = decodeCursor(query.cursor, [...CURSOR_KEYS.pinned]);
    const rows = cursor
      ? this.db.prepare(`select * from build_conversations where account_id = ? and deleted_at is null and pinned_at is not null and (pinned_at < ? or (pinned_at = ? and id < ?))
          order by pinned_at desc, id desc limit ?`).all(partition, cursor.pinnedAt, cursor.pinnedAt, cursor.conversationId, limit + 1)
      : this.db.prepare('select * from build_conversations where account_id = ? and deleted_at is null and pinned_at is not null order by pinned_at desc, id desc limit ?').all(partition, limit + 1);
    return this.page(rows, limit, (last) => encodeCursor({ customerId: partition, pinnedAt: last.pinnedAt ?? '', conversationId: last.id }));
  }

  /** A project's conversations, most recently updated first (`getConversationsByProject`). */
  listProjectConversations(partition: Partition, projectId: string, query: PageQuery = {}): Page<Conversation> {
    const limit = pageSize(query.pageSize);
    const cursor = decodeCursor(query.cursor, [...CURSOR_KEYS.project]);
    const rows = cursor
      ? this.db.prepare(`select * from build_conversations where account_id = ? and project_id = ? and deleted_at is null and (updated_at < ? or (updated_at = ? and id < ?))
          order by updated_at desc, id desc limit ?`).all(partition, projectId, cursor.updatedAt, cursor.updatedAt, cursor.conversationId, limit + 1)
      : this.db.prepare('select * from build_conversations where account_id = ? and project_id = ? and deleted_at is null order by updated_at desc, id desc limit ?').all(partition, projectId, limit + 1);
    return this.page(rows, limit, (last) => encodeCursor({ projectId, updatedAt: last.updatedAt, customerId: partition, conversationId: last.id }));
  }

  private page(rows: Row[], limit: number, cursorOf: (last: Conversation) => string): Page<Conversation> {
    const items = rows.slice(0, limit).map(conversationFrom);
    const more = rows.length > limit;
    return { items, nextCursor: more && items.length ? cursorOf(items[items.length - 1]) : null };
  }

  /** Changes a conversation's title, project, pin, read mark, last reply, agent or vendors; false when it isn't the partition's. */
  updateConversation(partition: Partition, id: string, patch: ConversationPatch): boolean {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    const columns: Record<keyof ConversationPatch, string> = {
      title: 'title', projectId: 'project_id', pinnedAt: 'pinned_at', lastReadAt: 'last_read_at', lastReplyAt: 'last_reply_at', agentId: 'agent_id', vendors: 'vendors',
    };
    for (const key of Object.keys(columns) as (keyof ConversationPatch)[]) {
      if (!(key in patch)) continue;
      sets.push(`${columns[key]} = ?`);
      const value = patch[key];
      values.push(key === 'vendors' ? toJson(value) : ((value as string | null | undefined) ?? null));
    }
    if (!sets.length) return !!this.conversation(partition, id);
    const result = this.db.prepare(`update build_conversations set ${sets.join(', ')}, updated_at = ?, pending_sync = 1 where account_id = ? and id = ? and deleted_at is null`)
      .run(...values, this.stamp(), partition, id);
    if (Number(result.changes) > 0) this.touched(partition);
    return Number(result.changes) > 0;
  }

  /** Tombstones a conversation and forgets the instructions used in it; its messages stay for the sync engine. False when it isn't the partition's. */
  deleteConversation(partition: Partition, id: string): boolean {
    return this.transaction(() => {
      const now = this.stamp();
      const result = this.db.prepare('update build_conversations set deleted_at = ?, updated_at = ?, pending_sync = 1 where account_id = ? and id = ? and deleted_at is null').run(now, now, partition, id);
      if (Number(result.changes) === 0) return false;
      this.db.prepare('delete from build_instruction_usage where account_id = ? and conversation_id = ?').run(partition, id);
      this.touched(partition);
      return true;
    });
  }

  // Messages

  /**
   * Appends a message to one of the partition's conversations, at the next sequence, and bumps
   * the conversation: an assistant message stamps `lastReplyAt` and adds its vendor, a user
   * message stamps `lastReadAt` (the owner wrote, so they have read what came before).
   */
  appendMessage(partition: Partition, input: NewMessage): Message {
    return this.transaction(() => {
      const conversation = this.conversation(partition, input.conversationId);
      if (!conversation) throw new Error(`conversation ${input.conversationId} is not in partition ${partition}`);
      const now = this.stamp();
      const createdAt = input.createdAt ?? now;
      const id = input.id ?? this.newId();
      const next = Number(this.db.prepare('select coalesce(max(sequence), 0) + 1 as n from build_messages where conversation_id = ?').get(input.conversationId)!.n);
      this.db.prepare(`insert into build_messages (id, account_id, conversation_id, role, content, previous_message_id, sequence, activity_json, ai_vendor, model, forked_from_message_id, error_json,
          instruction_id, instruction_version, created_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, partition, input.conversationId, input.role, input.content, input.previousMessageId ?? null, next, input.activityJson ?? null, input.aiVendor ?? null, input.model ?? null,
          input.forkedFromMessageId ?? null, input.errorJson ?? null, input.instructionId ?? null, input.instructionVersion ?? null, createdAt);
      const patch: ConversationPatch = input.role === 'assistant' ? { lastReplyAt: createdAt } : { lastReadAt: createdAt };
      if (input.role === 'assistant' && input.aiVendor) {
        const vendors = new Set(conversation.vendors ?? []);
        vendors.add(input.aiVendor);
        patch.vendors = [...vendors];
      }
      this.updateConversation(partition, input.conversationId, patch);
      const written = this.message(partition, id)!;
      this.wrote(written);
      return written;
    });
  }

  message(partition: Partition, id: string): Message | null {
    const row = this.db.prepare('select * from build_messages where account_id = ? and id = ?').get(partition, id);
    return row ? messageFrom(row) : null;
  }

  /** A conversation's messages in sequence; empty for a conversation that isn't the partition's. */
  messages(partition: Partition, conversationId: string): Message[] {
    return this.db.prepare('select * from build_messages where account_id = ? and conversation_id = ? order by sequence, created_at').all(partition, conversationId).map(messageFrom);
  }

  /**
   * A copy of a conversation up to and including a message (the proxy's forkConversation): fresh
   * ids, the previous-message chain remapped, each copy naming its source, the title "Forked …",
   * the project kept, pinned anew when the source was pinned. Null when the conversation or the
   * message isn't the partition's.
   */
  forkConversation(partition: Partition, conversationId: string, atMessageId: string): Conversation | null {
    return this.transaction(() => {
      const source = this.conversation(partition, conversationId);
      if (!source) return null;
      const messages = this.messages(partition, conversationId);
      const at = messages.findIndex((m) => m.id === atMessageId);
      if (at < 0) return null;
      const now = this.stamp();
      const title = `Forked ${source.title?.trim() || 'conversation'}`.slice(0, 200);
      const fork = this.createConversation(partition, {
        title,
        projectId: source.projectId,
        agentId: source.agentId,
        parentConversationId: source.id,
        pinnedAt: source.pinnedAt ? now : null,
      });
      const newIds = new Map(messages.slice(0, at + 1).map((m) => [m.id, this.newId()]));
      for (const message of messages.slice(0, at + 1)) {
        this.appendMessage(partition, {
          id: newIds.get(message.id),
          conversationId: fork.id,
          role: message.role,
          content: message.content,
          previousMessageId: message.previousMessageId ? (newIds.get(message.previousMessageId) ?? null) : null,
          activityJson: message.activityJson,
          errorJson: message.errorJson,
          aiVendor: message.aiVendor,
          model: message.model,
          forkedFromMessageId: message.id,
          instructionId: message.instructionId,
          instructionVersion: message.instructionVersion,
          createdAt: message.createdAt,
        });
      }
      return this.conversation(partition, fork.id);
    });
  }

  // Projects

  createProject(partition: Partition, name: string, id = this.newId()): Project {
    const now = this.stamp();
    this.db.prepare('insert into build_projects (id, account_id, name, created_at, updated_at) values (?, ?, ?, ?, ?)').run(id, partition, name, now, now);
    this.touched(partition);
    return this.project(partition, id)!;
  }

  project(partition: Partition, id: string): Project | null {
    const row = this.db.prepare('select * from build_projects where account_id = ? and id = ? and deleted_at is null').get(partition, id);
    return row ? projectFrom(row) : null;
  }

  /** The partition's projects, most recently updated first (ProjectService.getProjects without a page size). */
  projects(partition: Partition): Project[] {
    return this.db.prepare('select * from build_projects where account_id = ? and deleted_at is null order by updated_at desc, id').all(partition).map(projectFrom);
  }

  renameProject(partition: Partition, id: string, name: string): boolean {
    const result = this.db.prepare('update build_projects set name = ?, updated_at = ?, pending_sync = 1 where account_id = ? and id = ? and deleted_at is null').run(name, this.stamp(), partition, id);
    if (Number(result.changes) > 0) this.touched(partition);
    return Number(result.changes) > 0;
  }

  /** Tombstones a project and takes its conversations out of it (ProjectService.deleteProject); the conversations stay. */
  deleteProject(partition: Partition, id: string): boolean {
    return this.transaction(() => {
      const now = this.stamp();
      const result = this.db.prepare('update build_projects set deleted_at = ?, updated_at = ?, pending_sync = 1 where account_id = ? and id = ? and deleted_at is null').run(now, now, partition, id);
      if (Number(result.changes) === 0) return false;
      this.db.prepare('update build_conversations set project_id = null, updated_at = ?, pending_sync = 1 where account_id = ? and project_id = ? and deleted_at is null').run(now, partition, id);
      this.db.prepare('update build_coding_preferences set deleted_at = ?, updated_at = ?, pending_sync = 1 where account_id = ? and scope = ? and id = ? and deleted_at is null').run(now, now, partition, 'project', id);
      this.touched(partition);
      return true;
    });
  }

  // Jobs

  /** Records a job (the runner took it); a job already recorded is updated with the fields given. */
  putJob(partition: Partition, job: NewJob): Job {
    const id = job.id ?? this.newId();
    const existing = this.job(partition, id);
    if (existing) {
      this.updateJob(partition, id, job);
      return this.job(partition, id)!;
    }
    const now = this.stamp();
    const columns = ['id', 'account_id', 'created_at', 'updated_at'];
    const values: SQLInputValue[] = [id, partition, now, now];
    for (const key of Object.keys(JOB_COLUMNS) as (keyof JobPatch)[]) {
      if (!(key in job)) continue;
      columns.push(JOB_COLUMNS[key].column);
      values.push(JOB_COLUMNS[key].toSql(job[key]));
    }
    this.db.prepare(`insert into build_jobs (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`).run(...values);
    this.touched(partition);
    return this.job(partition, id)!;
  }

  job(partition: Partition, id: string): Job | null {
    const row = this.db.prepare('select * from build_jobs where account_id = ? and id = ?').get(partition, id);
    return row ? jobFrom(row) : null;
  }

  /** The partition's jobs, newest first, optionally one conversation's or one status's. */
  jobs(partition: Partition, filter: { conversationId?: string; status?: string } = {}): Job[] {
    const where = ['account_id = ?'];
    const values: SQLInputValue[] = [partition];
    if (filter.conversationId) {
      where.push('conversation_id = ?');
      values.push(filter.conversationId);
    }
    if (filter.status) {
      where.push('status = ?');
      values.push(filter.status);
    }
    return this.db.prepare(`select * from build_jobs where ${where.join(' and ')} order by created_at desc, id`).all(...values).map(jobFrom);
  }

  updateJob(partition: Partition, id: string, patch: JobPatch): boolean {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    for (const key of Object.keys(JOB_COLUMNS) as (keyof JobPatch)[]) {
      if (!(key in patch)) continue;
      sets.push(`${JOB_COLUMNS[key].column} = ?`);
      values.push(JOB_COLUMNS[key].toSql(patch[key]));
    }
    if (!sets.length) return !!this.job(partition, id);
    const result = this.db.prepare(`update build_jobs set ${sets.join(', ')}, updated_at = ?, pending_sync = 1 where account_id = ? and id = ?`).run(...values, this.stamp(), partition, id);
    if (Number(result.changes) > 0) this.touched(partition);
    return Number(result.changes) > 0;
  }

  /** Appends events after the job's last one; how many were stored. */
  appendJobEvents(partition: Partition, jobId: string, events: unknown[]): number {
    return this.transaction(() => {
      if (!this.job(partition, jobId)) throw new Error(`job ${jobId} is not in partition ${partition}`);
      const now = this.stamp();
      let seq = Number(this.db.prepare('select coalesce(max(seq), 0) as n from build_job_events where job_id = ?').get(jobId)!.n);
      const insert = this.db.prepare('insert into build_job_events (job_id, seq, account_id, event_json, created_at) values (?, ?, ?, ?, ?)');
      for (const event of events) insert.run(jobId, ++seq, partition, JSON.stringify(event), now);
      if (events.length) this.touched(partition);
      return events.length;
    });
  }

  jobEvents(partition: Partition, jobId: string, fromSeq = 1): JobEvent[] {
    return this.db.prepare('select * from build_job_events where account_id = ? and job_id = ? and seq >= ? order by seq').all(partition, jobId, fromSeq)
      .map((row) => ({ jobId: String(row.job_id), seq: Number(row.seq), event: json(row.event_json), createdAt: String(row.created_at) }));
  }

  /** Appends a diff chunk after the job's last one. */
  appendJobDiff(partition: Partition, jobId: string, text: string): number {
    return this.transaction(() => {
      if (!this.job(partition, jobId)) throw new Error(`job ${jobId} is not in partition ${partition}`);
      const chunk = Number(this.db.prepare('select coalesce(max(chunk), 0) + 1 as n from build_job_diffs where job_id = ?').get(jobId)!.n);
      this.db.prepare('insert into build_job_diffs (job_id, chunk, account_id, text, created_at) values (?, ?, ?, ?, ?)').run(jobId, chunk, partition, text, this.stamp());
      this.touched(partition);
      return chunk;
    });
  }

  /** The job's whole diff, its chunks joined. */
  jobDiff(partition: Partition, jobId: string): string {
    return this.db.prepare('select text from build_job_diffs where account_id = ? and job_id = ? order by chunk').all(partition, jobId).map((row) => String(row.text)).join('');
  }

  askQuestion(partition: Partition, question: { questionId?: string; jobId: string; requestId: string; request: unknown }): JobQuestion {
    const now = this.stamp();
    const id = question.questionId ?? this.newId();
    this.db.prepare(`insert into build_job_questions (question_id, account_id, job_id, request_id, request_json, status, asked_at, updated_at) values (?, ?, ?, ?, ?, 'open', ?, ?)`)
      .run(id, partition, question.jobId, question.requestId, JSON.stringify(question.request), now, now);
    return this.question(partition, id)!;
  }

  question(partition: Partition, questionId: string): JobQuestion | null {
    const row = this.db.prepare('select * from build_job_questions where account_id = ? and question_id = ?').get(partition, questionId);
    return row ? questionFrom(row) : null;
  }

  /** A job's questions, oldest first, optionally only the open ones. */
  questions(partition: Partition, jobId: string, onlyOpen = false): JobQuestion[] {
    return this.db.prepare(`select * from build_job_questions where account_id = ? and job_id = ?${onlyOpen ? " and status = 'open'" : ''} order by asked_at, question_id`)
      .all(partition, jobId).map(questionFrom);
  }

  answerQuestion(partition: Partition, questionId: string, answer: { reply: string | null; selections?: unknown | null }): boolean {
    const now = this.stamp();
    const result = this.db.prepare(`update build_job_questions set status = 'answered', reply = ?, selections_json = ?, answered_at = ?, updated_at = ? where account_id = ? and question_id = ? and status = 'open'`)
      .run(answer.reply, toJson(answer.selections), now, now, partition, questionId);
    return Number(result.changes) > 0;
  }

  /** Withdraws a job's open questions (cancel, finish, failure, the time limit, a relaunch); how many. */
  withdrawQuestions(partition: Partition, jobId: string): number {
    const result = this.db.prepare(`update build_job_questions set status = 'withdrawn', updated_at = ? where account_id = ? and job_id = ? and status = 'open'`).run(this.stamp(), partition, jobId);
    return Number(result.changes);
  }

  // Coding preferences

  /** Saves a level, and the allowed servers when given (else the saved ones stay), like CodingPreferenceService.save. */
  savePreference(partition: Partition, input: { scope: CodingScope; id: string; level: string; mcpServers?: McpServerRef[] | null; setBy?: string }): CodingPreference {
    const now = this.stamp();
    const servers = input.mcpServers ?? this.preference(partition, input.scope, input.id)?.mcpServers ?? [];
    this.db.prepare(`insert into build_coding_preferences (account_id, scope, id, level, mcp_servers_json, set_by, set_at, updated_at, deleted_at, pending_sync)
      values (?, ?, ?, ?, ?, ?, ?, ?, null, 1)
      on conflict(account_id, scope, id) do update set level = excluded.level, mcp_servers_json = excluded.mcp_servers_json, set_by = excluded.set_by, set_at = excluded.set_at,
        updated_at = excluded.updated_at, deleted_at = null, pending_sync = 1`)
      .run(partition, input.scope, input.id, input.level, JSON.stringify(servers), input.setBy ?? partition, now, now);
    this.touched(partition);
    return this.preference(partition, input.scope, input.id)!;
  }

  preference(partition: Partition, scope: CodingScope, id: string): CodingPreference | null {
    const row = this.db.prepare('select * from build_coding_preferences where account_id = ? and scope = ? and id = ? and deleted_at is null').get(partition, scope, id);
    return row ? preferenceFrom(row) : null;
  }

  preferences(partition: Partition): CodingPreference[] {
    return this.db.prepare('select * from build_coding_preferences where account_id = ? and deleted_at is null order by set_at desc, scope, id').all(partition).map(preferenceFrom);
  }

  clearPreference(partition: Partition, scope: CodingScope, id: string): boolean {
    const now = this.stamp();
    const result = this.db.prepare('update build_coding_preferences set deleted_at = ?, updated_at = ?, pending_sync = 1 where account_id = ? and scope = ? and id = ? and deleted_at is null').run(now, now, partition, scope, id);
    if (Number(result.changes) > 0) this.touched(partition);
    return Number(result.changes) > 0;
  }

  /**
   * The level a run starts from and where it came from (CodingPreferenceService.resolve): the
   * chat's preference, else its project's; a Try it run (no chat) uses the agent's; else none.
   */
  resolvePreference(partition: Partition, query: { conversationId?: string | null; agentId?: string | null; testRun?: boolean }): {
    level: string | null; source: 'chat' | 'project' | 'agent' | 'none'; conversationId: string | null; projectId: string | null; agentId: string | null; mcpServers: McpServerRef[];
  } {
    if (query.testRun || !query.conversationId) {
      const agent = query.agentId ? this.preference(partition, 'agent', query.agentId) : null;
      return { level: agent?.level ?? null, source: agent ? 'agent' : 'none', conversationId: null, projectId: null, agentId: query.agentId ?? null, mcpServers: agent?.mcpServers ?? [] };
    }
    const projectId = this.conversation(partition, query.conversationId)?.projectId ?? null;
    const chat = this.preference(partition, 'chat', query.conversationId);
    const project = !chat && projectId ? this.preference(partition, 'project', projectId) : null;
    const found = chat ?? project;
    return {
      level: found?.level ?? null,
      source: chat ? 'chat' : project ? 'project' : 'none',
      conversationId: query.conversationId,
      projectId,
      agentId: null,
      mcpServers: found?.mcpServers ?? [],
    };
  }

  /** Takes a server out of every preference that allows it (a deleted local server). */
  removeServerFromPreferences(partition: Partition, ref: McpServerRef): void {
    const now = this.stamp();
    for (const preference of this.preferences(partition)) {
      if (!preference.mcpServers.some((s) => s.kind === ref.kind && s.id === ref.id)) continue;
      const kept = preference.mcpServers.filter((s) => !(s.kind === ref.kind && s.id === ref.id));
      this.db.prepare('update build_coding_preferences set mcp_servers_json = ?, updated_at = ?, pending_sync = 1 where account_id = ? and scope = ? and id = ?')
        .run(JSON.stringify(kept), now, partition, preference.scope, preference.id);
      this.touched(partition);
    }
  }

  // Coding agents' own connections (P-UA-57): only what the person changed

  /** The person's changes to the agents' connections in this partition; a connection without one is on, with the agent's own permissions. */
  agentConnectionChanges(partition: Partition): ConnectionChange[] {
    return this.db.prepare('select * from build_agent_connection_changes where account_id = ? order by connection_id').all(partition).map(connectionChangeFrom);
  }

  /** Turns a connection off for Unbiase runs, or on again; a row left with no change goes. */
  setAgentConnectionOff(partition: Partition, connectionId: string, off: boolean): ConnectionChange | null {
    return this.saveConnectionChange(partition, connectionId, (change) => ({ ...change, off }));
  }

  /** One tool's permission for Unbiase runs; null takes the edit back, to the agent's own. */
  setAgentConnectionPermission(partition: Partition, connectionId: string, tool: string, permission: ToolPermission | null): ConnectionChange | null {
    return this.saveConnectionChange(partition, connectionId, (change) => {
      const permissions = { ...change.permissions };
      if (permission) permissions[tool] = permission;
      else delete permissions[tool];
      return { ...change, permissions };
    });
  }

  private saveConnectionChange(partition: Partition, connectionId: string, edit: (change: ConnectionChange) => ConnectionChange): ConnectionChange | null {
    return this.transaction(() => {
      const row = this.db.prepare('select * from build_agent_connection_changes where account_id = ? and connection_id = ?').get(partition, connectionId);
      const next = edit(row ? connectionChangeFrom(row) : { connectionId, off: false, permissions: {}, updatedAt: '' });
      if (!next.off && !Object.keys(next.permissions).length) {
        this.db.prepare('delete from build_agent_connection_changes where account_id = ? and connection_id = ?').run(partition, connectionId);
        return null;
      }
      const now = this.stamp();
      this.db.prepare(`insert into build_agent_connection_changes (account_id, connection_id, off, permissions_json, updated_at) values (?, ?, ?, ?, ?)
        on conflict(account_id, connection_id) do update set off = excluded.off, permissions_json = excluded.permissions_json, updated_at = excluded.updated_at`)
        .run(partition, connectionId, next.off ? 1 : 0, JSON.stringify(next.permissions), now);
      return { ...next, updatedAt: now };
    });
  }

  // Local MCP servers

  createLocalServer(partition: Partition, input: NewLocalMcpServer): LocalMcpServer {
    const now = this.stamp();
    const id = input.id ?? this.newId();
    this.db.prepare(`insert into build_local_mcp_servers (id, account_id, name, command, args_json, secret_names_json, ask_before_agent_use, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, partition, shortName(input.name), input.command, JSON.stringify(input.args), JSON.stringify(input.secretNames), askColumn(input.askBeforeAgentUse), now, now);
    this.touched(partition);
    return this.localServer(partition, id)!;
  }

  localServer(partition: Partition, id: string): LocalMcpServer | null {
    const row = this.db.prepare('select * from build_local_mcp_servers where account_id = ? and id = ? and deleted_at is null').get(partition, id);
    return row ? serverFrom(row) : null;
  }

  /** Whether the partition has the Mac-run server, or had it: a removed one is this Mac's to say about until sync carries the removal. */
  knowsLocalServer(partition: Partition, id: string): boolean {
    return !!this.db.prepare('select 1 from build_local_mcp_servers where account_id = ? and id = ?').get(partition, id);
  }

  localServers(partition: Partition): LocalMcpServer[] {
    return this.db.prepare('select * from build_local_mcp_servers where account_id = ? and deleted_at is null order by created_at, id').all(partition).map(serverFrom);
  }

  /** Changes a server; a changed command or arguments may start a different program, so its tools are forgotten (LocalMcpServerService.change). */
  updateLocalServer(partition: Partition, id: string, input: Omit<NewLocalMcpServer, 'id'>): LocalMcpServer | null {
    const old = this.localServer(partition, id);
    if (!old) return null;
    const sameProgram = old.command === input.command && JSON.stringify(old.args) === JSON.stringify(input.args);
    this.db.prepare(`update build_local_mcp_servers set name = ?, command = ?, args_json = ?, secret_names_json = ?, tools_json = ?, tools_reported_at = ?,
      ask_before_agent_use = coalesce(?, ask_before_agent_use), updated_at = ?, pending_sync = 1
      where account_id = ? and id = ?`)
      .run(shortName(input.name), input.command, JSON.stringify(input.args), JSON.stringify(input.secretNames), sameProgram ? JSON.stringify(old.tools) : '[]', sameProgram ? old.toolsReportedAt : null,
        askColumn(input.askBeforeAgentUse), this.stamp(), partition, id);
    this.touched(partition);
    return this.localServer(partition, id);
  }

  /** Tombstones a server and takes it out of every preference that allowed it. */
  deleteLocalServer(partition: Partition, id: string): boolean {
    return this.transaction(() => {
      const now = this.stamp();
      const result = this.db.prepare('update build_local_mcp_servers set deleted_at = ?, updated_at = ?, pending_sync = 1 where account_id = ? and id = ? and deleted_at is null').run(now, now, partition, id);
      if (Number(result.changes) === 0) return false;
      this.removeServerFromPreferences(partition, { kind: 'local', id });
      this.touched(partition);
      return true;
    });
  }

  setLocalServerTools(partition: Partition, id: string, tools: LocalMcpTool[]): LocalMcpServer | null {
    const now = this.stamp();
    const result = this.db.prepare('update build_local_mcp_servers set tools_json = ?, tools_reported_at = ?, updated_at = ?, pending_sync = 1 where account_id = ? and id = ? and deleted_at is null')
      .run(JSON.stringify(tools), now, now, partition, id);
    if (Number(result.changes) > 0) this.touched(partition);
    return Number(result.changes) > 0 ? this.localServer(partition, id) : null;
  }

  // Connectors

  /** Puts a connector in, replacing the partition's one with that id whole: a reconnect, or one removed before. */
  putConnector(partition: Partition, input: NewConnector): StoredConnector {
    const now = this.stamp();
    this.db.prepare(`insert into build_connectors (id, account_id, kind, label, ref, credential_ref, headers_json, tools_json, operations_json, created_at, updated_at, deleted_at, pending_sync)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, 1)
      on conflict(account_id, id) do update set kind = excluded.kind, label = excluded.label, ref = excluded.ref, credential_ref = excluded.credential_ref,
        headers_json = excluded.headers_json, tools_json = excluded.tools_json, operations_json = excluded.operations_json,
        created_at = case when build_connectors.deleted_at is null then build_connectors.created_at else excluded.created_at end,
        updated_at = excluded.updated_at, deleted_at = null, pending_sync = 1`)
      .run(input.id, partition, input.kind, shortName(input.label), input.ref, input.credentialRef, JSON.stringify(input.headers ?? {}), JSON.stringify(input.tools ?? []),
        JSON.stringify(input.operations ?? []), now, now);
    this.touched(partition);
    return this.connector(partition, input.id)!;
  }

  connector(partition: Partition, id: string): StoredConnector | null {
    const row = this.db.prepare('select * from build_connectors where account_id = ? and id = ? and deleted_at is null').get(partition, id);
    return row ? connectorFrom(row) : null;
  }

  connectors(partition: Partition): StoredConnector[] {
    return this.db.prepare('select * from build_connectors where account_id = ? and deleted_at is null order by created_at, id').all(partition).map(connectorFrom);
  }

  /** The address of the partition's connector by that id, a removed one included, or null when the id is free. */
  connectorRefOf(partition: Partition, id: string): string | null {
    const row = this.db.prepare('select ref from build_connectors where account_id = ? and id = ?').get(partition, id);
    return row ? String(row.ref) : null;
  }

  /** Whether a live connector of the partition uses the key. */
  credentialRefInUse(partition: Partition, credentialRef: string): boolean {
    return !!this.db.prepare('select 1 from build_connectors where account_id = ? and credential_ref = ? and deleted_at is null limit 1').get(partition, credentialRef);
  }

  /** The ids of the partition's connectors the server has: live, pushed, not refused. */
  syncedConnectors(partition: Partition): string[] {
    return this.db.prepare('select id from build_connectors where account_id = ? and deleted_at is null and pending_sync = 0 and sync_refused is null order by id').all(partition).map((row) => String(row.id));
  }

  /** The cloud holds the key now, for every connector of the partition that uses it. */
  markKeyInCloud(partition: Partition, credentialRef: string): void {
    this.db.prepare('update build_connectors set in_cloud = 1 where account_id = ? and credential_ref = ?').run(partition, credentialRef);
  }

  /** A free id for a connector of these partitions, from the one taken: `_2`…`_99` for an MCP server's name, `-2`… for a spec's slug. */
  private freeConnectorId(partitions: Partition[], id: string, kind: string): string {
    const separator = kind === 'mcp' ? '_' : '-';
    const marks = partitions.map(() => '?').join(', ');
    const taken = this.db.prepare(`select 1 from build_connectors where account_id in (${marks}) and id = ?`);
    for (let suffix = 2; suffix <= 99; suffix++) {
      const candidate = `${id.slice(0, 60)}${separator}${suffix}`;
      if (kind === 'mcp' && !CONNECTOR_ID.test(candidate)) continue;
      if (!taken.get(...partitions, candidate)) return candidate;
    }
    return `${id.slice(0, 56)}${separator}${crypto.randomBytes(3).toString('hex')}`;
  }

  /** Every preference of the partition that allows a renamed connector names it by its new id; a preference's pending mark stays as it was. */
  private renameConnectorRefs(partition: Partition, map: Record<string, string>): void {
    if (!Object.keys(map).length) return;
    const update = this.db.prepare('update build_coding_preferences set mcp_servers_json = ? where account_id = ? and scope = ? and id = ?');
    for (const row of this.db.prepare('select scope, id, mcp_servers_json from build_coding_preferences where account_id = ?').all(partition)) {
      const servers = jsonList<McpServerRef>(row.mcp_servers_json);
      if (!servers.some((s) => s.kind === 'connector' && Object.prototype.hasOwnProperty.call(map, s.id))) continue;
      const renamed: McpServerRef[] = [];
      for (const server of servers) {
        const next = server.kind === 'connector' && Object.prototype.hasOwnProperty.call(map, server.id) ? { kind: server.kind, id: map[server.id] } : server;
        if (!renamed.some((s) => s.kind === next.kind && s.id === next.id)) renamed.push(next);
      }
      update.run(JSON.stringify(renamed), partition, row.scope as SQLInputValue, row.id as SQLInputValue);
    }
  }

  /**
   * The connectors `from` brings to `to` on an attach, settled before the rows move: one `to` has
   * under the same id with the same address is that connector, and the later change of the two
   * stays (in `to`'s row, which keeps whether the cloud has its key); one `to` removed and pushed
   * gives its id up; any other takes a free id, and `from`'s preferences follow it.
   */
  private settleConnectorIds(from: Partition, to: Partition): void {
    const renamed: Record<string, string> = {};
    for (const row of this.db.prepare('select * from build_connectors where account_id = ?').all(from)) {
      const id = String(row.id);
      const theirs = this.db.prepare('select * from build_connectors where account_id = ? and id = ?').get(to, id);
      if (!theirs) continue;
      if (theirs.deleted_at === null && String(theirs.ref).trim() === String(row.ref).trim()) {
        if (isAfter(String(row.updated_at), String(theirs.updated_at))) {
          const inCloud = String(theirs.credential_ref) === String(row.credential_ref) ? Number(theirs.in_cloud) : 0;
          this.db.prepare(`update build_connectors set kind = ?, label = ?, ref = ?, credential_ref = ?, headers_json = ?, tools_json = ?, operations_json = ?, updated_at = ?,
            pending_sync = 1, sync_refused = null, in_cloud = ? where account_id = ? and id = ?`)
            .run(row.kind, row.label, row.ref, row.credential_ref, row.headers_json, row.tools_json, row.operations_json, row.updated_at, inCloud, to, id);
        }
        this.db.prepare('delete from build_connectors where account_id = ? and id = ?').run(from, id);
        continue;
      }
      if (theirs.deleted_at !== null && Number(theirs.pending_sync) === 0) {
        this.db.prepare('delete from build_connectors where account_id = ? and id = ?').run(to, id);
        continue;
      }
      const free = this.freeConnectorId([from, to], id, String(row.kind));
      this.db.prepare('update build_connectors set id = ? where account_id = ? and id = ?').run(free, from, id);
      renamed[id] = free;
    }
    this.renameConnectorRefs(from, renamed);
  }

  /**
   * The server named these connectors otherwise (the push reply's connectorIds), all at once: each
   * row takes the server's id and every preference allowing it follows. A row the server's id names
   * here already is the same connector when it has the same address, and the pushed copy goes; one
   * with another address that hasn't gone up yet takes a free id and stays pending; any other is
   * what the server's id named before, and goes.
   */
  renameConnectors(partition: Partition, map: Record<string, string>): void {
    const entries = Object.entries(map).filter(([from, to]) => !!from && !!to && from !== to
      && !!this.db.prepare('select 1 from build_connectors where account_id = ? and id = ?').get(partition, from));
    if (!entries.length) return;
    const aside = (id: string) => `\u0000${id}`;
    const move = this.db.prepare('update build_connectors set id = ? where account_id = ? and id = ?');
    const drop = this.db.prepare('delete from build_connectors where account_id = ? and id = ?');
    for (const [from] of entries) move.run(aside(from), partition, from);
    const displaced: Record<string, string> = {};
    for (const [from, to] of entries) {
      const moving = this.db.prepare('select ref from build_connectors where account_id = ? and id = ?').get(partition, aside(from))!;
      const there = this.db.prepare('select ref, kind, deleted_at, pending_sync from build_connectors where account_id = ? and id = ?').get(partition, to);
      if (there && there.deleted_at === null && String(there.ref).trim() === String(moving.ref).trim()) {
        drop.run(partition, aside(from));
        continue;
      }
      if (there && there.deleted_at === null && Number(there.pending_sync) === 1) {
        displaced[to] = this.freeConnectorId([partition], to, String(there.kind));
        move.run(displaced[to], partition, to);
      } else if (there) {
        drop.run(partition, to);
      }
      move.run(to, partition, aside(from));
    }
    this.renameConnectorRefs(partition, { ...displaced, ...Object.fromEntries(entries) });
  }

  /** Tombstones a connector and takes it out of every preference that allowed it. */
  deleteConnector(partition: Partition, id: string): boolean {
    return this.transaction(() => {
      const now = this.stamp();
      const result = this.db.prepare('update build_connectors set deleted_at = ?, updated_at = ?, pending_sync = 1 where account_id = ? and id = ? and deleted_at is null').run(now, now, partition, id);
      if (Number(result.changes) === 0) return false;
      this.removeServerFromPreferences(partition, { kind: 'connector', id });
      this.touched(partition);
      return true;
    });
  }

  /** Keeps a call a job made to a connector from this Mac (the job record's mcpCalls), numbered from 1; null when the partition has no such job. */
  addJobMcpCall(partition: Partition, jobId: string, record: Record<string, unknown>): number | null {
    if (!this.job(partition, jobId)) return null;
    return this.transaction(() => {
      const last = this.db.prepare('select max(call) as n from build_job_mcp_calls where account_id = ? and job_id = ?').get(partition, jobId);
      const call = Number(last?.n ?? 0) + 1;
      this.db.prepare('insert into build_job_mcp_calls (job_id, call, account_id, record_json, created_at) values (?, ?, ?, ?, ?)')
        .run(jobId, call, partition, JSON.stringify({ ...record, call }), this.stamp());
      return call;
    });
  }

  jobMcpCalls(partition: Partition, jobId: string): unknown[] {
    return this.db.prepare('select record_json from build_job_mcp_calls where account_id = ? and job_id = ? order by call').all(partition, jobId).map((row) => json(row.record_json));
  }

  // Code agents

  /** Puts an agent in (a local one made here, or an account's cached by sync), replacing its definition whole (design rule 20). */
  putAgent(partition: Partition, input: { id?: string; spec: unknown; origin: StoredAgent['origin']; updatedAt?: string; pendingSync?: boolean }): StoredAgent {
    const now = this.stamp();
    const id = input.id ?? this.newId();
    const pending = (input.pendingSync ?? input.origin === 'local') ? 1 : 0;
    this.db.prepare(`insert into build_agents (id, account_id, spec_json, origin, created_at, updated_at, deleted_at, pending_sync) values (?, ?, ?, ?, ?, ?, null, ?)
      on conflict(id) do update set spec_json = excluded.spec_json, origin = excluded.origin, updated_at = excluded.updated_at, deleted_at = null, pending_sync = excluded.pending_sync`)
      .run(id, partition, JSON.stringify(input.spec), input.origin, now, input.updatedAt ?? now, pending);
    if (pending) this.touched(partition);
    return this.agent(partition, id)!;
  }

  agent(partition: Partition, id: string): StoredAgent | null {
    const row = this.db.prepare('select * from build_agents where account_id = ? and id = ? and deleted_at is null').get(partition, id);
    return row ? agentFrom(row) : null;
  }

  /** The partition's agents, the local ones first, each group most recently updated first. */
  agents(partition: Partition, origin?: StoredAgent['origin']): StoredAgent[] {
    const rows = origin
      ? this.db.prepare('select * from build_agents where account_id = ? and origin = ? and deleted_at is null order by updated_at desc, id').all(partition, origin)
      : this.db.prepare(`select * from build_agents where account_id = ? and deleted_at is null order by case origin when 'local' then 0 else 1 end, updated_at desc, id`).all(partition);
    return rows.map(agentFrom);
  }

  deleteAgent(partition: Partition, id: string): boolean {
    return this.transaction(() => {
      const now = this.stamp();
      const result = this.db.prepare('update build_agents set deleted_at = ?, updated_at = ?, pending_sync = 1 where account_id = ? and id = ? and deleted_at is null').run(now, now, partition, id);
      if (Number(result.changes) === 0) return false;
      this.db.prepare('delete from build_agent_drafts where account_id = ? and agent_id = ?').run(partition, id);
      this.db.prepare('update build_coding_preferences set deleted_at = ?, updated_at = ?, pending_sync = 1 where account_id = ? and scope = ? and id = ? and deleted_at is null').run(now, now, partition, 'agent', id);
      this.touched(partition);
      return true;
    });
  }

  saveDraft(partition: Partition, agentId: string, draft: unknown): void {
    this.db.prepare(`insert into build_agent_drafts (agent_id, account_id, draft_json, updated_at) values (?, ?, ?, ?)
      on conflict(account_id, agent_id) do update set draft_json = excluded.draft_json, updated_at = excluded.updated_at`)
      .run(agentId, partition, JSON.stringify(draft), this.stamp());
  }

  draft(partition: Partition, agentId: string): { draft: unknown; updatedAt: string } | null {
    const row = this.db.prepare('select * from build_agent_drafts where account_id = ? and agent_id = ?').get(partition, agentId);
    return row ? { draft: json(row.draft_json), updatedAt: String(row.updated_at) } : null;
  }

  deleteDraft(partition: Partition, agentId: string): boolean {
    return Number(this.db.prepare('delete from build_agent_drafts where account_id = ? and agent_id = ?').run(partition, agentId).changes) > 0;
  }

  /** Records the agent's next version; the number it got. */
  addVersion(partition: Partition, agentId: string, spec: unknown): number {
    return this.transaction(() => {
      if (!this.agent(partition, agentId)) throw new Error(`agent ${agentId} is not in partition ${partition}`);
      const version = Number(this.db.prepare('select coalesce(max(version), 0) + 1 as n from build_agent_versions where agent_id = ?').get(agentId)!.n);
      this.db.prepare('insert into build_agent_versions (agent_id, version, account_id, spec_json, created_at) values (?, ?, ?, ?, ?)').run(agentId, version, partition, JSON.stringify(spec), this.stamp());
      return version;
    });
  }

  versions(partition: Partition, agentId: string): AgentVersion[] {
    return this.db.prepare('select * from build_agent_versions where account_id = ? and agent_id = ? order by version').all(partition, agentId)
      .map((row) => ({ agentId: String(row.agent_id), version: Number(row.version), spec: json(row.spec_json), createdAt: String(row.created_at) }));
  }

  // Instructions and parts (design rules 27, 29, 37): made here as This Mac, or the account's cached by sync

  /**
   * Puts an instruction in, replacing it whole, and indexes the parts it holds (its followers
   * rows). A local one is marked for sync once it has a version; one with version 0 never is.
   */
  putInstruction(partition: Partition, input: NewItem): StoredInstruction {
    return this.putItem('instruction', partition, input);
  }

  instruction(partition: Partition, id: string): StoredInstruction | null {
    return this.item('instruction', partition, id);
  }

  /** The partition's live instructions, most recently updated first. */
  instructions(partition: Partition, origin?: StoredItem['origin']): StoredInstruction[] {
    return this.items('instruction', partition, origin);
  }

  /** Tombstones an instruction; its drafts and followers rows go, its versions stay. */
  deleteInstruction(partition: Partition, id: string): boolean {
    return this.deleteItem('instruction', partition, id);
  }

  saveInstructionDraft(partition: Partition, instructionId: string, draft: unknown): void {
    this.saveItemDraft('instruction', partition, instructionId, draft);
  }

  instructionDraft(partition: Partition, instructionId: string): { draft: unknown; updatedAt: string } | null {
    return this.itemDraft('instruction', partition, instructionId);
  }

  deleteInstructionDraft(partition: Partition, instructionId: string): boolean {
    return this.deleteItemDraft('instruction', partition, instructionId);
  }

  /** Records the instruction's next version, one past the last kept here; the number it got. */
  addInstructionVersion(partition: Partition, instructionId: string, record: unknown): number {
    return this.addItemVersion('instruction', partition, instructionId, record);
  }

  instructionVersions(partition: Partition, instructionId: string): ItemVersion[] {
    return this.itemVersions('instruction', partition, instructionId);
  }

  /** Keeps an instruction's version under its own number (a commit's, or the server's for a fetched one); false when that number is already kept. */
  keepInstructionVersion(partition: Partition, instructionId: string, version: number, record: unknown): boolean {
    return this.keepItemVersion('instruction', partition, instructionId, version, record);
  }

  /** Puts a part in, replacing it whole. A local one is marked for sync once it has a version; one with version 0 never is. */
  putPart(partition: Partition, input: NewItem): StoredPart {
    return this.putItem('part', partition, input);
  }

  part(partition: Partition, id: string): StoredPart | null {
    return this.item('part', partition, id);
  }

  /** The partition's live parts, most recently updated first. */
  parts(partition: Partition, origin?: StoredItem['origin']): StoredPart[] {
    return this.items('part', partition, origin);
  }

  /** Tombstones a part; its drafts go, its versions stay, and the instructions holding it keep their blocks. */
  deletePart(partition: Partition, id: string): boolean {
    return this.deleteItem('part', partition, id);
  }

  savePartDraft(partition: Partition, partId: string, draft: unknown): void {
    this.saveItemDraft('part', partition, partId, draft);
  }

  partDraft(partition: Partition, partId: string): { draft: unknown; updatedAt: string } | null {
    return this.itemDraft('part', partition, partId);
  }

  deletePartDraft(partition: Partition, partId: string): boolean {
    return this.deleteItemDraft('part', partition, partId);
  }

  /** Records the part's next version, one past the last kept here; the number it got. */
  addPartVersion(partition: Partition, partId: string, record: unknown): number {
    return this.addItemVersion('part', partition, partId, record);
  }

  partVersions(partition: Partition, partId: string): ItemVersion[] {
    return this.itemVersions('part', partition, partId);
  }

  /** Keeps a part's version under the number its commit gave it; false when that number is already kept. */
  keepPartVersion(partition: Partition, partId: string, version: number, record: unknown): boolean {
    return this.keepItemVersion('part', partition, partId, version, record);
  }

  /** The live instructions holding a part, oldest first (the order a re-render goes in, design rule 7), with how each follows it. */
  followersOf(partition: Partition, partId: string): PartFollower[] {
    return this.db.prepare(`select f.instruction_id, f.mode, f.pinned_version, i.name from build_part_followers f
      join build_instructions i on i.account_id = f.account_id and i.id = f.instruction_id
      where f.account_id = ? and f.part_id = ? and i.deleted_at is null order by i.created_at, i.id`).all(partition, partId)
      .map((row) => ({ instructionId: String(row.instruction_id), name: String(row.name), mode: String(row.mode) as PartFollower['mode'], pinnedVersion: num(row.pinned_version) }));
  }

  /** Notes that a conversation used an instruction, on its first turn with it; whether this was the first. */
  noteInstructionUse(partition: Partition, instructionId: string, conversationId: string): boolean {
    const result = this.db.prepare('insert or ignore into build_instruction_usage (account_id, instruction_id, conversation_id, first_used_at) values (?, ?, ?, ?)')
      .run(partition, instructionId, conversationId, this.stamp());
    return Number(result.changes) > 0;
  }

  /** The live conversations an instruction was used in, most recently first used first, with their titles. */
  instructionUses(partition: Partition, instructionId: string): InstructionUse[] {
    return this.db.prepare(`select u.conversation_id, u.first_used_at, c.title from build_instruction_usage u
      join build_conversations c on c.account_id = u.account_id and c.id = u.conversation_id
      where u.account_id = ? and u.instruction_id = ? and c.deleted_at is null order by u.first_used_at desc, u.conversation_id`).all(partition, instructionId)
      .map((row) => ({ conversationId: String(row.conversation_id), title: str(row.title), firstUsedAt: String(row.first_used_at) }));
  }

  /** Per instruction, how many live conversations used it and when one last did (the list's usageCount and lastUsedAt). */
  instructionUsageTotals(partition: Partition): Map<string, { count: number; lastUsedAt: string }> {
    const rows = this.db.prepare(`select u.instruction_id, count(*) as n, max(u.first_used_at) as last from build_instruction_usage u
      join build_conversations c on c.account_id = u.account_id and c.id = u.conversation_id
      where u.account_id = ? and c.deleted_at is null group by u.instruction_id`).all(partition);
    return new Map(rows.map((row) => [String(row.instruction_id), { count: Number(row.n), lastUsedAt: String(row.last) }]));
  }

  /** The instructions most recently used in a new conversation, most recent first (InstructionRepository.getRecentlyUsedInstructionIds). */
  recentInstructionIds(partition: Partition, limit: number): string[] {
    return this.db.prepare(`select instruction_id, max(first_used_at) as last from build_instruction_usage where account_id = ?
      group by instruction_id order by last desc, instruction_id limit ?`).all(partition, Math.max(1, limit)).map((row) => String(row.instruction_id));
  }

  private putItem(kind: ItemKind, partition: Partition, input: NewItem): StoredItem {
    const { items } = ITEM_TABLES[kind];
    return this.transaction(() => {
      const now = this.stamp();
      const id = input.id ?? this.newId();
      const given = input.version ?? fieldOf(input.snapshot, 'version', 'number') ?? 0;
      const version = Number.isInteger(given) && given > 0 ? given : 0;
      const pending = version > 0 && (input.pendingSync ?? input.origin === 'local') ? 1 : 0;
      const name = input.name ?? fieldOf(input.snapshot, 'name', 'string') ?? '';
      const role = input.role ?? fieldOf(input.snapshot, 'role', 'string') ?? 'OWNER';
      this.db.prepare(`insert into ${items} (id, account_id, name, snapshot_json, origin, role, version, created_at, updated_at, deleted_at, pending_sync)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?)
        on conflict(account_id, id) do update set name = excluded.name, snapshot_json = excluded.snapshot_json, origin = excluded.origin, role = excluded.role,
          version = excluded.version, updated_at = excluded.updated_at, deleted_at = null, pending_sync = excluded.pending_sync`)
        .run(id, partition, name, JSON.stringify(input.snapshot ?? null), input.origin, role, version, now, input.updatedAt ?? now, pending);
      if (kind === 'instruction') this.indexFollowers(partition, id, input.snapshot, now);
      if (pending) this.touched(partition);
      return this.item(kind, partition, id)!;
    });
  }

  /** The instruction's followers rows, from the part blocks of what was just put (the server's Followers index). */
  private indexFollowers(partition: Partition, instructionId: string, snapshot: unknown, now: string): void {
    this.db.prepare('delete from build_part_followers where account_id = ? and instruction_id = ?').run(partition, instructionId);
    const insert = this.db.prepare('insert into build_part_followers (account_id, part_id, instruction_id, mode, pinned_version, updated_at) values (?, ?, ?, ?, ?, ?)');
    for (const block of partBlocksOf(snapshot)) insert.run(partition, block.partId, instructionId, block.mode, block.pinnedVersion, now);
  }

  private item(kind: ItemKind, partition: Partition, id: string): StoredItem | null {
    const row = this.db.prepare(`select * from ${ITEM_TABLES[kind].items} where account_id = ? and id = ? and deleted_at is null`).get(partition, id);
    return row ? itemFrom(row) : null;
  }

  private items(kind: ItemKind, partition: Partition, origin?: StoredItem['origin']): StoredItem[] {
    const { items } = ITEM_TABLES[kind];
    const rows = origin
      ? this.db.prepare(`select * from ${items} where account_id = ? and origin = ? and deleted_at is null order by updated_at desc, id`).all(partition, origin)
      : this.db.prepare(`select * from ${items} where account_id = ? and deleted_at is null order by updated_at desc, id`).all(partition);
    return rows.map(itemFrom);
  }

  private deleteItem(kind: ItemKind, partition: Partition, id: string): boolean {
    return this.transaction(() => {
      const existing = this.item(kind, partition, id);
      if (!existing) return false;
      const now = this.stamp();
      this.db.prepare(`update ${ITEM_TABLES[kind].items} set deleted_at = ?, updated_at = ?, pending_sync = (version > 0) where account_id = ? and id = ?`).run(now, now, partition, id);
      this.forgetItemWork(kind, partition, id);
      if (existing.version > 0) this.touched(partition);
      return true;
    });
  }

  /** What a deleted item leaves no use for: its drafts, and an instruction's followers rows. */
  private forgetItemWork(kind: ItemKind, partition: Partition, id: string): void {
    const { drafts, idColumn } = ITEM_TABLES[kind];
    this.db.prepare(`delete from ${drafts} where account_id = ? and ${idColumn} = ?`).run(partition, id);
    if (kind === 'instruction') this.db.prepare('delete from build_part_followers where account_id = ? and instruction_id = ?').run(partition, id);
  }

  private saveItemDraft(kind: ItemKind, partition: Partition, id: string, draft: unknown): void {
    const { drafts, idColumn } = ITEM_TABLES[kind];
    this.db.prepare(`insert into ${drafts} (${idColumn}, account_id, draft_json, updated_at) values (?, ?, ?, ?)
      on conflict(account_id, ${idColumn}) do update set draft_json = excluded.draft_json, updated_at = excluded.updated_at`)
      .run(id, partition, JSON.stringify(draft), this.stamp());
  }

  private itemDraft(kind: ItemKind, partition: Partition, id: string): { draft: unknown; updatedAt: string } | null {
    const { drafts, idColumn } = ITEM_TABLES[kind];
    const row = this.db.prepare(`select * from ${drafts} where account_id = ? and ${idColumn} = ?`).get(partition, id);
    return row ? { draft: json(row.draft_json), updatedAt: String(row.updated_at) } : null;
  }

  private deleteItemDraft(kind: ItemKind, partition: Partition, id: string): boolean {
    const { drafts, idColumn } = ITEM_TABLES[kind];
    return Number(this.db.prepare(`delete from ${drafts} where account_id = ? and ${idColumn} = ?`).run(partition, id).changes) > 0;
  }

  private addItemVersion(kind: ItemKind, partition: Partition, id: string, record: unknown): number {
    const { versions, idColumn } = ITEM_TABLES[kind];
    return this.transaction(() => {
      if (!this.item(kind, partition, id)) throw new Error(`${kind} ${id} is not in partition ${partition}`);
      const version = Number(this.db.prepare(`select coalesce(max(version), 0) + 1 as n from ${versions} where account_id = ? and ${idColumn} = ?`).get(partition, id)!.n);
      this.db.prepare(`insert into ${versions} (${idColumn}, version, account_id, record_json, created_at) values (?, ?, ?, ?, ?)`).run(id, version, partition, JSON.stringify(record), this.stamp());
      return version;
    });
  }

  /**
   * After a sync the server's numbering is the truth: commits this Mac made offline went up as one
   * IMPORTED version, so the history kept here under higher numbers goes, and the server's latest
   * stands under its own number (this Mac's own record of it is kept when it holds the same content).
   * The next commit here then takes the number after the server's. An item with no history here is
   * left as it is.
   */
  private takeServerNumbering(kind: ItemKind, partition: Partition, id: string, version: unknown, snapshot: unknown): void {
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || !snapshot || typeof snapshot !== 'object') return;
    const { versions, idColumn } = ITEM_TABLES[kind];
    if (!this.db.prepare(`select 1 from ${versions} where account_id = ? and ${idColumn} = ? limit 1`).get(partition, id)) return;
    const s = snapshot as Record<string, unknown>;
    const content = kind === 'part'
      ? { name: s.name, text: s.text }
      : { name: s.name, instruction: s.instruction, blocks: s.blocks, frozen: s.frozen ?? {} };
    const same = (record: unknown) => {
      const kept = (record as { snapshot?: Record<string, unknown> } | null)?.snapshot;
      if (!kept) return false;
      return kind === 'part' ? kept.name === s.name && kept.text === s.text : kept.name === s.name && JSON.stringify(kept.blocks ?? null) === JSON.stringify(s.blocks ?? null);
    };
    this.withRelease(partition, () => {
      this.db.prepare(`delete from ${versions} where account_id = ? and ${idColumn} = ? and version > ?`).run(partition, id, version);
      const kept = this.db.prepare(`select record_json from ${versions} where account_id = ? and ${idColumn} = ? and version = ?`).get(partition, id, version);
      if (kept && same(json(kept.record_json))) return;
      if (kept) this.db.prepare(`delete from ${versions} where account_id = ? and ${idColumn} = ? and version = ?`).run(partition, id, version);
      this.keepItemVersion(kind, partition, id, version, { snapshot: content, reason: 'IMPORTED', message: null, details: {}, authorId: '', authorName: null });
    });
  }

  private keepItemVersion(kind: ItemKind, partition: Partition, id: string, version: number, record: unknown): boolean {
    const { versions, idColumn } = ITEM_TABLES[kind];
    if (!this.item(kind, partition, id) || !Number.isInteger(version) || version < 1) return false;
    const result = this.db.prepare(`insert or ignore into ${versions} (${idColumn}, version, account_id, record_json, created_at) values (?, ?, ?, ?, ?)`)
      .run(id, version, partition, JSON.stringify(record), this.stamp());
    return Number(result.changes) > 0;
  }

  private itemVersions(kind: ItemKind, partition: Partition, id: string): ItemVersion[] {
    const { versions, idColumn } = ITEM_TABLES[kind];
    return this.db.prepare(`select * from ${versions} where account_id = ? and ${idColumn} = ? order by version`).all(partition, id)
      .map((row) => ({ itemId: String(row[idColumn]), version: Number(row.version), record: json(row.record_json), createdAt: String(row.created_at) }));
  }

  // Sync

  syncState(partition: Partition): SyncState | null {
    const row = this.db.prepare('select * from build_sync_state where account_id = ?').get(partition);
    return row ? syncStateFrom(row) : null;
  }

  setSyncState(partition: Partition, patch: Partial<Pick<SyncState, 'cursor' | 'lastPushAt' | 'lastPullAt' | 'lastError' | 'settingsHash'>>): SyncState {
    const current = this.syncState(partition);
    const next = { cursor: null, lastPushAt: null, lastPullAt: null, lastError: null, settingsHash: null, ...current, ...patch };
    this.db.prepare(`insert into build_sync_state (account_id, cursor, last_push_at, last_pull_at, last_error, settings_hash, updated_at) values (?, ?, ?, ?, ?, ?, ?)
      on conflict(account_id) do update set cursor = excluded.cursor, last_push_at = excluded.last_push_at, last_pull_at = excluded.last_pull_at, last_error = excluded.last_error,
        settings_hash = excluded.settings_hash, updated_at = excluded.updated_at`)
      .run(partition, next.cursor, next.lastPushAt, next.lastPullAt, next.lastError, next.settingsHash, this.stamp());
    return this.syncState(partition)!;
  }

  /** The keys of every row the partition has changed since its last push, per table, in push order. */
  pendingChanges(partition: Partition): Record<SyncedTable, Record<string, string | number>[]> {
    const out = {} as Record<SyncedTable, Record<string, string | number>[]>;
    for (const table of Object.keys(SYNCED_TABLES) as SyncedTable[]) {
      const keys = SYNCED_TABLES[table];
      out[table] = this.db.prepare(`select ${keys.join(', ')} from ${table} where account_id = ? and pending_sync = 1 order by ${keys.join(', ')}`).all(partition)
        .map((row) => Object.fromEntries(keys.map((key) => [key, row[key] as string | number])));
    }
    return out;
  }

  /** How many rows the partition still has to push, in every synced table or in the ones given. */
  pendingCount(partition: Partition, tables: readonly SyncedTable[] = Object.keys(SYNCED_TABLES) as SyncedTable[]): number {
    let total = 0;
    for (const table of tables) total += Number(this.db.prepare(`select count(*) as n from ${table} where account_id = ? and pending_sync = 1`).get(partition)!.n);
    return total;
  }

  /** How much a partition holds: its live conversations, messages, agents (and the local ones among them), jobs, instructions and parts. */
  counts(partition: Partition): PartitionCounts {
    const count = (sql: string) => Number(this.db.prepare(sql).get(partition)!.n);
    return {
      conversations: count('select count(*) as n from build_conversations where account_id = ? and deleted_at is null'),
      projects: count('select count(*) as n from build_projects where account_id = ? and deleted_at is null'),
      messages: count('select count(*) as n from build_messages where account_id = ?'),
      agents: count('select count(*) as n from build_agents where account_id = ? and deleted_at is null'),
      localAgents: count(`select count(*) as n from build_agents where account_id = ? and deleted_at is null and origin = 'local'`),
      jobs: count('select count(*) as n from build_jobs where account_id = ?'),
      instructions: count('select count(*) as n from build_instructions where account_id = ? and deleted_at is null'),
      parts: count('select count(*) as n from build_parts where account_id = ? and deleted_at is null'),
      connectors: count('select count(*) as n from build_connectors where account_id = ? and deleted_at is null')
        + count('select count(*) as n from build_local_mcp_servers where account_id = ? and deleted_at is null'),
    };
  }

  // Pending rows, whole, for the sync engine's push (in the server's order: parts, instructions, agents, projects, conversations, messages, jobs)

  /** Pending parts, tombstoned ones included; never one without a version. */
  pendingParts(partition: Partition): StoredPart[] {
    return this.db.prepare('select * from build_parts where account_id = ? and pending_sync = 1 and version > 0 order by updated_at, id').all(partition).map(itemFrom);
  }

  /** Pending instructions, tombstoned ones included; never one without a version. */
  pendingInstructions(partition: Partition): StoredInstruction[] {
    return this.db.prepare('select * from build_instructions where account_id = ? and pending_sync = 1 and version > 0 order by updated_at, id').all(partition).map(itemFrom);
  }

  pendingAgents(partition: Partition): StoredAgent[] {
    return this.db.prepare('select * from build_agents where account_id = ? and pending_sync = 1 order by updated_at, id').all(partition).map(agentFrom);
  }

  /** Pending projects, tombstoned ones included. */
  pendingProjects(partition: Partition): Project[] {
    return this.db.prepare('select * from build_projects where account_id = ? and pending_sync = 1 order by updated_at, id').all(partition).map(projectFrom);
  }

  /** Pending conversations, tombstoned ones included. */
  pendingConversations(partition: Partition): Conversation[] {
    return this.db.prepare('select * from build_conversations where account_id = ? and pending_sync = 1 order by updated_at, id').all(partition).map(conversationFrom);
  }

  /** Pending remote connectors, removed ones included. */
  pendingConnectors(partition: Partition): (StoredConnector & { deletedAt: string | null })[] {
    return this.db.prepare('select * from build_connectors where account_id = ? and pending_sync = 1 order by updated_at, id').all(partition)
      .map((row) => ({ ...connectorFrom(row), deletedAt: str(row.deleted_at) }));
  }

  /** Pending Mac-run servers, removed ones included. */
  pendingLocalServers(partition: Partition): (LocalMcpServer & { deletedAt: string | null })[] {
    return this.db.prepare('select * from build_local_mcp_servers where account_id = ? and pending_sync = 1 order by updated_at, id').all(partition)
      .map((row) => ({ ...serverFrom(row), deletedAt: str(row.deleted_at) }));
  }

  /** Pending coding preferences, cleared ones included. */
  pendingPreferences(partition: Partition): (CodingPreference & { deletedAt: string | null })[] {
    return this.db.prepare('select * from build_coding_preferences where account_id = ? and pending_sync = 1 order by updated_at, scope, id').all(partition)
      .map((row) => ({ ...preferenceFrom(row), deletedAt: str(row.deleted_at) }));
  }

  /** Pending messages, each conversation's in sequence so a message follows the one it answers. */
  pendingMessages(partition: Partition, limit = 500): Message[] {
    return this.db.prepare('select * from build_messages where account_id = ? and pending_sync = 1 order by conversation_id, sequence limit ?').all(partition, limit).map(messageFrom);
  }

  /** The jobs with anything pending: their record, an event or a diff chunk. */
  pendingJobIds(partition: Partition): string[] {
    return this.db.prepare(`select id from build_jobs where account_id = ? and pending_sync = 1
      union select job_id from build_job_events where account_id = ? and pending_sync = 1
      union select job_id from build_job_diffs where account_id = ? and pending_sync = 1
      order by 1`).all(partition, partition, partition).map((row) => String(row.id));
  }

  pendingJobEvents(partition: Partition, jobId: string): JobEvent[] {
    return this.db.prepare('select * from build_job_events where account_id = ? and job_id = ? and pending_sync = 1 order by seq').all(partition, jobId)
      .map((row) => ({ jobId: String(row.job_id), seq: Number(row.seq), event: json(row.event_json), createdAt: String(row.created_at) }));
  }

  pendingJobDiffChunks(partition: Partition, jobId: string): { chunk: number; text: string }[] {
    return this.db.prepare('select chunk, text from build_job_diffs where account_id = ? and job_id = ? and pending_sync = 1 order by chunk').all(partition, jobId)
      .map((row) => ({ chunk: Number(row.chunk), text: String(row.text) }));
  }

  /** The server wants the job's events again from this sequence number (DESKTOP_EVENTS_GAP). */
  markJobEventsPending(partition: Partition, jobId: string, fromSeq: number): void {
    this.db.prepare('update build_job_events set pending_sync = 1 where account_id = ? and job_id = ? and seq >= ?').run(partition, jobId, fromSeq);
  }

  /**
   * The server took a push: in one transaction the pushed rows' marks are cleared, the settings rows
   * it refused are kept here as refused, the parts, instructions and agents it gave server ids are
   * rewritten everywhere they are named (in that order), then the connectors it named otherwise,
   * the timestamps it clamped are taken, and the sync state records the push and its cursor.
   */
  markPushed(partition: Partition, pushed: PushedKey[], reply: IdMaps & {
    connectorIds?: Record<string, string>;
    refused?: (PushedKey & { code: string })[];
    clamped?: { table: string; id: string; updatedAt: string; snapshot?: unknown }[];
    cursor?: string | null;
  }): void {
    this.transaction(() => {
      const byTable = new Map<SyncedTable, Record<string, string | number>[]>();
      for (const { table, key } of pushed) byTable.set(table, [...(byTable.get(table) ?? []), key]);
      for (const [table, keys] of byTable) this.clearPending(partition, table, keys);
      for (const { table, key, code } of reply.refused ?? []) {
        if (!(SETTINGS_TABLES as readonly string[]).includes(table)) continue;
        const columns = SYNCED_TABLES[table];
        this.db.prepare(`update ${table} set pending_sync = 0, sync_refused = ? where account_id = ? and ${columns.map((c) => `${c} = ?`).join(' and ')}`).run(code, partition, ...columns.map((c) => key[c]));
      }
      for (const kind of ID_MAPPED_KINDS) {
        const map = reply[ID_MAP_REPLY_KEYS[kind]];
        if (map) this.rewriteIds(partition, kind, map);
      }
      if (reply.connectorIds) this.renameConnectors(partition, reply.connectorIds);
      const maps: Record<string, Record<string, string> | undefined> = { parts: reply.partIds, instructions: reply.instructionIds, agents: reply.agentIds, connectors: reply.connectorIds };
      for (const clamp of reply.clamped ?? []) {
        const map = Object.prototype.hasOwnProperty.call(maps, clamp.table) ? maps[clamp.table] : undefined;
        const id = map && Object.prototype.hasOwnProperty.call(map, clamp.id) ? map[clamp.id] : clamp.id;
        this.applyClamped(partition, clamp.table, id, clamp.updatedAt, clamp.snapshot);
      }
      this.setSyncState(partition, { lastPushAt: this.stamp(), ...(reply.cursor !== undefined && { cursor: reply.cursor }) });
    });
  }

  /**
   * The server named these items by other ids (design rule 33), atomically: each row and the copy
   * of its id in its JSON, its own rows (drafts, versions; an agent's preference; an instruction's
   * followers rows), every column that names it (an agent's conversations and jobs; an
   * instruction's messages and jobs; a part's followers rows) and every JSON document that names it
   * inside (a part's blocks in instructions, their drafts and versions) take the server's id. An
   * item the server id already names here (pulled earlier) wins over the local copy, whose own rows go.
   */
  rewriteIds(partition: Partition, kind: IdKind, map: Record<string, string>): void {
    const places = ID_PLACES[kind];
    const narrowed = (column: IdColumn) => (column.where ? ` and ${column.where}` : '');
    this.withRelease(partition, () => {
      for (const [from, to] of Object.entries(map)) {
        if (!from || !to || from === to) continue;
        const exists = !!this.db.prepare(`select 1 from ${places.table} where account_id = ? and id = ?`).get(partition, to);
        if (exists) {
          this.db.prepare(`delete from ${places.table} where account_id = ? and id = ?`).run(partition, from);
          for (const owned of places.owned) this.db.prepare(`delete from ${owned.table} where account_id = ? and ${owned.column} = ?${narrowed(owned)}`).run(partition, from);
        } else {
          const { column, path } = places.self;
          this.db.prepare(`update ${places.table} set id = ?, ${column} = json_set(${column}, '${path}', ?), pending_sync = 0 where account_id = ? and id = ?`).run(to, to, partition, from);
          for (const owned of places.owned) this.db.prepare(`update ${owned.table} set ${owned.column} = ? where account_id = ? and ${owned.column} = ?${narrowed(owned)}`).run(to, partition, from);
        }
        for (const ref of places.references) this.db.prepare(`update or replace ${ref.table} set ${ref.column} = ? where account_id = ? and ${ref.column} = ?${narrowed(ref)}`).run(to, partition, from);
        for (const place of places.embedded) {
          const update = this.db.prepare(`update ${place.table} set ${place.column} = ? where rowid = ?`);
          for (const row of this.db.prepare(`select rowid as rid, ${place.column} as doc from ${place.table} where account_id = ? and instr(${place.column}, ?) > 0`).all(partition, from)) {
            const doc = json(row.doc);
            if (doc !== null && place.rename(doc, from, to)) update.run(JSON.stringify(doc), row.rid as SQLInputValue);
          }
        }
      }
    });
  }

  /**
   * The server refused a tombstone (the item is someone else's, or a part someone else's instruction
   * places): the account still has it, so this Mac does too. The row is live again and not pending;
   * an instruction's followers rows come back with it.
   */
  restoreDeleted(partition: Partition, kind: 'part' | 'instruction', id: string): boolean {
    const { items } = ITEM_TABLES[kind];
    const row = this.db.prepare(`select * from ${items} where account_id = ? and id = ? and deleted_at is not null`).get(partition, id);
    if (!row) return false;
    const item = itemFrom(row);
    this.putItem(kind, partition, { id, name: item.name, snapshot: item.snapshot, origin: item.origin, role: item.role, version: item.version, updatedAt: item.updatedAt, pendingSync: false });
    return true;
  }

  /**
   * The server took a row with a value of its own: its `updatedAt` (a clock too far ahead), and for
   * a part or an instruction the snapshot it kept (a part block pinned past the part's latest is
   * pinned to the latest). The row takes the server's and isn't pending any more.
   */
  applyClamped(partition: Partition, table: string, id: string, updatedAt: string, snapshot?: unknown): void {
    const target = syncTableOf(table);
    if (!target || target === 'build_messages') return;
    if (target === 'build_coding_preferences') {
      const key = syncKeyOf(target, id);
      if (key) this.db.prepare('update build_coding_preferences set updated_at = ? where account_id = ? and scope = ? and id = ?').run(updatedAt, partition, key.scope, key.id);
      return;
    }
    const kind = target === 'build_parts' ? 'part' : target === 'build_instructions' ? 'instruction' : null;
    if (kind && (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot))) {
      // The server kept a value of its own, as the version it made in this push (in the same millisecond at the earliest): the next pull must win.
      const at = Date.parse(updatedAt);
      const before = Number.isFinite(at) ? new Date(at - 1).toISOString() : updatedAt;
      this.db.prepare(`update ${target} set updated_at = ? where account_id = ? and id = ?`).run(before, partition, id);
      return;
    }
    if (!kind || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      this.db.prepare(`update ${target} set updated_at = ? where account_id = ? and id = ?`).run(updatedAt, partition, id);
      return;
    }
    const row = this.db.prepare(`select * from ${target} where account_id = ? and id = ? and deleted_at is null`).get(partition, id);
    if (!row) return;
    const current = itemFrom(row);
    const kept = snapshot as Record<string, unknown>;
    const fields = kind === 'part' ? ['name', 'text'] : ['name', 'instruction', 'blocks', 'frozen'];
    const merged = { ...(current.snapshot && typeof current.snapshot === 'object' ? current.snapshot as Record<string, unknown> : {}), ...Object.fromEntries(fields.filter((f) => kept[f] !== undefined).map((f) => [f, kept[f]])) };
    this.putItem(kind, partition, {
      id, name: typeof kept.name === 'string' ? kept.name : current.name, snapshot: merged, origin: current.origin, role: current.role, version: current.version, updatedAt, pendingSync: false,
    });
  }

  /**
   * One page of the server's pull, applied with the server's own rules in one transaction:
   * last writer wins by `updatedAt` on conversations, pins, projects, agents, parts and
   * instructions (a local row at least as new stays, pending or not; a locally deleted one ignores
   * the edit), messages are insert-only, tombstones win over edits. Nothing written here is marked
   * pending: it came from the server. A conversation from any client but this Mac's is
   * `origin: 'server'`; a part or instruction is `origin: 'account'`, with the role the server
   * gave it, else VIEW.
   */
  applyPull(partition: Partition, batch: PullBatch): PullApplied {
    return this.transaction(() => {
      const applied: PullApplied = { conversations: 0, messages: 0, projects: 0, pins: 0, tombstones: 0, agents: 0, parts: 0, instructions: 0 };
      for (const [kind, rows, count] of [['part', batch.parts, 'parts'], ['instruction', batch.instructions, 'instructions']] as const) {
        for (const pulled of rows ?? []) {
          if (!pulled || typeof pulled.id !== 'string' || !pulled.id || typeof pulled.updatedAt !== 'string') continue;
          // A lost push reply leaves the item here under the Mac's id: it takes the server's before anything is compared.
          if (typeof pulled.clientId === 'string' && pulled.clientId && pulled.clientId !== pulled.id
            && this.db.prepare(`select 1 from ${ITEM_TABLES[kind].items} where account_id = ? and id = ?`).get(partition, pulled.clientId)) {
            this.rewriteIds(partition, kind, { [pulled.clientId]: pulled.id });
          }
          const local = this.db.prepare(`select updated_at, deleted_at from ${ITEM_TABLES[kind].items} where account_id = ? and id = ?`).get(partition, pulled.id);
          if (local && (!isAfter(pulled.updatedAt, String(local.updated_at)) || local.deleted_at)) continue;
          const role = pulled.role ?? fieldOf(pulled.snapshot, 'role', 'string') ?? PULLED_ROLE_DEFAULT;
          const meta = Object.fromEntries(PULLED_META.filter((key) => pulled[key] !== undefined).map((key) => [key, pulled[key]]));
          const snapshot = pulled.snapshot && typeof pulled.snapshot === 'object' && !Array.isArray(pulled.snapshot) ? { ...pulled.snapshot, id: pulled.id, ...meta, role } : pulled.snapshot;
          this.putItem(kind, partition, { id: pulled.id, snapshot, name: pulled.name, version: pulled.version, origin: 'account', updatedAt: pulled.updatedAt, pendingSync: false, role });
          this.takeServerNumbering(kind, partition, pulled.id, pulled.version, snapshot);
          applied[count]++;
        }
      }
      for (const agent of batch.agents ?? []) {
        const local = this.db.prepare('select updated_at, deleted_at from build_agents where account_id = ? and id = ?').get(partition, agent.id);
        if (local && (!isAfter(agent.updatedAt, String(local.updated_at)) || local.deleted_at)) continue;
        this.putAgent(partition, { id: agent.id, spec: agent.spec, origin: 'account', updatedAt: agent.updatedAt, pendingSync: false });
        applied.agents++;
      }
      for (const project of batch.projects ?? []) {
        const local = this.db.prepare('select updated_at, deleted_at from build_projects where account_id = ? and id = ?').get(partition, project.id);
        if (local?.deleted_at) continue;
        if (!local) {
          this.db.prepare('insert or ignore into build_projects (id, account_id, name, created_at, updated_at, pending_sync) values (?, ?, ?, ?, ?, 0)').run(project.id, partition, project.name, project.createdAt, project.updatedAt);
        } else if (isAfter(project.updatedAt, String(local.updated_at))) {
          this.db.prepare('update build_projects set name = ?, updated_at = ?, pending_sync = 0 where account_id = ? and id = ?').run(project.name, project.updatedAt, partition, project.id);
        } else continue;
        applied.projects++;
      }
      for (const c of batch.conversations ?? []) {
        const local = this.db.prepare('select updated_at, deleted_at from build_conversations where account_id = ? and id = ?').get(partition, c.id);
        if (local?.deleted_at) continue;
        const origin = c.client === MAC_CLIENT ? 'mac' : 'server';
        if (!local) {
          this.db.prepare(`insert or ignore into build_conversations (id, account_id, title, project_id, pinned_at, last_read_at, last_reply_at, agent_id, origin, parent_conversation_id, created_at, updated_at, pending_sync)
            values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`)
            .run(c.id, partition, c.title ?? null, c.projectId ?? null, c.pinnedAt ?? null, c.lastReadAt ?? null, c.lastReplyAt ?? null, c.agentId ?? null, origin, c.parentConversationId ?? null, c.createdAt, c.updatedAt);
        } else if (isAfter(c.updatedAt, String(local.updated_at))) {
          this.db.prepare(`update build_conversations set title = ?, project_id = ?, pinned_at = ?, last_read_at = ?, last_reply_at = ?, agent_id = ?, parent_conversation_id = ?, updated_at = ?, pending_sync = 0
            where account_id = ? and id = ?`)
            .run(c.title ?? null, c.projectId ?? null, c.pinnedAt ?? null, c.lastReadAt ?? null, c.lastReplyAt ?? null, c.agentId ?? null, c.parentConversationId ?? null, c.updatedAt, partition, c.id);
        } else continue;
        applied.conversations++;
      }
      for (const pin of batch.pins ?? []) {
        const local = this.db.prepare('select updated_at, pinned_at from build_conversations where account_id = ? and id = ? and deleted_at is null').get(partition, pin.id);
        if (!local || !isAfter(pin.updatedAt, String(local.updated_at)) || str(local.pinned_at) === (pin.pinnedAt ?? null)) continue;
        this.db.prepare('update build_conversations set pinned_at = ? where account_id = ? and id = ?').run(pin.pinnedAt ?? null, partition, pin.id);
        applied.pins++;
      }
      const insertMessage = this.db.prepare(`insert or ignore into build_messages (id, account_id, conversation_id, role, content, previous_message_id, sequence, activity_json, ai_vendor, model,
          instruction_id, instruction_version, created_at, pending_sync)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`);
      for (const m of batch.messages ?? []) {
        const sequence = m.sequence ?? Number(this.db.prepare('select coalesce(max(sequence), 0) + 1 as n from build_messages where conversation_id = ?').get(m.conversationId)!.n);
        const config = m.aiConfig?.[0];
        const instructionVersion = m.instructionVersion === null || m.instructionVersion === undefined ? null : String(m.instructionVersion);
        const result = insertMessage.run(m.id, partition, m.conversationId, m.role, m.text, m.previousMessageId ?? null, sequence, m.activityJson ?? null, config?.aiVendor ?? null, config?.model ?? null,
          m.instructionId || null, instructionVersion, m.createdAt);
        applied.messages += Number(result.changes);
        if (Number(result.changes)) this.wrote(this.message(partition, m.id));
      }
      for (const tombstone of batch.tombstones ?? []) {
        const table = TOMBSTONE_TABLES.get(tombstone.table);
        if (!table) continue;
        const local = this.db.prepare(`select updated_at from ${table} where account_id = ? and id = ? and deleted_at is null`).get(partition, tombstone.id);
        if (!local) continue;
        const updatedAt = isAfter(tombstone.deletedAt, String(local.updated_at)) ? tombstone.deletedAt : String(local.updated_at);
        this.db.prepare(`update ${table} set deleted_at = ?, updated_at = ?, pending_sync = 0 where account_id = ? and id = ?`).run(tombstone.deletedAt, updatedAt, partition, tombstone.id);
        if (tombstone.table === 'conversations') this.db.prepare('delete from build_instruction_usage where account_id = ? and conversation_id = ?').run(partition, tombstone.id);
        if (tombstone.table === 'instructions') this.forgetItemWork('instruction', partition, tombstone.id);
        if (tombstone.table === 'parts') this.forgetItemWork('part', partition, tombstone.id);
        applied.tombstones++;
      }
      return applied;
    });
  }

  /**
   * The pull's settings snapshot, in one transaction: every connector, Mac-run server and coding
   * preference the account has is written, unless this Mac changed it later and hasn't pushed that
   * yet (or removed it and hasn't pushed the removal). A row of the partition the snapshot doesn't
   * name was removed, unless it is pending, the server refused it, or it is this Mac's own (a
   * bundled agent's preference). Nothing written is pending. A connector keeps whether the cloud
   * holds its key (`cloud`); a server, the Macs the account names. The removals come back, for
   * the keys and secrets this Mac kept for them.
   */
  applySettings(partition: Partition, settings: PulledSettings): SettingsApplied {
    return this.transaction(() => {
      const out: SettingsApplied = { written: 0, removed: 0, removedRefs: [], removedServers: [] };
      const now = this.stamp();
      const keeps = (local: Row | undefined, updatedAt: string) => !!local && Number(local.pending_sync) === 1 && (local.deleted_at !== null || !isAfter(updatedAt, String(local.updated_at)));

      const connectors = new Set<string>();
      for (const c of listOf<PulledConnector>(settings.connectors)) {
        if (!c || !isText(c.id) || (c.kind !== 'mcp' && c.kind !== 'openapi') || typeof c.ref !== 'string' || !isText(c.updatedAt)) continue;
        connectors.add(c.id);
        const local = this.db.prepare('select * from build_connectors where account_id = ? and id = ?').get(partition, c.id);
        const credentialRef = typeof c.credentialRef === 'string' ? c.credentialRef : '';
        const inCloud = c.cloud === true ? 1 : 0;
        if (keeps(local, c.updatedAt)) {
          if (local!.deleted_at === null && String(local!.credential_ref) === credentialRef) this.db.prepare('update build_connectors set in_cloud = ? where account_id = ? and id = ?').run(inCloud, partition, c.id);
          continue;
        }
        const createdAt = local && local.deleted_at === null ? String(local.created_at) : c.updatedAt;
        this.db.prepare(`insert into build_connectors (id, account_id, kind, label, ref, credential_ref, headers_json, tools_json, operations_json, created_at, updated_at, deleted_at, pending_sync, in_cloud, sync_refused)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, 0, ?, null)
          on conflict(account_id, id) do update set kind = excluded.kind, label = excluded.label, ref = excluded.ref, credential_ref = excluded.credential_ref, headers_json = excluded.headers_json,
            tools_json = excluded.tools_json, operations_json = excluded.operations_json, created_at = excluded.created_at, updated_at = excluded.updated_at, deleted_at = null,
            pending_sync = 0, in_cloud = excluded.in_cloud, sync_refused = null`)
          .run(c.id, partition, c.kind, shortName(typeof c.label === 'string' && c.label ? c.label : c.ref), c.ref, credentialRef,
            JSON.stringify(c.kind === 'mcp' ? stringsOf(c.headers) : {}), JSON.stringify(c.kind === 'mcp' ? connectorToolsOf(c.tools) : []),
            JSON.stringify(c.kind === 'openapi' ? operationRowsOf(c.operations, c.ref, credentialRef) : []), createdAt, c.updatedAt, inCloud);
        out.written++;
      }
      for (const row of this.db.prepare('select id, credential_ref from build_connectors where account_id = ? and deleted_at is null and pending_sync = 0 and sync_refused is null').all(partition)) {
        if (connectors.has(String(row.id))) continue;
        this.db.prepare('update build_connectors set deleted_at = ?, updated_at = ? where account_id = ? and id = ?').run(now, now, partition, row.id as SQLInputValue);
        if (row.credential_ref) out.removedRefs.push(String(row.credential_ref));
        out.removed++;
      }

      const servers = new Set<string>();
      for (const server of listOf<PulledLocalServer>(settings.localMcpServers)) {
        if (!server || !isText(server.id) || typeof server.name !== 'string' || typeof server.command !== 'string' || !isText(server.updatedAt)) continue;
        servers.add(server.id);
        const local = this.db.prepare('select * from build_local_mcp_servers where id = ?').get(server.id);
        if (local && String(local.account_id) !== partition) continue;
        const macs = JSON.stringify(listOf<{ id?: unknown; name?: unknown }>(server.macs).filter((m) => m && isText(m.id) && typeof m.name === 'string').map((m) => ({ id: m.id, name: m.name })));
        if (keeps(local, server.updatedAt)) {
          this.db.prepare('update build_local_mcp_servers set macs_json = ? where id = ?').run(macs, server.id);
          continue;
        }
        const tools = listOf<{ name?: unknown; description?: unknown }>(server.tools).filter((t) => t && isText(t.name)).map((t) => ({ name: t.name, description: typeof t.description === 'string' ? t.description : null }));
        const createdAt = local && local.deleted_at === null ? String(local.created_at) : server.updatedAt;
        this.db.prepare(`insert into build_local_mcp_servers (id, account_id, name, command, args_json, secret_names_json, tools_json, tools_reported_at, macs_json, created_at, updated_at, deleted_at, pending_sync, sync_refused)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, 0, null)
          on conflict(id) do update set name = excluded.name, command = excluded.command, args_json = excluded.args_json, secret_names_json = excluded.secret_names_json,
            tools_json = excluded.tools_json, tools_reported_at = excluded.tools_reported_at, macs_json = excluded.macs_json, created_at = excluded.created_at,
            updated_at = excluded.updated_at, deleted_at = null, pending_sync = 0, sync_refused = null`)
          .run(server.id, partition, shortName(server.name), server.command, JSON.stringify(textsOf(server.args)), JSON.stringify(textsOf(server.secretNames)), JSON.stringify(tools),
            typeof server.toolsReportedAt === 'string' ? server.toolsReportedAt : null, macs, createdAt, server.updatedAt);
        out.written++;
      }
      for (const row of this.db.prepare('select id, secret_names_json from build_local_mcp_servers where account_id = ? and deleted_at is null and pending_sync = 0 and sync_refused is null').all(partition)) {
        if (servers.has(String(row.id))) continue;
        this.db.prepare('update build_local_mcp_servers set deleted_at = ?, updated_at = ? where id = ?').run(now, now, row.id as SQLInputValue);
        out.removedServers.push({ id: String(row.id), secretNames: jsonList<string>(row.secret_names_json) });
        out.removed++;
      }

      const preferences = new Set<string>();
      for (const p of listOf<PulledPreference>(settings.codingPreferences)) {
        if (!p || !PREFERENCE_SCOPES.includes(p.scope) || !isText(p.id) || !isText(p.level) || !isText(p.updatedAt)) continue;
        preferences.add(preferenceKey(p));
        const local = this.db.prepare('select * from build_coding_preferences where account_id = ? and scope = ? and id = ?').get(partition, p.scope, p.id);
        if (keeps(local, p.updatedAt)) continue;
        const refs = listOf<{ kind?: unknown; id?: unknown }>(p.mcpServers).filter((r) => r && (r.kind === 'connector' || r.kind === 'local') && isText(r.id)).map((r) => ({ kind: r.kind, id: r.id }));
        this.db.prepare(`insert into build_coding_preferences (account_id, scope, id, level, mcp_servers_json, set_by, set_at, updated_at, deleted_at, pending_sync, sync_refused)
          values (?, ?, ?, ?, ?, ?, ?, ?, null, 0, null)
          on conflict(account_id, scope, id) do update set level = excluded.level, mcp_servers_json = excluded.mcp_servers_json, set_at = excluded.set_at, updated_at = excluded.updated_at,
            deleted_at = null, pending_sync = 0, sync_refused = null`)
          .run(partition, p.scope, p.id, p.level, JSON.stringify(refs), partition, p.updatedAt, p.updatedAt);
        out.written++;
      }
      for (const row of this.db.prepare('select scope, id from build_coding_preferences where account_id = ? and deleted_at is null and pending_sync = 0 and sync_refused is null').all(partition)) {
        const key = { scope: String(row.scope), id: String(row.id) };
        if (preferences.has(preferenceKey(key)) || isBundledPreference(key)) continue;
        this.db.prepare('update build_coding_preferences set deleted_at = ?, updated_at = ? where account_id = ? and scope = ? and id = ?').run(now, now, partition, key.scope, key.id);
        out.removed++;
      }
      return out;
    });
  }

  /** The rows were pushed: they are no longer pending, nor refused. */
  clearPending(partition: Partition, table: SyncedTable, keys: Record<string, string | number>[]): void {
    const columns = SYNCED_TABLES[table];
    const refused = (SETTINGS_TABLES as readonly string[]).includes(table) ? ', sync_refused = null' : '';
    const update = this.db.prepare(`update ${table} set pending_sync = 0${refused} where account_id = ? and ${columns.map((c) => `${c} = ?`).join(' and ')}`);
    this.transaction(() => {
      for (const key of keys) update.run(partition, ...columns.map((c) => key[c]));
    });
  }

  /** Runs a statement outside the typed methods. For tests and the sync engine's bulk reads only. */
  raw(sql: string, ...params: SQLInputValue[]): Row[] {
    const statement = this.db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    statement.run(...params);
    return [];
  }
}

/** Whether the first instant is later than the second; two unparseable or equal instants are not. */
export function isAfter(a: string, b: string): boolean {
  const left = Date.parse(a);
  const right = Date.parse(b);
  return Number.isFinite(left) && Number.isFinite(right) ? left > right : a > b;
}

/** The most characters of a connector's or a local server's name that are kept (LocalMcpServerService's limit). One stored before it is read as it is. */
export const MAX_NAME = 64;
const shortName = (name: string): string => {
  const characters = Array.from(name.trim());
  return characters.length <= MAX_NAME ? name : characters.slice(0, MAX_NAME).join('').trim();
};
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const listOf = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const textsOf = (value: unknown): string[] => listOf<unknown>(value).filter((v): v is string => typeof v === 'string');

/** A snapshot's header map, its string values only. */
function stringsOf(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/** A snapshot's MCP manifest as the connector keeps it. */
function connectorToolsOf(value: unknown): ConnectorTool[] {
  return listOf<{ name?: unknown; description?: unknown; inputSchema?: unknown }>(value).filter((t) => t && isText(t.name)).map((t) => ({
    name: t.name as string,
    description: typeof t.description === 'string' ? t.description : '',
    ...(isObject(t.inputSchema) && { inputSchema: t.inputSchema }),
  }));
}

/** A spec connector's operations from the snapshot, as the tool rows an import keeps (its JSON fields as JSON text), usable at once. */
function operationRowsOf(value: unknown, ref: string, credentialRef: string): Record<string, unknown>[] {
  const text = (field: unknown) => (field === null || field === undefined ? '' : JSON.stringify(field));
  return listOf<Record<string, unknown>>(value).filter((op) => op && isText(op.name)).map((op) => ({
    name: op.name,
    description: typeof op.description === 'string' ? op.description : '',
    parameters: text(op.parameters),
    provider: 'http',
    request: text(op.request),
    credentialRef,
    responseTransform: text(op.responseTransform),
    discoveredTools: '',
    status: 'active',
    origin: 'openapi',
    originRef: ref,
    lastDryRunAt: '',
  }));
}

function pageSize(value: number | undefined): number {
  return Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(value ?? 10) || 10));
}
