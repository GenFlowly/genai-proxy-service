import type { HostIdentity, HostUser } from '../facade/types';
import { describeError, LogFields } from '../runner/log';
import type { Account, Partition } from '../store/buildStore';
import { LOCAL_PARTITION } from '../store/buildStore';
import { type Attachable, LocalAttach } from '../sync/attach';
import type { AttachOffer, PartitionInfo, SyncStatus } from '../sync/syncEngine';
import { KeysRefused } from '../sync/syncError';
import type { EngineCounts, EnginePartitions } from './partitions';
import type { EngineReply, EngineRequest } from './unixHttp';

/** The sidecar's sync routes (hosts/mac/sync/routes.py, UA-630). */
export const SYNC_ACCOUNT_PATH = '/engine/sync/account';
export const SYNC_NOW_PATH = '/engine/sync/now';
export const SYNC_CHANGED_PATH = '/engine/sync/changed';
export const SYNC_STATUS_PATH = '/engine/sync/status';

/** What `POST /engine/sync/account` carries on every identity change: who the app is, and this Mac. The sidecar reaches our API through the host socket alone (cloud.ts). */
export interface SyncAccountBody {
  mode: HostIdentity['mode'];
  partition: string | null;
  user: { id: string; name: string; email?: string | null } | null;
  runnerId: string;
  /** This Mac's name, for the server's `macKeys` (which Mac holds a Mac-run server's secrets). */
  deviceName: string;
  /** The accounts the app has a line for. */
  accounts?: string[];
  /** The account's data was removed and the app isn't signed out of it yet: the sidecar does nothing for it. */
  leaving?: true;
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
  /** The account in use is gone from the server: nothing is attached to it. */
  detached?(): boolean;
  runnerId: string;
  deviceName: string;
  log(event: string, fields?: LogFields): void;
  /** The sidecar's side of attach, removal and counts; with the store below, the bridge's attach, remove and partitions. */
  partitions?: EnginePartitions;
  /** The Build store's account registry (and its own rows of a partition, moved or removed with the sidecar's). */
  store?: Pick<import('../store/buildStore').BuildStore, 'upsertAccount' | 'account' | 'accounts' | 'attachPartition' | 'removePartition'>;
  /** Signs the account in use out before its data goes. */
  signOut?(): Promise<unknown>;
  /** The data of the account in use was removed: until the app is signed out of it, `leaving` is true, also after a restart, since a sync would bring everything back. */
  leave?(account: Partition): void;
  leaving?(): boolean;
  /** The keys an attach takes along, and what its connectors are allowed here. */
  attachable?: Attachable;
  /** An attach to the account ended, one way or the other: the keys that waited for that can go up. */
  attachEnded?(account: Partition): void;
  /** How many vendor keys This Mac has: a Sync that stopped may have left them without data. */
  vendorKeysHere?(): number;
  /** Registers this Mac with the account in use where that got no answer before. Whether it is registered now. */
  registerAgain?(): Promise<boolean>;
}

/** Every status of a run says that this Mac isn't registered: one that couldn't be is tried again after this. */
export const REGISTER_AGAIN_MS = 60_000;

const SIGNED_OUT: SyncStatus = {
  account: null, phase: 'signedOut', online: false, lastSyncAt: null, pendingCount: 0, lastError: null, nextRetryAt: null,
  local: { conversations: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 }, offer: null, detached: false,
};

