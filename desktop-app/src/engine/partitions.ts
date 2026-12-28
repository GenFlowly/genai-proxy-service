import type { EngineLink } from '../facade/relay';
import type { LogFields } from '../runner/log';
import type { VendorKeyName } from '../runner/secrets';
import type { Partition } from '../store/buildStore';
import { SyncError, UnsureError } from '../sync/syncError';
import type { EngineReply, EngineRequest } from './unixHttp';

/** What the sidecar holds for a partition, as its `GET /engine/partitions/{id}/counts` says. Keys are Electron's. */
export interface EngineCounts {
  conversations: number;
  agents: number;
  jobs: number;
  instructions: number;
  parts: number;
  connectors: number;
}

/**
 * The sidecar's side of a partition's attach and removal (UA-630), beside the Build store's: while the
 * engine runs, the rows it holds move or go with the store's. A refusal is a SyncError with the
 * sidecar's code (PARTITION_BUSY while runs are live), or the engine's gate while it isn't ready.
 */
export interface EnginePartitions {
  /** Moves the partition's rows, but for those of its vendor keys (`keySet`); answers how many item rows moved. */
  attach(from: Partition, to: Partition): Promise<{ rows: number }>;
  remove(partition: Partition): Promise<void>;
  counts(partition: Partition): Promise<EngineCounts>;
  /** Waits until none of the account's keys is on its way up or down. @throws ENGINE_STARTING when that takes too long. */
  keysQuiet(partition: Partition): Promise<void>;
  /** The partition's row of a vendor key takes over what This Mac's says of it and is set on this Mac now, once none of the account's keys is on its way up or down. */
  keySet(partition: Partition, key: VendorKeyName): Promise<void>;
}

export interface VendorKeysInCloud {
  /** Those the cloud has a copy of as they are here. */
  keys: VendorKeyName[];
  /** Whether the cloud said since the sign-in which it has: without, it may have others too. Null while it is being asked for the first time. */
  answered: boolean | null;
}

/** How long an attach, a removal or a count waits for a sidecar that is starting. */
export const PARTITION_READY_MS = 15_000;
/** How long the app waits for `keysQuiet` and `keySet`; the sidecar gives up before (hosts/mac/sync/keys.py SET_HERE_WAIT_S). */
export const KEY_SET_MS = 45_000;

export interface EnginePartitionsDeps {
  link: Pick<EngineLink, 'gate' | 'ready'>;
  request(request: EngineRequest): Promise<EngineReply>;
  log(event: string, fields?: LogFields): void;
}

const COUNT_FIELDS: readonly (keyof EngineCounts)[] = ['conversations', 'agents', 'jobs', 'instructions', 'parts', 'connectors'];

function parseBody(reply: EngineReply): Record<string, unknown> | null {
  try {
    const body: unknown = JSON.parse(reply.body.toString('utf8') || 'null');
    return body && typeof body === 'object' ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function enginePartitions(deps: EnginePartitionsDeps): EnginePartitions {
  const call = async (what: string, request: EngineRequest): Promise<Record<string, unknown>> => {
    if (!(await deps.link.ready(PARTITION_READY_MS))) {
      const gate = deps.link.gate();
      deps.log('engine partition call held', { what, gate: gate?.code ?? null });
      throw new SyncError(gate?.code ?? 'ENGINE_STARTING', gate?.code !== 'ENGINE_FAILED');
    }
    let reply: EngineReply;
    try {
      reply = await deps.request({ ...request, headers: { 'content-type': 'application/json', ...request.headers }, timeoutMs: request.timeoutMs ?? 60_000 });
    } catch (error) {
      deps.log('engine partition call failed', { what, reason: (error as Error).message });
      throw new UnsureError('ENGINE_STARTING');
    }
    const body = parseBody(reply);
    if (reply.status >= 200 && reply.status < 300) return body ?? {};
    const code = typeof body?.code === 'string' ? body.code : 'ENGINE_FAILED';
    deps.log('engine partition call refused', { what, status: reply.status, code });
    throw new (reply.status >= 500 && code !== 'ENGINE_STARTING' ? UnsureError : SyncError)(code, reply.status !== 400);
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
    counts: async (partition) => {
      const body = await call('counts', { method: 'GET', path: `/engine/partitions/${encodeURIComponent(partition)}/counts`, timeoutMs: 10_000 });
      const counts = {} as EngineCounts;
      for (const field of COUNT_FIELDS) {
        const value = body[field];
        counts[field] = typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
      }
      return counts;
    },
    keysQuiet: async (partition) => {
      await call('keys quiet', { method: 'POST', path: `/engine/partitions/${encodeURIComponent(partition)}/keys-quiet`, timeoutMs: KEY_SET_MS });
    },
    keySet: async (partition, { namespace, vendor }) => {
      await call('key set', { method: 'POST', path: `/engine/partitions/${encodeURIComponent(partition)}/key-set`, body: JSON.stringify({ namespace, vendor }), timeoutMs: KEY_SET_MS });
    },
  };
}

/** How long the app waits for the keys in the cloud; the sidecar gives up asking before (hosts/mac/sync/keys.py ASK_WAIT_S). */
const IN_CLOUD_MS = 10_000;

/** What the sidecar knows of the partition's vendor keys in the cloud; null while it can't say. `ask`: it asks the cloud once more before. */
export type VendorKeysInCloudOf = (partition: Partition, ask?: boolean) => Promise<VendorKeysInCloud | null>;

export function vendorKeysInCloud({ link, request, log }: EnginePartitionsDeps): VendorKeysInCloudOf {
  return async (partition, ask = false) => {
    if (link.gate()) return null;
    try {
      const reply = await request({ method: 'GET', path: `/engine/partitions/${encodeURIComponent(partition)}/keys-in-cloud${ask ? '?ask=1' : ''}`, timeoutMs: IN_CLOUD_MS });
      const body = reply.status === 200 ? parseBody(reply) : null;
      if (Array.isArray(body?.keys)) {
        const keys = body.keys.filter((k): k is VendorKeyName => !!k && typeof k === 'object' && typeof k.namespace === 'string' && typeof k.vendor === 'string');
        return { keys, answered: body.answered === null ? null : body.answered === true };
      }
      log('engine vendor keys unknown', { status: reply.status });
    } catch (error) {
      log('engine vendor keys unknown', { reason: (error as Error).message });
    }
    return null;
  };
}
