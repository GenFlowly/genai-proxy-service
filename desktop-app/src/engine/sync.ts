import type { HostIdentity, HostUser } from '../facade/types';
import type { LogFields } from '../runner/log';
import type { Account, Partition } from '../store/buildStore';
import { LOCAL_PARTITION } from '../store/buildStore';
import type { AttachableVendorKeys } from '../runner/secrets';
import { type AttachKey, type AttachOffer, confirmedReplacements, type PartitionInfo, type SyncStatus, vendorKeysToAttach } from '../sync/syncEngine';
import type { EngineCounts, EnginePartitions } from './partitions';
import type { EngineReply, EngineRequest } from './unixHttp';

/** The sidecar's sync routes (hosts/mac/sync/routes.py, UA-630). */
export const SYNC_ACCOUNT_PATH = '/engine/sync/account';
export const SYNC_NOW_PATH = '/engine/sync/now';
export const SYNC_CHANGED_PATH = '/engine/sync/changed';
export const SYNC_STATUS_PATH = '/engine/sync/status';

/** What `POST /engine/sync/account` carries on every identity change: who the app is, this Mac, and how the sidecar reaches our API as it. */
export interface SyncAccountBody {
  mode: HostIdentity['mode'];
  partition: string | null;
  user: { id: string; name: string; email?: string | null } | null;
  appVersion: string;
  runnerId: string;
  /** This Mac's name, for the server's `macKeys` (which Mac holds a Mac-run server's secrets). */
  deviceName: string;
  apiOrigin: string;
}

/** What a sync run leaves for the vault (`POST /host/sync-keys`): the account, the keys and server secrets removed there, and whether a settings snapshot came. */
export interface SyncKeysPosted {
  account: string;
  removedKeys: string[];
  removedServers: { id: string; secretNames: string[] }[];
}

export interface EngineSyncDeps {
  request(request: EngineRequest): Promise<EngineReply>;
  identity(): HostIdentity;
  appVersion: string;
  runnerId: string;
  deviceName: string;
  apiOrigin: string;
  log(event: string, fields?: LogFields): void;
  /** The sidecar's side of attach, removal and counts; with the store below, the bridge's attach, remove and partitions. */
  partitions?: EnginePartitions;
  /** The Build store's account registry (and its own rows of a partition, moved or removed with the sidecar's). */
  store?: Pick<import('../store/buildStore').BuildStore, 'upsertAccount' | 'account' | 'accounts' | 'attachPartition' | 'removePartition'>;
  /** Signs the account in use out before its data goes. */
  signOut?(): Promise<unknown>;
  /** The keys this Mac holds for the local partition's connectors, for the attach offer. */
  attachKeys?(): Promise<AttachKey[]>;
  /** The vault's vendor keys, named in the offer after the connectors' and moved with the sidecar's rows (UA-666). */
  vendorKeys?: AttachableVendorKeys;
}

const SIGNED_OUT: SyncStatus = {
  account: null, phase: 'signedOut', online: false, lastSyncAt: null, pendingCount: 0, lastError: null, nextRetryAt: null,
  local: { conversations: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 }, offer: null, detached: false,
};

