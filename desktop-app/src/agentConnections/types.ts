import type { AgentConnectionsForRun } from '../adapters/types';

/** The coding agents whose own connections a run can use (P-UA-57). */
export type Harness = 'claude-code' | 'codex' | 'opencode';

export const HARNESSES: readonly Harness[] = ['claude-code', 'codex', 'opencode'];

export const isHarness = (value: string): value is Harness => (HARNESSES as readonly string[]).includes(value);

export const HARNESS_NAMES: Record<Harness, string> = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };

/**
 * What a connection is: a server the agent starts on this Mac, one it reaches at an address, a
 * plugin's server, a connector of the agent's account (Claude Code's `claude.ai …`), or Claude in Chrome.
 */
export type ConnectionKind = 'mac' | 'remote' | 'plugin' | 'account' | 'chrome';

/** Where the agent keeps it: its user-level list, one folder's own entries, a folder's checked-in file, a plugin, the account, or a managed policy file. */
export type ConnectionScope = 'user' | 'folder' | 'project' | 'plugin' | 'account' | 'managed' | 'app';

/**
 * Its status as the agent's own status command reports it. `off_in_agent`: the agent itself has it
 * turned off; `not_checked`: the agent didn't check it (an untrusted folder, a command that failed, or
 * an agent that has no health check for that kind).
 */
export type ConnectionStatus = 'connected' | 'needs_sign_in' | 'failed' | 'blocked_by_policy' | 'pending_approval' | 'off_in_agent' | 'not_checked';

export const CONNECTION_STATUSES: readonly ConnectionStatus[] = ['connected', 'needs_sign_in', 'failed', 'blocked_by_policy', 'pending_approval', 'off_in_agent', 'not_checked'];

/** A server the agent starts on this Mac, as its command line: the program and its arguments, with secret-looking values hidden. */
export interface CommandLine {
  program: string;
  args: string[];
}

/**
 * One connection a coding agent holds. The sign-in stays the agent's: nothing here is a token, a
 * key or the value of a variable; only the names of the variables and headers it is given.
 */
export interface AgentConnection {
  /** Stable on this Mac: the harness, the scope, the folder's hash for a folder's entry, and the name. */
  id: string;
  harness: Harness;
  /** The name the agent knows it by (`linear-server`, `plugin:figma:figma`, `claude.ai Gmail`). */
  name: string;
  kind: ConnectionKind;
  scope: ConnectionScope;
  /** The folder a folder's or a checked-in file's entry belongs to. */
  folder?: string;
  /** The plugin a plugin's server comes with. */
  plugin?: string;
  transport?: 'stdio' | 'http' | 'sse';
  /** A remote server's address, its user info and secret-looking query values hidden. */
  address?: string;
  command?: CommandLine;
  /** The names of the variables a Mac-run server is given; never their values. */
  envNames: string[];
  /** The names of the headers a remote server is sent; never their values. */
  headerNames: string[];
  status: ConnectionStatus;
}

/** Why a harness's list is incomplete, as a message code the page translates. */
export type ReaderErrorCode = 'AGENT_CONNECTIONS_FILE_UNREADABLE' | 'AGENT_CONNECTIONS_FILE_TOO_LARGE';
export type StatusErrorCode = 'AGENT_CONNECTIONS_STATUS_FAILED' | 'AGENT_CONNECTIONS_STATUS_TIMED_OUT';

/** What a harness's files hold, before any status. */
export interface HarnessFiles {
  connections: AgentConnection[];
  /** The first file that couldn't be read; the rest of the harness's files still count. */
  error?: ReaderErrorCode;
}

/** How the agent's status command came out: a status per connection id, and why not when it didn't. */
export interface HarnessStatus {
  statuses: Map<string, ConnectionStatus>;
  /** Connections only the status command names (Claude Code's account connectors), with their status. */
  found?: AgentConnection[];
  error?: StatusErrorCode;
}

/** Runs the agent's own status command (its binary, located the way the adapters locate it) with a time limit. */
export type StatusRunner = (args: string[], cwd: string) => Promise<StatusOutcome>;

export type StatusOutcome = { ok: true; output: string; code: number | null } | { ok: false; reason: 'timed_out' | 'failed' };

/** One harness's reader: its files, then its status command. */
export interface HarnessReader {
  harness: Harness;
  /** The binary the adapters run, for locating it. */
  binary: string;
  /** The agent's own variables its status command is given (where its settings are), beside the PATH and the system basics. */
  ownEnv: readonly string[];
  /** `folders`: the folders whose own entries count (the app's workspaces; Claude Code's own projects are added by its reader). */
  readFiles(folders: readonly string[]): HarnessFiles;
  status(files: HarnessFiles, run: StatusRunner): Promise<HarnessStatus>;
  /** What a run in `folder` takes from the agent's own connections, `off` naming by id the ones turned off for Unbiase runs; absent for an agent whose runs don't take them yet. */
  forRun?(folder: string, off: ReadonlySet<string>, permissions?: ReadonlyMap<string, Record<string, ToolPermission>>): AgentConnectionsForRun;
}

/** Allow, Ask or Off for one of a connection's tools in Unbiase runs. */
export type ToolPermission = 'allow' | 'ask' | 'off';

/** What the person changed about one connection, per partition: nothing else is kept. */
export interface ConnectionChange {
  connectionId: string;
  off: boolean;
  permissions: Record<string, ToolPermission>;
  updatedAt: string;
}

/** The person's changes, per partition (account): another account on this Mac never sees them. */
export interface ConnectionChanges {
  agentConnectionChanges(partition: string): ConnectionChange[];
  setAgentConnectionOff(partition: string, connectionId: string, off: boolean): ConnectionChange | null;
  setAgentConnectionPermission(partition: string, connectionId: string, tool: string, permission: ToolPermission | null): ConnectionChange | null;
}

/** A connection as the page lists it: who holds the sign-in, and whether Unbiase runs use it. */
export interface ListedConnection extends AgentConnection {
  holder: Harness;
  on: boolean;
  permissions: Record<string, ToolPermission>;
  /** The tools the agent loaded for it in the last run that had it; absent before one did. */
  tools?: { name: string }[];
}

/** The tool names each agent loaded, by the agent's name of the server in them (`mcp__<server>__<tool>`): names only, never synced. */
export type LearnedTools = Partial<Record<Harness, Record<string, { tools: string[]; at: string }>>>;

export interface HarnessListing {
  harness: Harness;
  name: string;
  connections: ListedConnection[];
  error?: ReaderErrorCode;
  statusError?: StatusErrorCode;
}

/** A connection id the readers didn't find: the page can only name what this Mac's agents hold. */
export class UnknownConnection extends Error {
  readonly code = 'AGENT_CONNECTION_NOT_FOUND';

  constructor() {
    super('Not a connection of a coding agent on this Mac.');
    this.name = 'UnknownConnection';
  }
}
