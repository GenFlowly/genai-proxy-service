import crypto from 'crypto';
import type { Job } from '../runner/job';
import type { LocalJobApi } from '../runner/localJobApi';
import type { LocalServer } from '../runner/mcpServers';
import type { SecretStore } from '../runner/secrets';
import type { BuildStore } from '../store/buildStore';
import type { CodingPort, McpPort, McpServerManifest, PortJobEnd } from './hostServer';

const ENDED = new Set(['finished', 'failed', 'stopped']);
const AGENTS = new Set(['claude-code', 'codex', 'opencode']);

/** A job the sidecar asks for, checked: the server's Job shape, its id given here unless the sidecar set one. */
export function jobFrom(body: unknown, newId: () => string = () => crypto.randomUUID()): Job | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const given = body as Partial<Job> & { settings?: Partial<Job['settings']> };
  const settings = given.settings;
  if (typeof given.prompt !== 'string' || !given.prompt.trim() || !settings || typeof settings.agent !== 'string' || !AGENTS.has(settings.agent) || typeof settings.workspace !== 'string' || !settings.workspace) return null;
  if (typeof given.runId !== 'string' || typeof given.nodeId !== 'string') return null;
  const jobId = typeof given.jobId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(given.jobId) ? given.jobId : newId();
  return { ...(given as Job), jobId, status: 'queued', settings: settings as Job['settings'] };
}

/** The coding port over the Mac's own job queue: the job loop takes what is queued here, as it takes the local orchestrator's. */
export function localCodingPort(deps: { jobs: LocalJobApi; store: BuildStore; stopJob(jobId: string): void; newId?: () => string }): CodingPort {
  const { jobs, store } = deps;
  const owned = (partition: string, jobId: string) => !!store.job(partition, jobId);
  return {
    start(partition, body) {
      const job = jobFrom(body, deps.newId);
      if (!job) return { status: 400, code: 'INVALID_INPUT' };
      if (jobs.knows(job.jobId)) return { status: 409, code: 'CODING_JOB_EXISTS' };
      jobs.enqueue(partition, job);
      return { jobId: job.jobId };
    },
    get(partition, jobId) {
      const record = store.job(partition, jobId);
      return record ? { record, diff: store.jobDiff(partition, jobId) } : null;
    },
    events(partition, jobId, fromSeq) {
      if (!owned(partition, jobId)) return null;
      return store.jobEvents(partition, jobId, fromSeq).map(({ seq, event }) => ({ seq, event }));
    },
    ended(partition, jobId): PortJobEnd | null {
      const record = store.job(partition, jobId);
      if (!record || !ENDED.has(record.status)) return null;
      const end: PortJobEnd = { status: record.status };
      if (record.errorCode) end.code = record.errorCode;
      if (record.errorParams && typeof record.errorParams === 'object') end.params = Object.fromEntries(Object.entries(record.errorParams as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
      return end;
    },
    watch(jobId, listener) {
      return jobs.subscribe(jobId, () => listener());
    },
    answer(partition, jobId, body) {
      if (!owned(partition, jobId)) return false;
      const { requestId, reply, selections } = (body ?? {}) as { requestId?: unknown; reply?: unknown; selections?: unknown };
      if (typeof reply !== 'string') return false;
      return !!jobs.answer(jobId, typeof requestId === 'string' ? requestId : null, reply, Array.isArray(selections) ? selections : null);
    },
    stop(partition, jobId) {
      if (!owned(partition, jobId)) return false;
      const stopped = jobs.stop(jobId);
      deps.stopJob(jobId);
      return stopped;
    },
  };
}

/** Runs one tool of a Mac-run server: started over stdio with its secrets, called, stopped. */
export type LocalToolCall = (server: LocalServer, env: Record<string, string>, tool: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;

/** The MCP port over the Mac-run servers the Build store keeps for the partition, their secrets from the vault. */
export function localMcpPort(deps: { store: BuildStore; secrets: SecretStore; env(): Promise<Record<string, string>>; call: LocalToolCall }): McpPort {
  return {
    async servers(partition): Promise<McpServerManifest[]> {
      return deps.store.localServers(partition).map((server) => ({
        id: server.id,
        name: server.name,
        tools: server.tools.map((tool) => ({ name: tool.name, ...(tool.description && { description: tool.description }) })),
      }));
    },
    async call(partition, serverId, tool, args) {
      const stored = deps.store.localServer(partition, serverId);
      if (!stored) return null;
      const env = { ...(await deps.env()) };
      for (const name of stored.secretNames) {
        const value = await deps.secrets.get(stored.id, name);
        if (value === null) return { text: `${name} isn't set on this Mac.`, isError: true };
        env[name] = value;
      }
      const server: LocalServer = { kind: 'local', id: stored.id, name: stored.name, command: stored.command, args: stored.args, secretNames: stored.secretNames };
      return deps.call(server, env, tool, args);
    },
  };
}
