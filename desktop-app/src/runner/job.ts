import { PermissionLevel } from '../adapters/types';

/** Where a job came from: our server's queue, or the Mac's own (the local orchestrator, design rule 14). */
export type JobOrigin = 'server' | 'local';

/** A coding job as the server hands it out (job.response.json in the runner API's contract). */
export interface Job {
  jobId: string;
  runId: string;
  nodeId: string;
  status: string;
  settings: {
    agent: string;
    model?: string | null;
    workspace: string;
    maxLevel?: PermissionLevel | null;
    timeLimitMinutes?: number;
    outputKey?: string;
    /** The step's and its agent's names, for the dialogs. */
    stepName?: string | null;
    agentName?: string | null;
  };
  prompt: string;
  /**
   * The instruction the turn was picked with (design rule 30): its id, the version and that
   * version's rendered text, which the CLI is given ahead of the context pack. A job from our
   * server carries none.
   */
  instructions?: { id: string; version: string; text: string } | null;
  /**
   * The source the job loop took the job from, set by the composite source (runner/jobSource.ts) so
   * every later call for the job goes back there. The adapters never see it.
   */
  source?: JobOrigin;
  /** The level our app resolved and where it came from, with where to save an answer. */
  preferences?: {
    level: PermissionLevel | null;
    source: string;
    conversationId?: string | null;
    projectId?: string | null;
    agentId?: string | null;
    /** The MCP servers the coding agent may use (UA-134): a connector by id and name, a local server in full. */
    mcpServers?: JobMcpServer[];
  } | null;
}

export type JobMcpServer =
  | { kind: 'connector'; id: string; name: string }
  | { kind: 'local'; id: string; name: string; command: string; args: string[]; secretNames: string[] };

export function isJob(value: unknown): value is Job {
  const job = value as Job;
  return !!job && typeof job.jobId === 'string' && typeof job.prompt === 'string' && !!job.settings && typeof job.settings.agent === 'string';
}
