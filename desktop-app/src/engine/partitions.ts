import type { EngineLink } from '../facade/relay';
import type { LogFields } from '../runner/log';
import type { Partition } from '../store/buildStore';
import { SyncError } from '../sync/syncEngine';
import type { EngineReply, EngineRequest } from './unixHttp';

/** What the sidecar holds for a partition, as its `GET /engine/partitions/{id}/counts` says. Keys are Electron's. */
export interface EngineCounts {
  conversations: number;
  projects: number;
  agents: number;
  jobs: number;
  instructions: number;
  parts: number;
  connectors: number;
  /** How much of an account the cloud doesn't have as it is on this Mac; null when the sidecar can't tell, or doesn't say. */
  onlyHere: number | null;
}

/**
 * The sidecar's side of a partition's attach and removal (UA-630), beside the Build store's: while the
 * engine runs, the rows it holds move or go with the store's. A refusal is a SyncError with the
 * sidecar's code (PARTITION_BUSY while runs are live), or the engine's gate while it isn't ready.
 */
export interface EnginePartitions {
  /** Moves the partition's rows; answers how many item rows moved. */
  attach(from: Partition, to: Partition): Promise<{ rows: number }>;
  remove(partition: Partition): Promise<void>;
  /** `withinMs` bounds the whole answer, a sidecar that is starting included. */
  counts(partition: Partition, withinMs?: number): Promise<EngineCounts>;
}

/** How long an attach, a removal or a count waits for a sidecar that is starting. */
export const PARTITION_READY_MS = 15_000;
const COUNTS_TIMEOUT_MS = 10_000;

export interface EnginePartitionsDeps {
  link: Pick<EngineLink, 'gate' | 'ready'>;
  request(request: EngineRequest): Promise<EngineReply>;
  log(event: string, fields?: LogFields): void;
}

const COUNT_FIELDS = ['conversations', 'projects', 'agents', 'jobs', 'instructions', 'parts', 'connectors'] as const;

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

function parseBody(reply: EngineReply): Record<string, unknown> | null {
  try {
    const body: unknown = JSON.parse(reply.body.toString('utf8') || 'null');
    return body && typeof body === 'object' ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The answer, or ENGINE_STARTING once `ms` have passed: the wait for a starting sidecar and for its reply together. */
function within<T>(answer: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new SyncError('ENGINE_STARTING')), ms);
    answer.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export function enginePartitions(deps: EnginePartitionsDeps): EnginePartitions {
  const call = async (what: string, request: EngineRequest, readyMs = PARTITION_READY_MS): Promise<Record<string, unknown>> => {
    if (!(await deps.link.ready(readyMs))) {
      const gate = deps.link.gate();
      deps.log('engine partition call held', { what, gate: gate?.code ?? null });
      throw new SyncError(gate?.code ?? 'ENGINE_STARTING', gate?.code !== 'ENGINE_FAILED');
    }
    let reply: EngineReply;
    try {
      reply = await deps.request({ ...request, headers: { 'content-type': 'application/json', ...request.headers }, timeoutMs: request.timeoutMs ?? 60_000 });
    } catch (error) {
      deps.log('engine partition call failed', { what, reason: (error as Error).message });
      throw new SyncError('ENGINE_STARTING');
    }
    const body = parseBody(reply);
    if (reply.status >= 200 && reply.status < 300) return body ?? {};
    const code = typeof body?.code === 'string' ? body.code : 'ENGINE_FAILED';
    deps.log('engine partition call refused', { what, status: reply.status, code });
    throw new SyncError(code, reply.status !== 400);
  };
  return {
    attach: async (from, to) => {
      const body = await call('attach', { method: 'POST', path: '/engine/partitions/attach', body: JSON.stringify({ from, to }) });
      const rows = typeof body.items === 'number' ? body.items : 0;
      deps.log('engine partition attached', { from, to, rows });
      return { rows };
    },
    remove: async (partition) => {
      await call('remove', { method: 'DELETE', path: `/engine/partitions/${encodeURIComponent(partition)}` });
      deps.log('engine partition removed', { partition });
    },
    counts: async (partition, withinMs) => {
      const request = { method: 'GET', path: `/engine/partitions/${encodeURIComponent(partition)}/counts`, timeoutMs: withinMs ?? COUNTS_TIMEOUT_MS };
      const answer = call('counts', request, withinMs);
      const body = withinMs === undefined ? await answer : await within(answer, withinMs);
      const counts = { onlyHere: isCount(body.onlyHere) ? body.onlyHere : null } as EngineCounts;
      for (const field of COUNT_FIELDS) counts[field] = isCount(body[field]) ? body[field] : 0;
      return counts;
    },
  };
}
