import type { CliModels } from './models';

/**
 * What every coding agent adapter implements (Claude Code, Codex, OpenCode). Nothing here is any
 * one CLI's: adapters translate their CLI's output into these events.
 */

/** What a coding agent may do, from least to most (the server's CodingLevel). */
export type PermissionLevel = 'read' | 'edit' | 'edit_and_run';
export const PERMISSION_LEVELS: readonly PermissionLevel[] = ['read', 'edit', 'edit_and_run'];

/** Failure codes, the same the server shows people (retrieval-server graph/messages.py). */
export type AdapterErrorCode =
  | 'CODING_AGENT_CLI_MISSING'
  | 'CODING_AGENT_CLI_SIGNED_OUT'
  | 'CODING_AGENT_MODEL_UNKNOWN'
  | 'CODING_AGENT_UNSUPPORTED_VERSION'
  | 'CODING_AGENT_APPROVAL_TOOL_BLOCKED'
  | 'CODING_AGENT_FAILED';

export interface AdapterProblem {
  code: AdapterErrorCode;
  params: Record<string, string>;
  /** For the Mac app: what's wrong and what to do about it. */
  message: string;
}

export interface CheckResult {
  installed: boolean;
  version?: string;
  signedIn?: boolean;
  problem?: AdapterProblem;
}

/**
 * An MCP server the CLI starts over stdio for this run: the relay to the runner's MCP host
 * (runner/mcp-bridge). Never a secret in it: the host holds the keys and the local servers' secrets.
 */
