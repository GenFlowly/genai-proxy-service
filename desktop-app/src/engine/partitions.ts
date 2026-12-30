import type { EngineLink } from '../facade/relay';
import { describeError, LogFields } from '../runner/log';
import type { VendorKeyName } from '../runner/secrets';
import type { Partition } from '../store/buildStore';
import { SyncError, UnsureError } from '../sync/syncError';
import { dropUnreadCopy } from './buildImport';
import { noteRemoval } from './removals';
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
  /** Moves the partition's rows, but for those of its vendor keys (`keySet`); answers how many item rows moved. */
  attach(from: Partition, to: Partition): Promise<{ rows: number }>;
  /** The rows go; from then on the sidecar takes nobody as signed in to the partition's account until the app was signed out of it. */
  remove(partition: Partition): Promise<void>;
  /** While the sidecar can't run (ENGINE_FAILED), its next start is left to delete the rows, before anything else. False, and nothing noted, at any other time. @throws REMOVALS_UNREADABLE, with nothing changed. */
  removeLater(partition: Partition): boolean;
  /** Waits until removed rows can't be read in the sidecar's file any more, for a while at most: what is left then goes later. */
  erased(): Promise<void>;
  /** `withinMs` bounds the whole answer, a sidecar that is starting included. */
  counts(partition: Partition, withinMs?: number): Promise<EngineCounts>;
  /** Waits until none of the account's keys is on its way up or down. @throws ENGINE_STARTING when that takes too long. */
  keysQuiet(partition: Partition): Promise<void>;
  /** The partition's row of a vendor key takes over what This Mac's says of it and is set on this Mac now, once none of the account's keys is on its way up or down. */
  keySet(partition: Partition, key: VendorKeyName): Promise<void>;
  /** The address the partition's vector DB token was saved with, once no save of the two is under way; null without one. */
  keyAddress(partition: Partition, vendor: string): Promise<string | null>;
}

export interface VendorKeysInCloud {
  /** Those the cloud has a copy of as they are here. */
  keys: VendorKeyName[];
  /** Whether the cloud said since the sign-in which it has: without, it may have others too. Null while it is being asked for the first time. */
  answered: boolean | null;
}

/** How long an attach, a removal or a count waits for a sidecar that is starting. */
export const PARTITION_READY_MS = 15_000;
const COUNTS_TIMEOUT_MS = 10_000;
/** How long the app waits for `keysQuiet` and `keySet`; the sidecar gives up before (hosts/mac/sync/keys.py SET_HERE_WAIT_S). */
export const KEY_SET_MS = 45_000;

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

export function enginePartitions(deps: EnginePartitionsDeps & { dataDir: string }): EnginePartitions {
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
      deps.log('engine partition call failed', { what, error: describeError(error) });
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
      dropUnreadCopy(deps.dataDir);
      deps.log('engine partition removed', { partition });
    },
    removeLater: (partition) => {
      if (deps.link.gate()?.code !== 'ENGINE_FAILED') return false;
      noteRemoval(deps.dataDir, partition);
      dropUnreadCopy(deps.dataDir);
      deps.log('engine partition goes at the next start', { partition });
      return true;
    },
    erased: async () => {
      const said = await call('erased', { method: 'GET', path: '/engine/partitions/erased' }).catch(() => null);
      if (said?.erased !== true) deps.log('engine partition not erased yet', {});
    },
    counts: async (partition, withinMs) => {
      const request = { method: 'GET', path: `/engine/partitions/${encodeURIComponent(partition)}/counts`, timeoutMs: withinMs ?? COUNTS_TIMEOUT_MS };
      const answer = call('counts', request, withinMs);
      const body = withinMs === undefined ? await answer : await within(answer, withinMs);
      const counts = { onlyHere: isCount(body.onlyHere) ? body.onlyHere : null } as EngineCounts;
      for (const field of COUNT_FIELDS) counts[field] = isCount(body[field]) ? body[field] : 0;
      return counts;
    },
    keysQuiet: async (partition) => {
      await call('keys quiet', { method: 'POST', path: `/engine/partitions/${encodeURIComponent(partition)}/keys-quiet`, timeoutMs: KEY_SET_MS });
    },
    keySet: async (partition, { namespace, vendor }) => {
      await call('key set', { method: 'POST', path: `/engine/partitions/${encodeURIComponent(partition)}/key-set`, body: JSON.stringify({ namespace, vendor }), timeoutMs: KEY_SET_MS });
    },
    keyAddress: async (partition, vendor) => {
      const { address } = await call('key address', { method: 'GET', path: `/engine/partitions/${encodeURIComponent(partition)}/key-address/${encodeURIComponent(vendor)}`, timeoutMs: COUNTS_TIMEOUT_MS });
      return typeof address === 'string' && address ? address : null;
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
      log('engine vendor keys unknown', { error: describeError(error) });
    }
    return null;
  };
}