export function accountBody(identity: HostIdentity, deps: Pick<EngineSyncDeps, 'appVersion' | 'runnerId' | 'deviceName' | 'apiOrigin'>): SyncAccountBody {
  const partition = identity.mode === 'none' ? null : identity.mode === 'local' ? 'local' : identity.user.id;
  const user = identity.mode === 'signedIn' || identity.mode === 'cached' ? { id: identity.user.id, name: identity.user.name, email: identity.user.email ?? null } : null;
  return { mode: identity.mode, partition, user, appVersion: deps.appVersion, runnerId: deps.runnerId, deviceName: deps.deviceName, apiOrigin: deps.apiOrigin };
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

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

/**
 * The sync client in the sidecar, as the app drives it (UA-630): the identity goes down on every
 * change and again whenever the sidecar comes up (it keeps nothing across a restart), Sync now and
 * the status are its routes, and every status change it posts on `POST /host/sync-status` arrives
 * through `statusPosted`. While the sidecar can't be reached the last status stands. The attach
 * offer is Electron's: raised on a local-to-signed-in change from the sidecar's counts and merged
 * into the status the page sees; attach, remove and the accounts list go to the sidecar's partition
 * routes with the Build store's own rows alongside, never through the TypeScript SyncEngine.
 */
export class EngineSync {
  private current: SyncStatus = SIGNED_OUT;
  private offer: AttachOffer | null = null;
  private previousMode: HostIdentity['mode'];
  private readonly listeners: ((status: SyncStatus) => void)[] = [];
  private readonly offerListeners: ((offer: AttachOffer) => void)[] = [];
  private readonly keysListeners: ((posted: SyncKeysPosted) => void)[] = [];

  constructor(private readonly deps: EngineSyncDeps) {
    this.previousMode = deps.identity().mode;
  }

  /** The last status the sidecar gave or posted, with the offer Electron holds. */
  status(): SyncStatus {
    return { ...this.current, offer: this.offer };
  }

  onStatus(listener: (status: SyncStatus) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  /** Hears the attach offer the moment a sign-in raises it. */
  onAttachOffer(listener: (offer: AttachOffer) => void): () => void {
    this.offerListeners.push(listener);
    return () => {
      const at = this.offerListeners.indexOf(listener);
      if (at >= 0) this.offerListeners.splice(at, 1);
    };
  }

  /** Hears what a sync run left for the vault: the connector keys to upload, the keys and secrets to forget. */
  onKeys(listener: (posted: SyncKeysPosted) => void): () => void {
    this.keysListeners.push(listener);
    return () => {
      const at = this.keysListeners.indexOf(listener);
      if (at >= 0) this.keysListeners.splice(at, 1);
    };
  }

  /** Who the app is now, to the sidecar; also what a sidecar that just came up needs to hear. A sign-in from This Mac raises the offer. */
  async identityChanged(): Promise<void> {
    const identity = this.deps.identity();
    const previous = this.previousMode;
    this.previousMode = identity.mode;
    if (identity.mode !== 'signedIn' && identity.mode !== 'cached') this.offer = null;
    if (identity.mode === 'signedIn') this.deps.store?.upsertAccount({ id: identity.user.id, kind: 'customer', displayName: identity.user.name });
    const body = accountBody(identity, this.deps);
    const reply = await this.call('POST', SYNC_ACCOUNT_PATH, body);
    if (reply === null) return;
    if (reply.status !== 200) {
      this.deps.log('engine sync account refused', { status: reply.status, mode: body.mode });
      return;
    }
    if (previous === 'local' && identity.mode === 'signedIn') await this.raiseOffer(identity.user);
  }

  engineReady(): Promise<void> {
    // The sidecar restarted: no transition to read an offer from.
    this.previousMode = this.deps.identity().mode;
    return this.identityChanged();
  }

  /** Sync now: the sidecar runs once more (a halted one too) and answers the status after it. */
  async syncNow(): Promise<SyncStatus> {
    await this.call('POST', SYNC_NOW_PATH);
    return this.status();
  }

  /** Something this Mac holds that the sidecar doesn't see changed (a Mac-run server's secret): a run follows as after a write. */
  localChanged(): void {
    void this.call('POST', SYNC_CHANGED_PATH);
  }

  /** The status asked of the sidecar; the last known one when it can't answer. */
  async fetchStatus(): Promise<SyncStatus> {
    await this.call('GET', SYNC_STATUS_PATH);
    return this.status();
  }

  /** `POST /host/sync-status`: the sidecar's status whenever it changed. */
  statusPosted(status: unknown): void {
    if (!isStatus(status)) {
      this.deps.log('engine sync status unreadable');
      return;
    }
    this.take(status);
  }

  /** `POST /host/sync-keys`: a run moved the settings; the vault's work follows in Electron. */
  keysPosted(body: unknown): void {
    const posted = body && typeof body === 'object' ? body as Record<string, unknown> : null;
    if (!posted || typeof posted.account !== 'string') {
      this.deps.log('engine sync keys unreadable');
      return;
    }
    const removedServers = (Array.isArray(posted.removedServers) ? posted.removedServers : [])
      .filter((s): s is { id: string; secretNames: unknown } => !!s && typeof s === 'object' && typeof (s as { id?: unknown }).id === 'string')
      .map((s) => ({ id: s.id, secretNames: strings(s.secretNames) }));
    const message = { account: posted.account, removedKeys: strings(posted.removedKeys), removedServers };
    for (const listener of this.keysListeners) listener(message);
  }

  /**
   * Attaches This Mac's data to the account (design rule 2): the sidecar's rows first (a refusal,
   * PARTITION_BUSY, leaves everything as it was; the sidecar syncs them itself), then the Build
   * store's own. The offer is answered.
   */
  async attachLocalData(): Promise<{ rows: number }> {
    const partition = this.accountPartition();
    if (!partition || !this.deps.partitions || !this.deps.store) throw new Error('Not signed in.');
    const moved = await this.deps.partitions.attach(LOCAL_PARTITION, partition);
    // The sidecar moved the keys' name rows; the values follow at once (UA-666), else the account's turns find none and no key goes up.
    const keys = await this.deps.vendorKeys?.move(LOCAL_PARTITION, partition, confirmedReplacements(this.offer));
    this.deps.store.upsertAccount({ id: LOCAL_PARTITION, kind: 'local', displayName: 'This Mac' });
    const store = this.deps.store.attachPartition(LOCAL_PARTITION, partition);
    this.offer = null;
    this.deps.log('local data attached', { account: partition, rows: moved.rows + store.rows, ...(keys && { keys: keys.moved }) });
    this.emit();
    return { rows: moved.rows + store.rows };
  }

  /** Keep apart: the question goes away until the next sign-in. */
  dismissAttachOffer(): void {
    if (!this.offer) return;
    this.offer = null;
    this.deps.log('local data kept apart');
    this.emit();
  }

  /** Every account with data on this Mac, with how much the sidecar holds for it. */
  async partitions(): Promise<PartitionInfo[]> {
    const current = this.accountPartition();
    const accounts = (this.deps.store?.accounts() ?? []).filter((account: Account) => account.kind === 'customer');
    const unsynced = accounts.some((account) => account.id === current) ? await this.unsynced(current!) : null;
    return Promise.all(accounts.map(async (account) => {
      const counts = await this.counts(account.id);
      return {
        id: account.id,
        displayName: account.displayName,
        attachedAt: account.attachedAt,
        current: account.id === current,
        counts: { conversations: counts.conversations, messages: 0, agents: counts.agents, localAgents: counts.agents, jobs: counts.jobs, instructions: counts.instructions, parts: counts.parts, connectors: counts.connectors },
        unsynced: account.id === current ? unsynced : null,
      };
    }));
  }

  /**
   * How many changes of the account in use the cloud doesn't have. The sidecar tells it of no other
   * account, and that nothing waits proves something only after a sync that ended well.
   */
  private async unsynced(accountId: string): Promise<number | null> {
    const reply = await this.call('GET', SYNC_STATUS_PATH);
    if (!reply?.taken || this.current.account !== accountId) return null;
    const { pendingCount, phase, lastSyncAt, lastError } = this.current;
    if (pendingCount > 0) return pendingCount;
    return phase === 'idle' && lastSyncAt && !lastError ? 0 : null;
  }

  /** Removes an account's data from this Mac (design rule 3): the sidecar's rows first, then the store's; the account in use is signed out before. */
  async removeAccountData(accountId: string): Promise<void> {
    const account = this.deps.store?.account(accountId);
    if (!account || account.kind !== 'customer' || !this.deps.partitions) throw new Error('Not an account on this Mac.');
    await this.deps.partitions.remove(accountId);
    if (accountId === this.accountPartition()) await this.deps.signOut?.();
    this.deps.store?.removePartition(accountId);
    this.deps.log('account data removed', { account: accountId });
    this.emit();
  }

  private accountPartition(): Partition | null {
    const identity = this.deps.identity();
    return identity.mode === 'signedIn' || identity.mode === 'cached' ? identity.user.id : null;
  }

  private async counts(partition: Partition): Promise<EngineCounts> {
    try {
      return await this.deps.partitions!.counts(partition);
    } catch (error) {
      this.deps.log('engine counts unavailable', { partition, reason: (error as Error).message });
      return { conversations: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 };
    }
  }

  /** What the first sign-in offers to attach: the sidecar's counts of This Mac's rows, with the keys this Mac holds for them. */
  private async raiseOffer(user: HostUser): Promise<void> {
    if (!this.deps.partitions) return;
    const counts = await this.counts(LOCAL_PARTITION);
    const identity = this.deps.identity();
    if (identity.mode !== 'signedIn' || identity.user.id !== user.id) return;
    const { conversations, agents, jobs, instructions, parts, connectors } = counts;
    if (conversations + agents + jobs + instructions + parts + connectors === 0) return;
    const keys = [...await this.deps.attachKeys?.().catch(() => []) ?? [], ...vendorKeysToAttach(this.deps.vendorKeys, LOCAL_PARTITION, user.id)];
    this.offer = { account: user, conversations, agents, jobs, instructions, parts, connectors, keys };
    this.deps.log('attach offered', { conversations, agents, jobs, instructions, parts, connectors, from: 'engine' });
    for (const listener of this.offerListeners) listener(this.offer);
    this.emit();
  }

  private take(status: SyncStatus): void {
    this.current = status;
    this.emit();
  }

  private emit(): void {
    const status = this.status();
    for (const listener of this.listeners) listener(status);
  }

  /** One call to the sidecar; a 200 with a status in it is taken. Null when the engine isn't running. */
  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; taken: boolean } | null> {
    let reply: EngineReply;
    try {
      reply = await this.deps.request({ method, path, ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), timeoutMs: 120_000 });
    } catch (error) {
      this.deps.log('engine sync call failed', { path, message: String((error as Error).message).slice(0, 200) });
      return null;
    }
    const parsed = reply.status === 200 ? parseJson(reply.body.toString('utf8')) : null;
    const taken = isStatus(parsed);
    if (taken) this.take(parsed);
    return { status: reply.status, taken };
  }
}