export interface McpStdioServer {
  /** The server's name as the CLI shows its tools: mcp__<name>__<tool>. */
  name: string;
  /**
   * A connector called through our server has its calls recorded there, so the adapter doesn't report
   * them again; a connector this Mac calls itself is given as `local`, like a server started here, so
   * they are. `app` is our own server (the ask tool).
   */
  kind: 'connector' | 'local' | 'app';
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface StartOptions {
  prompt: string;
  folder: string;
  model?: string | null;
  level: PermissionLevel;
  /** Caps on the run, where the CLI has them. */
  maxTurns?: number;
  maxBudgetUsd?: number;
  /**
   * The MCP servers the job allows, and the job's temporary folder: the adapter writes the CLI's
   * MCP setup there (the runner deletes the folder). They are added to the CLI's own connections
   * where the CLI takes its own (agentConnections).
   */
  mcp?: { dir: string; servers: McpStdioServer[] };
  /**
   * Where the CLI's questions go (UA-480): the MCP server among `mcp.servers` and its tool that
   * answers a permission request or an AskUserQuestion with the person's reply. Without it the
   * CLI asks nothing.
   */
  ask?: { server: string; tool: string };
  /**
   * The context pack from the agent data folder (UA-391): the folder's memory and instructions as
   * one markdown text, already written to `file` in the run's temporary folder `dir`. The adapter
   * hands it over the way it hands over the level note.
   */
  context?: { dir: string; file: string; text: string };
  /**
   * The instruction the run was picked with (design rule 30): its rendered text, written to `file`
   * in the run's temporary folder `dir`. The adapter hands it over where it hands over the context
   * pack, just ahead of it.
   */
  instructions?: { dir: string; file: string; text: string };
  /**
   * The one folder outside the working folder the agent may write in: its learned notes (UA-396).
   * Given at Edit files and above; the adapter allows writes there and nowhere else new.
   */
  learnedDir?: string;
  /**
   * A review pass after a run (UA-404): the agent reads the folder and what happened, and writes
   * only in `learnedDir`, at the Read only level for everything else. `learnedDir` is given with it.
   */
  review?: boolean;
  /**
   * Skills from the agent data folder for this run (UA-393): `dir` holds one `<name>/SKILL.md`
   * folder per skill, copied for the run, inside a plugin layout (`dir`'s parent is the plugin root).
   */
  skills?: { dir: string; names: string[] };
  /**
   * What the run takes from the person's own coding agent (P-UA-57), for the CLIs that start with
   * their own connections; without it, none of the folder's own settings and no Claude in Chrome.
   */
  agentConnections?: AgentConnectionsForRun;
  /** Told once, at the start, the MCP tools the agent loaded, by its names: the Mac learns each connection's tools from them. */
  onAgentTools?: (tools: string[]) => void;
}

/** The person's own connections a run starts with (P-UA-57). */
export interface AgentConnectionsForRun {
  /** The agent's names of the connections turned off for Unbiase runs (`grafana`, `plugin:figma:figma`, `claude.ai Gmail`). */
  deniedServerNames: string[];
  /** Whether the person has Claude in Chrome on. */
  chrome: boolean;
  /** Whether the agent trusts the run's folder, so its own settings, hooks and MCP servers load. */
  folderTrusted: boolean;
  /** The agent's own tools the person set to Allow, in the agent's names (`mcp__linear-server__list_issues`): they run without asking. */
  allowedTools: string[];
  /** The agent's own tools the person set to Off: the run doesn't have them. Ask, or no choice, leaves the agent's own behaviour. */
  disallowedTools: string[];
}

/**
 * How a model is told to ask the person, for the CLIs without a question tool of their own (UA-490):
 * our server's ask_user tool (mcp-bridge/host.ts), named the way that CLI names MCP tools.
 */
export function askUserNote(toolName: string): string {
  return `To ask the person running this task something — which option they want, or a detail only they know — call the ${toolName} tool and wait for its answer. Never guess, and never end with a question instead of asking.`;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd?: number;
}

/** One thing the coding agent did, in our terms. */
export type AgentEvent =
  /** A line about the run; a coded one carries the code and params the apps translate it by. */
  | { type: 'message'; text: string; code?: string; params?: Record<string, string> }
  | { type: 'command'; status: 'started'; id: string; command: string }
  | { type: 'command'; status: 'finished'; id: string; command: string; exitCode: number; output: string }
  /** The CLI wouldn't run it: the level doesn't allow commands, or the CLI blocked it. */
  | { type: 'command'; status: 'refused'; id: string; command: string; text: string }
  | { type: 'file_read'; path: string }
  | { type: 'file_edit'; path: string }
  /** Any other tool (a search, a fetch), or a tool the CLI refused. */
  | { type: 'tool'; status: 'used' | 'refused' | 'failed'; tool: string; text?: string }
  /** A call to a local MCP server's tool: tool is mcp__<server>__<tool>. */
  /** `agentHeld`: the server is one of the agent's own connections, not one of the run's (UA-984): what it sent and read stays on this Mac. */
  | { type: 'mcp_call'; status: 'used' | 'refused' | 'failed'; server: string; tool: string; arguments: string; text?: string; durationMs?: number; agentHeld?: true }
  /** A question to the person (UA-480): asked when the CLI calls for it, answered once the reply is in. */
  | { type: 'question'; status: 'asked' | 'answered'; text: string; answer?: string }
  | { type: 'error'; code: AdapterErrorCode; text: string }
  | ({ type: 'usage' } & Usage)
  | { type: 'final'; text: string; isError: boolean };

export interface RunResult {
  status: 'finished' | 'failed' | 'stopped';
  exitCode: number | null;
  finalAnswer?: string;
  usage?: Usage;
  error?: { code: AdapterErrorCode; params: Record<string, string> };
}

export interface AgentRun {
  /** The events as they happen; it ends when the CLI does. */
  events: AsyncIterable<AgentEvent>;
  /** How the run ended. */
  result: Promise<RunResult>;
  /** Ends the CLI and everything it started; resolves once they're gone. */
  stop(): Promise<void>;
}

export interface Adapter {
  /** The step setting's value: claude-code, codex or opencode. */
  id: string;
  /** For people: "Claude Code". */
  name: string;
  /** How much of the context pack this CLI takes, in characters; the default when absent. */
  contextBudget?: number;
  /** Whether it can run a review pass that writes only in the learned notes folder (UA-404). */
  reviews?: boolean;
  /**
   * The levels it can run, lowest first; all of them when absent. A step or a saved preference
   * above them is capped to its top level, and the run dialog says why (levelsNote).
   */
  levels?: readonly PermissionLevel[];
  /** Why it offers fewer levels, said in the run dialog. */
  levelsNote?: string;
  check(): Promise<CheckResult>;
  /**
   * The models the CLI lists, read from what it keeps on this Mac (UA-561), for the step's Model
   * picker; `version` is the CLI's, from check(). Null when there's no list to read.
   */
  models?(version?: string): Promise<CliModels | null>;
  /** The command line for these options, for tests and the run's record. */
  args(options: StartOptions): string[];
  /**
   * What a level lets this CLI do, for the run dialog, where it differs from the app's own
   * wording: each CLI's sandbox contains different things.
   */
  levelDetails?: Partial<Record<PermissionLevel, string>>;
  /**
   * The levels at which this CLI's commands can read what other programs were started with, a local
   * MCP server's secrets included: its sandbox can't stop it (UA-233). The run dialog says so under
   * a ticked local server that has secrets.
   */
  serverSecretsReadableAt?: readonly PermissionLevel[];
  start(options: StartOptions): Promise<AgentRun>;
}