export function accountBody(identity: HostIdentity, deps: Pick<EngineSyncDeps, 'runnerId' | 'deviceName'>): SyncAccountBody {
  const partition = identity.mode === 'none' ? null : identity.mode === 'local' ? 'local' : identity.user.id;
  const user = identity.mode === 'signedIn' || identity.mode === 'cached' ? { id: identity.user.id, name: identity.user.name, email: identity.user.email ?? null } : null;
  return { mode: identity.mode, partition, user, runnerId: deps.runnerId, deviceName: deps.deviceName };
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
  /** The `seq` of `current`. */
  private latest = 0;
  private offer: AttachOffer | null = null;
  private previousMode: HostIdentity['mode'];
  /** Who signed in from This Mac and wasn't asked yet, since it couldn't be told what to ask. */
  private unasked: HostUser | null = null;
  private registering = false;
  /** When this Mac may be registered again: never once that worked, since a refusal after it is about something else. */
  private registerFrom = 0;
  private readonly listeners: ((status: SyncStatus) => void)[] = [];
  private readonly offerListeners: ((offer: AttachOffer) => void)[] = [];
  private readonly keysListeners: ((posted: SyncKeysPosted) => void)[] = [];
  /** "Sync this Mac"; null without the sidecar's partitions and the store. */
  readonly attach: LocalAttach | null;

  constructor(private readonly deps: EngineSyncDeps) {
    this.previousMode = deps.identity().mode;
    const { partitions, store, attachable, identity, detached, log } = deps;
    this.attach = partitions && store ? new LocalAttach({ engine: () => partitions, store, identity, ...(detached && { detached }), ...(attachable && { attachable }), log }) : null;
  }

  /** The last status the sidecar gave or posted, with the offer Electron holds. */
  status(): SyncStatus {
    return { ...this.current, local: { ...this.current.local, vendorKeys: this.deps.vendorKeysHere?.() }, offer: this.offer };
  }

  onStatus(listener: (status: SyncStatus) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  /** Hears the attach offer the moment a sign-in raises it, or the person asks for it again. */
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
    this.registering = false;
    this.registerFrom = 0;
    if (identity.mode !== 'signedIn' && identity.mode !== 'cached') this.offer = null;
    if (identity.mode === 'signedIn') this.deps.store?.upsertAccount({ id: identity.user.id, kind: 'customer', displayName: identity.user.name });
    const body: SyncAccountBody = { ...accountBody(identity, this.deps), ...(this.deps.store && { accounts: this.accounts().map((account) => account.id) }), ...(this.accountPartition() && this.deps.leaving?.() && { leaving: true }) };
    const reply = await this.call('POST', SYNC_ACCOUNT_PATH, body);
    if (reply === null) return;
    if (reply.status !== 200) {
      this.deps.log('engine sync account refused', { status: reply.status, mode: body.mode });
      return;
    }
    if (previous !== 'local' || identity.mode !== 'signedIn') return;
    this.unasked = identity.user;
    await this.askUnasked();
  }

  /** The first ask for the account's keys has ended. Where the cloud doesn't know this Mac, that is mended first and the sidecar asks anew. */
  private async keysAsked({ account, unregistered }: SyncStatus): Promise<void> {
    if (unregistered && this.registering) return;
    if (unregistered && Date.now() >= this.registerFrom) {
      this.registering = true;
      const registered = await this.deps.registerAgain?.().catch(() => false) ?? false;
      if (this.accountPartition() !== account) return;
      if (registered) await this.call('POST', SYNC_CHANGED_PATH);
      this.registering = false;
      this.registerFrom = registered ? Infinity : Date.now() + REGISTER_AGAIN_MS;
      if (registered) return;
    }
    if (account === this.unasked?.id) await this.askUnasked();
  }

  /** The question of a sign-in; one that can't be asked yet waits until the cloud was asked for the account's keys. */
  private async askUnasked(): Promise<void> {
    const user = this.unasked;
    if (!user) return;
    this.unasked = null;
    await this.raiseOffer(user).catch((error: Error) => {
      this.deps.log('attach not offered yet', { error: describeError(error) });
      if (!this.offer && this.accountPartition() === user.id) this.unasked = user;
    });
  }

  async engineReady(): Promise<void> {
    // The sidecar restarted: no transition to read an offer from, and its statuses count anew.
    this.previousMode = this.deps.identity().mode;
    this.latest = 0;
    return this.identityChanged();
  }

  /** Sync now: the sidecar runs once more (a halted one too) and answers the status after it. */
  async syncNow(): Promise<SyncStatus> {
    await this.call('POST', SYNC_NOW_PATH);
    return this.status();
  }

  /** Something this Mac holds that the sidecar doesn't see changed (a Mac-run server's secret, its registration): a run follows as after a write. */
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
    if (this.take(status) && status.keysAsked) void this.keysAsked(status);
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

  /** Attaches This Mac's data to the account as the offer said (sync/attach.ts); the sidecar syncs its rows itself. Whatever stops it leaves the offer, and answering it again goes on from there. */
  async attachLocalData(): Promise<{ rows: number }> {
    const { offer, attach } = this;
    const account = this.accountPartition();
    if (!attach || !account || offer?.account.id !== account) throw new Error('Nothing is offered to this account.');
    try {
      const moved = await attach.run(account, offer.keys);
      if (this.offer === offer) this.offer = null;
      this.emit();
      return moved;
    } catch (error) {
      if (error instanceof KeysRefused) await this.offerAttach().catch(() => undefined);
      throw error;
    } finally {
      this.deps.attachEnded?.(account);
      // The rows, and the vendor keys that waited for it.
      void this.syncNow();
    }
  }

  /** Asks again, with what is here now: the Account page's Sync, or an offer that is no longer true. @throws ENGINE_STARTING while the sidecar can't tell what is here. */
  async offerAttach(): Promise<void> {
    const identity = this.deps.identity();
    if (identity.mode !== 'signedIn' && identity.mode !== 'cached') return;
    await this.raiseOffer(identity.user, true);
    this.unasked = null;
  }

  /** Keep apart: the question goes away until the next sign-in. */
  dismissAttachOffer(): void {
    if (!this.offer) return;
    this.offer = null;
    this.deps.log('local data kept apart');
    this.emit();
  }

  /**
   * Every account with data on this Mac, with what the sidecar holds for it and how much of that the
   * cloud doesn't have; both null when it doesn't answer (`withinMs`: for a question someone waits for).
   */
  async partitions(withinMs?: number): Promise<PartitionInfo[]> {
    const current = this.accountPartition();
    return Promise.all(this.accounts().map(async (account) => {
      const counts = await this.counts(account.id, withinMs);
      return {
        id: account.id,
        displayName: account.displayName,
        attachedAt: account.attachedAt,
        current: account.id === current,
        counts: counts && { conversations: counts.conversations, projects: counts.projects, messages: 0, agents: counts.agents, localAgents: counts.agents, jobs: counts.jobs, instructions: counts.instructions, parts: counts.parts, connectors: counts.connectors },
        unsynced: counts && counts.onlyHere,
      };
    }));
  }

  /** Removes an account's data from this Mac (design rule 3): the sidecar's rows first (it ends the account's sync before), then the account in use is signed out, then the store's go.
   * With a sidecar that can't run, its rows go at its next start (`later`), and the store's at once: no start in between may copy them for the sidecar again.
   * The account in use stays on the list until it is signed out: where that fails, it can be removed again. */
  async removeAccountData(accountId: string): Promise<{ later: boolean }> {
    const account = this.deps.store?.account(accountId);
    if (!account || account.kind !== 'customer' || !this.deps.partitions) throw new Error('Not an account on this Mac.');
    const later = this.deps.partitions.removeLater(accountId);
    if (later) {
      this.deps.store?.removePartition(accountId);
      if (accountId === this.accountPartition()) this.deps.store?.upsertAccount({ id: accountId, kind: 'customer', displayName: account.displayName });
    } else await this.deps.partitions.remove(accountId);
    if (accountId === this.accountPartition()) {
      this.deps.leave?.(accountId);
      await this.deps.signOut?.();
    }
    this.deps.store?.removePartition(accountId);
    this.deps.log('account data removed', { account: accountId, later });
    this.emit();
    return { later };
  }

  /** After removeAccountData: what went can't be read in the sidecar's file any more, or goes later. */
  async erased(): Promise<void> {
    await this.deps.partitions?.erased();
  }

  private accounts(): Account[] {
    return (this.deps.store?.accounts() ?? []).filter((account: Account) => account.kind === 'customer');
  }

  private accountPartition(): Partition | null {
    const identity = this.deps.identity();
    return identity.mode === 'signedIn' || identity.mode === 'cached' ? identity.user.id : null;
  }

  private async counts(partition: Partition, withinMs?: number): Promise<EngineCounts | null> {
    if (!this.deps.partitions) return null;
    try {
      return await this.deps.partitions.counts(partition, withinMs);
    } catch (error) {
      this.deps.log('engine counts unavailable', { partition, error: describeError(error) });
      return null;
    }
  }

  /** What there is to attach: the sidecar's counts of This Mac's rows, with the keys this Mac holds for them. Vendor keys alone are only asked about when the person `wants` it. */
  private async raiseOffer(user: HostUser, wants = false): Promise<void> {
    if (!this.attach) return;
    const { conversations, agents, jobs, instructions, parts, connectors } = await this.deps.partitions!.counts(LOCAL_PARTITION);
    const some = conversations + agents + jobs + instructions + parts + connectors > 0;
    if (!some && !wants) return;
    const keys = await this.attach.offer(user.id);
    if (!some && !keys.length) return;
    if (this.accountPartition() !== user.id || this.deps.detached?.()) return;
    this.offer = { account: user, conversations, agents, jobs, instructions, parts, connectors, keys };
    this.deps.log('attach offered', { conversations, agents, jobs, instructions, parts, connectors, from: 'engine' });
    for (const listener of this.offerListeners) listener(this.offer);
    this.emit();
  }

  /** Posts and answers come on connections of their own: one that was overtaken on its way says what no longer is. Whether it was taken. */
  private take(status: SyncStatus): boolean {
    if (status.seq !== undefined && status.seq < this.latest) return false;
    this.latest = status.seq ?? this.latest;
    this.current = status;
    this.emit();
    return true;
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
      this.deps.log('engine sync call failed', { path, error: describeError(error) });
      return null;
    }
    const parsed = reply.status === 200 ? parseJson(reply.body.toString('utf8')) : null;
    const taken = isStatus(parsed);
    if (taken) this.take(parsed);
    return { status: reply.status, taken };
  }
}
