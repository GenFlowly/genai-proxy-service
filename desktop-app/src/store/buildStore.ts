import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { migrateBuildStore } from './migrations';
import { PARTITIONED_TABLES, SYNCED_TABLES, SyncedTable } from './schema';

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
  createdAt: string;
  updatedAt: string;
}

export interface NewLocalMcpServer {
  id?: string;
  name: string;
  command: string;
  args: string[];
  secretNames: string[];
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

export interface SyncState {
  accountId: Partition;
  cursor: string | null;
  lastPushAt: string | null;
  lastPullAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

/** How much of a partition there is, for the attach offer and the Account page. */
export interface PartitionCounts {
  conversations: number;
  messages: number;
  agents: number;
  localAgents: number;
  jobs: number;
}

/** The tables the server's sync routes take, in push order; preferences and local servers stay on this Mac. */
export const PUSHED_TABLES: readonly SyncedTable[] = ['build_agents', 'build_projects', 'build_conversations', 'build_messages', 'build_jobs', 'build_job_events', 'build_job_diffs'];

/** The server's table names in a push reply, mapped to the store's. */
export const SYNC_TABLE_NAMES: Record<string, SyncedTable> = {
  agents: 'build_agents',
  projects: 'build_projects',
  conversations: 'build_conversations',
  pins: 'build_conversations',
  messages: 'build_messages',
  jobs: 'build_jobs',
};

/** The conversation `client` this Mac writes; a pulled conversation from any other client was run on the server. */
export const MAC_CLIENT = 'MAC_APP';

/** What one page of the server's pull carries, as the engine hands it to the store. */
export interface PullBatch {
  conversations?: PulledConversation[];
  messages?: PulledMessage[];
  projects?: PulledProject[];
  pins?: { id: string; pinnedAt: string | null; updatedAt: string }[];
  tombstones?: { table: 'conversations' | 'projects' | 'agents'; id: string; deletedAt: string }[];
  agents?: { id: string; updatedAt: string; spec: unknown }[];
}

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
}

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

function syncStateFrom(row: Row): SyncState {
  return {
    accountId: String(row.account_id),
    cursor: str(row.cursor),
    lastPushAt: str(row.last_push_at),
    lastPullAt: str(row.last_pull_at),
    lastError: str(row.last_error),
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
    this.migrated = migrateBuildStore(this.db);
    this.restrictFileModes();
  }

  close(): void {
    this.db.close();
  }

  /** The database and its WAL files are the person's alone (design: file mode 0600). */
  private restrictFileModes(): void {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.chmodSync(`${this.file}${suffix}`, 0o600);
      } catch {
        // A WAL file that doesn't exist yet gets its mode from the next write's umask; it is restricted again on the next open.
      }
    }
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
   * Row ids stay what they were. Preferences and sync state that `to` already has win over `from`'s.
   */
  attachPartition(from: Partition, to: Partition): { rows: number } {
    if (from === to) return { rows: 0 };
    return this.transaction(() => {
      const now = this.stamp();
      let rows = 0;
      this.db.prepare(`delete from build_coding_preferences where account_id = ? and (scope, id) in (select scope, id from build_coding_preferences where account_id = ?)`).run(from, to);
      this.db.prepare('delete from build_agent_drafts where account_id = ? and agent_id in (select agent_id from build_agent_drafts where account_id = ?)').run(from, to);
      this.db.prepare('delete from build_sync_state where account_id = ? and exists (select 1 from build_sync_state where account_id = ?)').run(from, to);
      for (const table of PARTITIONED_TABLES) {
        const synced = table in SYNCED_TABLES;
        const result = this.db.prepare(`update ${table} set account_id = ?${synced ? ', pending_sync = 1' : ''} where account_id = ?`).run(to, from);
        rows += Number(result.changes);
      }
      this.db.prepare('update build_accounts set attached_at = ?, updated_at = ? where id = ?').run(now, now, from);
      this.db.prepare(`insert into build_accounts (id, kind, display_name, created_at, updated_at) values (?, 'customer', null, ?, ?)
        on conflict(id) do update set updated_at = excluded.updated_at`).run(to, now, now);
      if (rows) this.touched(to);
      return { rows };
    });
  }

