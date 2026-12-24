import type { HostIdentity } from '../facade/types';
import type { LogFields } from '../runner/log';
import type { SyncStatus } from '../sync/syncEngine';
import type { EngineReply, EngineRequest } from './unixHttp';

/** The sidecar's sync routes (hosts/mac/sync/routes.py, UA-630). */
export const SYNC_ACCOUNT_PATH = '/engine/sync/account';
export const SYNC_NOW_PATH = '/engine/sync/now';
export const SYNC_STATUS_PATH = '/engine/sync/status';

/** What `POST /engine/sync/account` carries on every identity change: who the app is, and how the sidecar reaches our API as it. */
export interface SyncAccountBody {
  mode: HostIdentity['mode'];
  partition: string | null;
  user: { id: string; name: string; email?: string | null } | null;
  appVersion: string;
  runnerId: string;
  apiOrigin: string;
}

export interface EngineSyncDeps {
  request(request: EngineRequest): Promise<EngineReply>;
  identity(): HostIdentity;
  appVersion: string;
  runnerId: string;
  apiOrigin: string;
  log(event: string, fields?: LogFields): void;
}

const SIGNED_OUT: SyncStatus = {
  account: null, phase: 'signedOut', online: false, lastSyncAt: null, pendingCount: 0, lastError: null, nextRetryAt: null,
  local: { conversations: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 }, offer: null, detached: false,
};

export function accountBody(identity: HostIdentity, deps: Pick<EngineSyncDeps, 'appVersion' | 'runnerId' | 'apiOrigin'>): SyncAccountBody {
  const partition = identity.mode === 'none' ? null : identity.mode === 'local' ? 'local' : identity.user.id;
  const user = identity.mode === 'signedIn' || identity.mode === 'cached' ? { id: identity.user.id, name: identity.user.name, email: identity.user.email ?? null } : null;
  return { mode: identity.mode, partition, user, appVersion: deps.appVersion, runnerId: deps.runnerId, apiOrigin: deps.apiOrigin };
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function isStatus(value: unknown): value is SyncStatus {
  return !!value && typeof value === 'object' && typeof (value as SyncStatus).phase === 'string' && typeof (value as SyncStatus).pendingCount === 'number';
}

/**
 * The sync client in the sidecar, as the app drives it (UA-630): the identity goes down on every
 * change and again whenever the sidecar comes up (it keeps nothing across a restart), Sync now and
 * the status are its routes, and every status change it posts on `POST /host/sync-status` arrives
 * through `statusPosted`. While the sidecar can't be reached the last status stands.
 */
export class EngineSync {
  private current: SyncStatus = SIGNED_OUT;
  private readonly listeners: ((status: SyncStatus) => void)[] = [];

  constructor(private readonly deps: EngineSyncDeps) {}

  /** The last status the sidecar gave or posted. */
  status(): SyncStatus {
    return this.current;
  }

  onStatus(listener: (status: SyncStatus) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  /** Who the app is now, to the sidecar; also what a sidecar that just came up needs to hear. */
  async identityChanged(): Promise<void> {
    const body = accountBody(this.deps.identity(), this.deps);
    const reply = await this.call('POST', SYNC_ACCOUNT_PATH, body);
    if (reply === null) return;
    if (reply.status !== 200) this.deps.log('engine sync account refused', { status: reply.status, mode: body.mode });
  }

  engineReady(): Promise<void> {
    return this.identityChanged();
  }

  /** Sync now: the sidecar runs once more (a halted one too) and answers the status after it. */
  async syncNow(): Promise<SyncStatus> {
    await this.call('POST', SYNC_NOW_PATH);
    return this.current;
  }

  /** The status asked of the sidecar; the last known one when it can't answer. */
  async fetchStatus(): Promise<SyncStatus> {
    await this.call('GET', SYNC_STATUS_PATH);
    return this.current;
  }

  /** `POST /host/sync-status`: the sidecar's status whenever it changed. */
  statusPosted(status: unknown): void {
    if (!isStatus(status)) {
      this.deps.log('engine sync status unreadable');
      return;
    }
    this.take(status);
  }

  private take(status: SyncStatus): void {
    this.current = status;
    for (const listener of this.listeners) listener(status);
  }

  /** One call to the sidecar; a 200 with a status in it is taken. Null when the engine isn't running. */
  private async call(method: string, path: string, body?: unknown): Promise<{ status: number } | null> {
    let reply: EngineReply;
    try {
      reply = await this.deps.request({ method, path, ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), timeoutMs: 120_000 });
    } catch (error) {
      this.deps.log('engine sync call failed', { path, message: String((error as Error).message).slice(0, 200) });
      return null;
    }
    if (reply.status === 200) {
      const parsed = parseJson(reply.body.toString('utf8'));
      if (isStatus(parsed)) this.take(parsed);
    }
    return { status: reply.status };
  }
}
