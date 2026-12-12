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

export interface StartOptions {
  prompt: string;
  folder: string;
  model?: string | null;
  level: PermissionLevel;
  /** Caps on the run, where the CLI has them. */
  maxTurns?: number;
  maxBudgetUsd?: number;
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
  | { type: 'message'; text: string }
  | { type: 'command'; status: 'started'; id: string; command: string }
  | { type: 'command'; status: 'finished'; id: string; command: string; exitCode: number; output: string }
  /** The CLI wouldn't run it: the level doesn't allow commands, or the CLI blocked it. */
  | { type: 'command'; status: 'refused'; id: string; command: string; text: string }
  | { type: 'file_read'; path: string }
  | { type: 'file_edit'; path: string }
  /** Any other tool (a search, a fetch), or a tool the CLI refused. */
  | { type: 'tool'; status: 'used' | 'refused' | 'failed'; tool: string; text?: string }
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
  check(): Promise<CheckResult>;
  /** The command line for these options, for tests and the run's record. */
  args(options: StartOptions): string[];
  start(options: StartOptions): Promise<AgentRun>;
}