  /** Removes every row of a partition (the Account page's "Remove this account's data from this Mac"). */
  removePartition(partition: Partition): void {
    this.transaction(() => {
      for (const table of PARTITIONED_TABLES) this.db.prepare(`delete from ${table} where account_id = ?`).run(partition);
      this.db.prepare('delete from build_accounts where id = ?').run(partition);
    });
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

  /** Tombstones a conversation; its messages stay for the sync engine. False when it isn't the partition's. */
  deleteConversation(partition: Partition, id: string): boolean {
    const now = this.stamp();
    const result = this.db.prepare('update build_conversations set deleted_at = ?, updated_at = ?, pending_sync = 1 where account_id = ? and id = ? and deleted_at is null').run(now, now, partition, id);
    if (Number(result.changes) > 0) this.touched(partition);
    return Number(result.changes) > 0;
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
      this.db.prepare(`insert into build_messages (id, account_id, conversation_id, role, content, previous_message_id, sequence, activity_json, ai_vendor, model, forked_from_message_id, error_json, created_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, partition, input.conversationId, input.role, input.content, input.previousMessageId ?? null, next, input.activityJson ?? null, input.aiVendor ?? null, input.model ?? null, input.forkedFromMessageId ?? null, input.errorJson ?? null, createdAt);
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

  // Local MCP servers

  createLocalServer(partition: Partition, input: NewLocalMcpServer): LocalMcpServer {
    const now = this.stamp();
    const id = input.id ?? this.newId();
    this.db.prepare(`insert into build_local_mcp_servers (id, account_id, name, command, args_json, secret_names_json, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, partition, input.name, input.command, JSON.stringify(input.args), JSON.stringify(input.secretNames), now, now);
    this.touched(partition);
    return this.localServer(partition, id)!;
  }

  localServer(partition: Partition, id: string): LocalMcpServer | null {
    const row = this.db.prepare('select * from build_local_mcp_servers where account_id = ? and id = ? and deleted_at is null').get(partition, id);
    return row ? serverFrom(row) : null;
  }

  localServers(partition: Partition): LocalMcpServer[] {
    return this.db.prepare('select * from build_local_mcp_servers where account_id = ? and deleted_at is null order by created_at, id').all(partition).map(serverFrom);
  }

  /** Changes a server; a changed command or arguments may start a different program, so its tools are forgotten (LocalMcpServerService.change). */
  updateLocalServer(partition: Partition, id: string, input: Omit<NewLocalMcpServer, 'id'>): LocalMcpServer | null {
    const old = this.localServer(partition, id);
    if (!old) return null;
    const sameProgram = old.command === input.command && JSON.stringify(old.args) === JSON.stringify(input.args);
    this.db.prepare(`update build_local_mcp_servers set name = ?, command = ?, args_json = ?, secret_names_json = ?, tools_json = ?, tools_reported_at = ?, updated_at = ?, pending_sync = 1
      where account_id = ? and id = ?`)
      .run(input.name, input.command, JSON.stringify(input.args), JSON.stringify(input.secretNames), sameProgram ? JSON.stringify(old.tools) : '[]', sameProgram ? old.toolsReportedAt : null, this.stamp(), partition, id);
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

  // Sync

  syncState(partition: Partition): SyncState | null {
    const row = this.db.prepare('select * from build_sync_state where account_id = ?').get(partition);
    return row ? syncStateFrom(row) : null;
  }

  setSyncState(partition: Partition, patch: Partial<Pick<SyncState, 'cursor' | 'lastPushAt' | 'lastPullAt' | 'lastError'>>): SyncState {
    const current = this.syncState(partition);
    const next = { cursor: null, lastPushAt: null, lastPullAt: null, lastError: null, ...current, ...patch };
    this.db.prepare(`insert into build_sync_state (account_id, cursor, last_push_at, last_pull_at, last_error, updated_at) values (?, ?, ?, ?, ?, ?)
      on conflict(account_id) do update set cursor = excluded.cursor, last_push_at = excluded.last_push_at, last_pull_at = excluded.last_pull_at, last_error = excluded.last_error, updated_at = excluded.updated_at`)
      .run(partition, next.cursor, next.lastPushAt, next.lastPullAt, next.lastError, this.stamp());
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

  /** How much a partition holds: its live conversations, messages, agents (and the local ones among them) and jobs. */
  counts(partition: Partition): PartitionCounts {
    const count = (sql: string) => Number(this.db.prepare(sql).get(partition)!.n);
    return {
      conversations: count('select count(*) as n from build_conversations where account_id = ? and deleted_at is null'),
      messages: count('select count(*) as n from build_messages where account_id = ?'),
      agents: count('select count(*) as n from build_agents where account_id = ? and deleted_at is null'),
      localAgents: count(`select count(*) as n from build_agents where account_id = ? and deleted_at is null and origin = 'local'`),
      jobs: count('select count(*) as n from build_jobs where account_id = ?'),
    };
  }

  // Pending rows, whole, for the sync engine's push (in the server's order: agents, projects, conversations, messages, jobs)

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
   * The server took a push: in one transaction the pushed rows' marks are cleared, the agents
   * it gave server ids are rewritten everywhere they are named, the timestamps it clamped are
   * taken, and the sync state records the push and its cursor.
   */
  markPushed(partition: Partition, pushed: PushedKey[], reply: { agentIds?: Record<string, string>; clamped?: { table: string; id: string; updatedAt: string }[]; cursor?: string | null }): void {
    this.transaction(() => {
      const byTable = new Map<SyncedTable, Record<string, string | number>[]>();
      for (const { table, key } of pushed) byTable.set(table, [...(byTable.get(table) ?? []), key]);
      for (const [table, keys] of byTable) this.clearPending(partition, table, keys);
      if (reply.agentIds) this.rewriteAgentIds(partition, reply.agentIds);
      for (const clamp of reply.clamped ?? []) this.applyClamped(partition, clamp.table, clamp.id, clamp.updatedAt);
      this.setSyncState(partition, { lastPushAt: this.stamp(), ...(reply.cursor !== undefined && { cursor: reply.cursor }) });
    });
  }

  /**
   * The server named these agents by other ids: each agent row, its versions, drafts and
   * preference, and every conversation and job that named it, take the server's id, atomically.
   * An agent the server id already names here (pulled earlier) wins over the local copy.
   */
  rewriteAgentIds(partition: Partition, map: Record<string, string>): void {
    this.transaction(() => {
      for (const [from, to] of Object.entries(map)) {
        if (!from || !to || from === to) continue;
        const exists = !!this.db.prepare('select 1 from build_agents where account_id = ? and id = ?').get(partition, to);
        if (exists) {
          this.db.prepare('delete from build_agents where account_id = ? and id = ?').run(partition, from);
          this.db.prepare('delete from build_agent_versions where account_id = ? and agent_id = ?').run(partition, from);
          this.db.prepare('delete from build_agent_drafts where account_id = ? and agent_id = ?').run(partition, from);
          this.db.prepare(`delete from build_coding_preferences where account_id = ? and scope = 'agent' and id = ?`).run(partition, from);
        } else {
          this.db.prepare(`update build_agents set id = ?, spec_json = json_set(spec_json, '$.graphId', ?), pending_sync = 0 where account_id = ? and id = ?`).run(to, to, partition, from);
          this.db.prepare('update build_agent_versions set agent_id = ? where account_id = ? and agent_id = ?').run(to, partition, from);
          this.db.prepare('update build_agent_drafts set agent_id = ? where account_id = ? and agent_id = ?').run(to, partition, from);
          this.db.prepare(`update build_coding_preferences set id = ? where account_id = ? and scope = 'agent' and id = ?`).run(to, partition, from);
        }
        this.db.prepare('update build_conversations set agent_id = ? where account_id = ? and agent_id = ?').run(to, partition, from);
        this.db.prepare('update build_jobs set agent_id = ? where account_id = ? and agent_id = ?').run(to, partition, from);
      }
    });
  }

  /** The server clamped a row's `updatedAt` (a clock too far ahead): the row takes the server's. */
  applyClamped(partition: Partition, table: string, id: string, updatedAt: string): void {
    const target = SYNC_TABLE_NAMES[table];
    if (!target || target === 'build_messages') return;
    this.db.prepare(`update ${target} set updated_at = ? where account_id = ? and id = ?`).run(updatedAt, partition, id);
  }

  /**
   * One page of the server's pull, applied with the server's own rules in one transaction:
   * last writer wins by `updatedAt` on conversations, pins, projects and agents (a local row at
   * least as new stays, pending or not), messages are insert-only, tombstones win over edits.
   * Nothing written here is marked pending: it came from the server. A conversation from any
   * client but this Mac's is `origin: 'server'`.
   */
  applyPull(partition: Partition, batch: PullBatch): PullApplied {
    return this.transaction(() => {
      const applied: PullApplied = { conversations: 0, messages: 0, projects: 0, pins: 0, tombstones: 0, agents: 0 };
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
      const insertMessage = this.db.prepare(`insert or ignore into build_messages (id, account_id, conversation_id, role, content, previous_message_id, sequence, activity_json, ai_vendor, model, created_at, pending_sync)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`);
      for (const m of batch.messages ?? []) {
        const sequence = m.sequence ?? Number(this.db.prepare('select coalesce(max(sequence), 0) + 1 as n from build_messages where conversation_id = ?').get(m.conversationId)!.n);
        const config = m.aiConfig?.[0];
        const result = insertMessage.run(m.id, partition, m.conversationId, m.role, m.text, m.previousMessageId ?? null, sequence, m.activityJson ?? null, config?.aiVendor ?? null, config?.model ?? null, m.createdAt);
        applied.messages += Number(result.changes);
        if (Number(result.changes)) this.wrote(this.message(partition, m.id));
      }
      for (const tombstone of batch.tombstones ?? []) {
        const table = tombstone.table === 'conversations' ? 'build_conversations' : tombstone.table === 'projects' ? 'build_projects' : tombstone.table === 'agents' ? 'build_agents' : null;
        if (!table) continue;
        const local = this.db.prepare(`select updated_at from ${table} where account_id = ? and id = ? and deleted_at is null`).get(partition, tombstone.id);
        if (!local) continue;
        const updatedAt = isAfter(tombstone.deletedAt, String(local.updated_at)) ? tombstone.deletedAt : String(local.updated_at);
        this.db.prepare(`update ${table} set deleted_at = ?, updated_at = ?, pending_sync = 0 where account_id = ? and id = ?`).run(tombstone.deletedAt, updatedAt, partition, tombstone.id);
        applied.tombstones++;
      }
      return applied;
    });
  }

  /** The rows were pushed: they are no longer pending. */
  clearPending(partition: Partition, table: SyncedTable, keys: Record<string, string | number>[]): void {
    const columns = SYNCED_TABLES[table];
    const update = this.db.prepare(`update ${table} set pending_sync = 0 where account_id = ? and ${columns.map((c) => `${c} = ?`).join(' and ')}`);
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

function pageSize(value: number | undefined): number {
  return Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(value ?? 10) || 10));
}
