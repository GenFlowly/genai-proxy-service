import { PermissionLevel } from '../adapters/types';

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
