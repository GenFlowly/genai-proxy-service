import type { Device } from '../connectors/device';
import type { EnginePartitions } from '../engine/partitions';
import { BUILT_IN_TOOL_TYPES, type ConnectorKeys, keyUser } from '../connectors/keys';
import type { HostIdentity, HostUser } from '../facade/types';
import { Unreachable, UpdateRequiredError } from '../runner/api';
import type { LogFields } from '../runner/log';
import { type AttachableVendorKeys, type VendorKeyNamespace, vendorKeyLabel } from '../runner/secrets';
import { publishedInstructionOf, publishedPartOf } from '../facade/handlers/items';
import { shownActivity } from '../facade/orchestrator/activity';
import {
  BuildStore, CodingPreference, Conversation, ID_MAP_REPLY_KEYS, ID_MAPPED_KINDS, IdKind, IdMaps, isBundledPreference, Job, LOCAL_PARTITION, LocalMcpServer, MAC_CLIENT, Message, Partition,
  PartitionCounts, PullBatch, PulledSettings, PUSHED_TABLES, PushedKey, preferenceKey, SETTINGS_TABLES, StoredAgent, StoredConnector, StoredItem, syncKeyOf, syncTableOf,
} from '../store/buildStore';
import type { SyncedTable } from '../store/schema';
import {
  Clamp, MAX_PULL_LIMIT, MAX_PUSH_BYTES, MAX_ROWS_PER_TABLE, PullPage, PushBody, PushConnector, PushJob, PushLocalServer, PushMacKeys, PushPreference, PushReply, PushTombstone, Rejection,
  SyncClient,
} from './syncClient';
import { KeyUploader } from './keyUpload';
import { SYNC_CODES, SyncError } from './syncError';

export { SYNC_CODES, SyncError };

/** A local write starts a sync this long after the last one. */
export const DEBOUNCE_MS = 10_000;
/** While the window is open, a sync runs this often regardless. */
export const PERIODIC_MS = 5 * 60_000;
/** While our API can't be reached, or the account is cached, the origin is probed this often. */
export const PROBE_MS = 30_000;
/** Waits between attempts after a server error or no connection. */
export const BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000];
/** How many pushes one run makes at most: a large backlog continues on the next trigger. */
export const MAX_PUSHES_PER_RUN = 200;

export type SyncPhase = 'signedOut' | 'idle' | 'syncing' | 'offline' | 'backoff' | 'halted';

/** The first sign-in on a Mac with Build data of its own: attach it to the account, or keep it apart. */
export interface AttachOffer {
  account: HostUser;
  conversations: number;
  agents: number;
  jobs: number;
  instructions: number;
  parts: number;
  /** Remote connectors and Mac-run servers. */
  connectors: number;
  /** The keys this Mac holds for those connectors, which go up sealed once it syncs (I-9 rule 9). */
  keys: AttachKey[];
}

/** A key the attach would send up: the connector or vendor it is for, and whether it replaces one the account holds. */
export interface AttachKey {
  name: string;
  /** True when the account already holds a key of that name: Sync replaces it with this Mac's. */
  replaces: boolean;
  /** A vendor key's place in the vault (UA-666). */
  vendorKey?: { namespace: VendorKeyNamespace; vendor: string };
  /** A connector key's name (its credentialRef). */
  connectorKey?: string;
}

/** The vendor keys the offer flagged as replacing the account's: the person confirmed those, and only those, before Sync (I-9 rule 9). */
export function confirmedReplacements(offer: AttachOffer | null): (key: { namespace: VendorKeyNamespace; vendor: string }) => boolean {
  const confirmed = new Set((offer?.keys ?? []).filter((key) => key.replaces && key.vendorKey).map((key) => `${key.vendorKey!.namespace}/${key.vendorKey!.vendor}`));
  return (key) => confirmed.has(`${key.namespace}/${key.vendor}`);
}

/** The same for the connector keys, by their name. */
export function confirmedConnectorKeys(offer: AttachOffer | null): (credentialRef: string) => boolean {
  const confirmed = new Set((offer?.keys ?? []).filter((key) => key.replaces && key.connectorKey !== undefined).map((key) => key.connectorKey));
  return (credentialRef) => confirmed.has(credentialRef);
}

/** The keys of `from`'s connectors as the offer names them, one per key, each by the first connector that uses it. */
export function connectorKeysToAttach(keys: Pick<ConnectorKeys, 'has'>, connectors: readonly Pick<StoredConnector, 'label' | 'credentialRef'>[], from: Partition, to: Partition): AttachKey[] {
  const named = new Map<string, AttachKey>();
  for (const { label, credentialRef } of connectors) {
    if (!credentialRef || BUILT_IN_TOOL_TYPES.has(credentialRef) || named.has(credentialRef) || !keys.has(from, credentialRef)) continue;
    named.set(credentialRef, { name: label || credentialRef, replaces: keys.has(to, credentialRef), connectorKey: credentialRef });
  }
  return [...named.values()];
}

/** The local partition's vendor keys as the offer names them, after the connector keys. */
export function vendorKeysToAttach(keys: Pick<AttachableVendorKeys, 'list'> | undefined, from: string, to: string): AttachKey[] {
  return (keys?.list(from, to) ?? []).map(({ namespace, vendor, replaces }) => ({ name: vendorKeyLabel(namespace, vendor), replaces, vendorKey: { namespace, vendor } }));
}

export interface SyncStatus {
  /** The partition being synced: the signed-in (or cached) account, or null. */
  account: string | null;
  phase: SyncPhase;
  /** False while the account is cached or our API can't be reached. */
  online: boolean;
  lastSyncAt: string | null;
  pendingCount: number;
  /** The last run's failure, as a message code; null after a good run. */
  lastError: string | null;
  /** With DESKTOP_UPDATE_REQUIRED: the version the server asked for, so the page can name it; absent from an older engine. */
  minimumVersion?: string | null;
  nextRetryAt: string | null;
  /** What the `local` partition holds, not attached to any account. */
  local: { conversations: number; agents: number; jobs: number; instructions: number; parts: number; connectors: number };
  offer: AttachOffer | null;
  /** The account is gone from the server; its data here stays until removed. */
  detached: boolean;
}

export interface PartitionInfo {
  id: Partition;
  displayName: string | null;
  attachedAt: string | null;
  current: boolean;
  counts: PartitionCounts;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * This Mac's own part of the settings sync (P-UA-41): which Mac it is, whether it holds a Mac-run
 * server's secrets (and forgetting them once the server is removed), and its connectors' keys.
 * Without it the engine syncs the settings rows alone, and no key leaves.
 */
export interface ThisMac {
  device(): Device;
  holdsSecrets(server: LocalMcpServer): Promise<boolean>;
  forgetSecrets(serverId: string, names: string[]): Promise<void>;
  /** The partition's connectors were written by a pull: what the person allowed for one that is gone or leads elsewhere now is forgotten (UA-801). */
  connectorsPulled?(partition: Partition): void;
  keys: Pick<ConnectorKeys, 'read' | 'has' | 'goesTo' | 'delete'>;
  /** Moves one partition's connector keys to another, with what they and their connectors were allowed (main/forgetting.ts). */
  attachConnectors?: AttachConnectors;
  /** The vault's vendor keys, named in the attach offer and moved to the account with Sync (UA-666); without it none moves. */
  vendorKeys?: AttachableVendorKeys;
}

/** Moves `from`'s connector keys to `to`; one `to` holds too is replaced only where `replace` says so. How many moved. */
export type AttachConnectors = (from: Partition, to: Partition, replace: (credentialRef: string) => boolean) => Promise<{ moved: number }>;

export interface SyncEngineDeps {
  store: BuildStore;
  client: Pick<SyncClient, 'push' | 'pull' | 'probe' | 'sealingKey' | 'storeSealed'>;
  mac?: ThisMac;
  /** The engine sidecar's side of attach, removal and the offer's counts while it runs (UA-630); `useEngine` sets it later. */
  engine?: EnginePartitions;
  identity: {
    state(): HostIdentity;
    onChange(listener: (identity: HostIdentity) => void): () => void;
    /** Asks for a fresh token: a cached account comes back signed in when it gets one. */
    reconnect(): Promise<void>;
    /** Our API refused the token. */
    tokenRejected(): Promise<void>;
    detached(): boolean;
    signOut(): Promise<void>;
  };
  isOnline(): boolean;
  windowOpen?(): boolean;
  log(event: string, fields?: LogFields): void;
  timers?: Timers;
  now?: () => number;
  /** Lets the event loop breathe between pull pages. */
  yieldTurn?: () => Promise<void>;
  /** The byte cap of one push; the server's by default. */
  pushBytes?: number;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** A part's or an instruction's id once the server has mapped it: its own prefix on a UUIDv4. */
const SERVER_ITEM_ID = /^(PRT|INS)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Per-row refusals that keep the row pending: it goes again after the next pull (a parent, or a part the server doesn't have yet). */
const REQUEUE_CODES = new Set(['SYNC_UNKNOWN_PARENT', 'SYNC_UNKNOWN_PART']);

/** A runner id as the server takes a Mac's (isRunnerId): lowercase 8-4-4-4-12 hex. */
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The longest Mac name the server keeps. */
const MAX_DEVICE_NAME = 128;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** The audit record the server keeps for a job, from the store's row: null fields left out. */
export function jobRecord(job: Job): PushJob['record'] {
  const record: Record<string, unknown> = { jobId: job.id };
  for (const [key, value] of Object.entries(job)) {
    if (key === 'id' || key === 'accountId' || value === null || value === undefined) continue;
    record[key] = value;
  }
  return record as PushJob['record'];
}

interface Batch {
  body: PushBody;
  pushed: PushedKey[];
  /** The kind the batch carries alone, its ids mapped by the reply before anything that names them goes; null for the rest. */
  mapped: IdKind | null;
  /** The macKeys the batch carries, as the engine remembers what it told the server; null without. */
  macKeys: string | null;
}

/** This Mac's macKeys row while it differs from the last one the server took. */
interface MacKeysDue {
  row: PushMacKeys;
  said: string;
}

/**
 * The kinds whose ids the server maps on their first push (design rule 33), in dependency order:
 * a part before the instructions that place it, an instruction before the turns that ran with it,
 * an agent before its conversations. Each goes alone while any of it is pending. A row that can't
 * be pushed is let go: a bundled or an account's agent, a deleted agent, an instruction or part
 * with no version yet (rule 37) or one this account may only read (a Library part, rule 34). A
 * deleted part or instruction goes as a tombstone with the rest.
 */
interface MappedKind<R> {
  kind: IdKind;
  body: 'parts' | 'instructions' | 'agents';
  table: 'build_parts' | 'build_instructions' | 'build_agents';
  pending(store: BuildStore, partition: Partition): R[];
  unpushable(row: R): boolean;
  tombstone(row: R): PushTombstone | null;
  row(row: R): unknown;
}

const itemRow = (snapshot: (item: StoredItem) => unknown) => (item: StoredItem) => ({ id: item.id, updatedAt: item.updatedAt, name: item.name, snapshot: snapshot(item) });
const itemTombstone = (table: 'parts' | 'instructions') => (item: StoredItem): PushTombstone | null => (item.deletedAt ? { table, id: item.id, deletedAt: item.deletedAt } : null);

const MAPPED_KINDS: { [K in IdKind]: MappedKind<K extends 'agent' ? StoredAgent : StoredItem> } = {
  part: {
    kind: 'part', body: 'parts', table: 'build_parts',
    pending: (store, partition) => store.pendingParts(partition),
    unpushable: (item) => item.version < 1 || item.role === 'VIEW',
    tombstone: itemTombstone('parts'),
    row: itemRow(publishedPartOf),
  },
  instruction: {
    kind: 'instruction', body: 'instructions', table: 'build_instructions',
    pending: (store, partition) => store.pendingInstructions(partition),
    unpushable: (item) => item.version < 1 || item.role === 'VIEW',
    tombstone: itemTombstone('instructions'),
    row: itemRow(publishedInstructionOf),
  },
  agent: {
    kind: 'agent', body: 'agents', table: 'build_agents',
    pending: (store, partition) => store.pendingAgents(partition),
    unpushable: (agent) => !!agent.deletedAt || agent.origin !== 'local' || agent.id.startsWith('bundled:'),
    tombstone: () => null,
    row: (agent) => ({ id: agent.id, updatedAt: agent.updatedAt, spec: agent.spec }),
  },
};

/**
 * The Build store's mirror to the account (UA-458): one loop per signed-in account, pushing what
 * changed here in the server's order and under its caps, then pulling what changed there from the
 * stored cursor. Runs on sign-in, 10 s after a local write, every 5 minutes while the window is
 * open, when the network comes back, on Sync now, and before a local turn on a server-run
 * conversation. One run at a time; a trigger during a run queues one more. Server errors and no
 * connection back off (1 m, 5 m, 30 m, 2 h) and keep the marks; a 426 halts until the app is
 * updated, local runs continuing. It reads nothing outside the Build store.
 */
export class SyncEngine {
  private phase: SyncPhase = 'signedOut';
  private lastError: string | null = null;
  private minimumVersion: string | null = null;
  private nextRetryAt: string | null = null;
  private attempt = 0;
  private running: Promise<void> | null = null;
  private again = false;
  private offer: AttachOffer | null = null;
  private engine: EnginePartitions | null;
  private previousMode: HostIdentity['mode'] = 'none';
  private debounceTimer: unknown = null;
  private periodicTimer: unknown = null;
  private probeTimer: unknown = null;
  private retryTimer: unknown = null;
  private unsubscribe: (() => void)[] = [];
  private pushBytes: number;
  /** Per partition, the macKeys the server last took from this Mac in this session. */
  private readonly macKeysSaid = new Map<Partition, string>();
  /** The connector keys' way to the cloud, over the store's connectors; null without a Mac to hold keys. */
  private readonly keyUploader: KeyUploader | null;
  private readonly statusListeners: ((status: SyncStatus) => void)[] = [];
  private readonly offerListeners: ((offer: AttachOffer) => void)[] = [];
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly yieldTurn: () => Promise<void>;

  constructor(private readonly deps: SyncEngineDeps) {
    this.timers = deps.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) };
    this.now = deps.now ?? Date.now;
    this.yieldTurn = deps.yieldTurn ?? (() => new Promise((resolve) => setImmediate(resolve)));
    this.pushBytes = deps.pushBytes ?? MAX_PUSH_BYTES;
    this.engine = deps.engine ?? null;
    const keys = deps.mac?.keys;
    this.keyUploader = keys ? new KeyUploader({
      client: deps.client,
      keys,
      connectors: async (partition) => {
        const due = new Set(deps.store.connectorsWithoutCloudKey(partition).map((c) => c.id));
        return deps.store.connectors(partition).map((c) => ({ ...keyUser(c), due: due.has(c.id) }));
      },
      uploaded: (partition, ref) => deps.store.markKeyInCloud(partition, ref),
      tokenRejected: () => deps.identity.tokenRejected(),
      log: deps.log,
    }) : null;
  }

  /** The engine sidecar runs: its rows move and go with the store's, and the offer counts what it holds. */
  useEngine(engine: EnginePartitions): void {
    this.engine = engine;
  }

  /** Follows the identity and the store, and starts the periodic timer. */
  start(): void {
    this.previousMode = this.deps.identity.state().mode;
    this.unsubscribe.push(this.deps.identity.onChange((identity) => this.identityChanged(identity)));
    this.unsubscribe.push(this.deps.store.onChange((partition) => this.storeChanged(partition)));
    this.schedulePeriodic();
    this.identityChanged(this.deps.identity.state(), true);
  }

  stop(): void {
    for (const stop of this.unsubscribe) stop();
    this.unsubscribe = [];
    this.cancelAll();
    this.clear(this.periodicTimer);
    this.periodicTimer = null;
  }

  /** The partition the engine syncs: the signed-in account's. A cached account waits. */
  partition(): Partition | null {
    const identity = this.deps.identity.state();
    return identity.mode === 'signedIn' ? identity.user.id : null;
  }

  /** The account's partition whether signed in or cached, for the attach and the counts. */
  private accountPartition(): Partition | null {
    const identity = this.deps.identity.state();
    return identity.mode === 'signedIn' || identity.mode === 'cached' ? identity.user.id : null;
  }

  status(): SyncStatus {
    const identity = this.deps.identity.state();
    const account = this.accountPartition();
    const state = account ? this.deps.store.syncState(account) : null;
    const local = this.deps.store.counts(LOCAL_PARTITION);
    return {
      account,
      phase: account ? this.phase : 'signedOut',
      online: identity.mode === 'signedIn' && this.phase !== 'offline',
      lastSyncAt: state ? latest(state.lastPushAt, state.lastPullAt) : null,
      pendingCount: account ? this.deps.store.pendingCount(account, PUSHED_TABLES) : 0,
      lastError: this.lastError,
      minimumVersion: this.minimumVersion,
      nextRetryAt: this.nextRetryAt,
      local: { conversations: local.conversations, agents: local.localAgents, jobs: local.jobs, instructions: local.instructions, parts: local.parts, connectors: local.connectors },
      offer: this.offer,
      detached: this.deps.identity.detached(),
    };
  }

  onStatus(listener: (status: SyncStatus) => void): () => void {
    this.statusListeners.push(listener);
    return () => {
      const at = this.statusListeners.indexOf(listener);
      if (at >= 0) this.statusListeners.splice(at, 1);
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

  /** Sync now: a halted engine tries once more too. */
  async syncNow(): Promise<SyncStatus> {
    await this.run('sync-now', true);
    return this.status();
  }

  /**
   * Before a local turn on a conversation the server has run turns of, while online: one sync so
   * the conversation is current here. Anything else returns at once.
   */
  async pullBeforeTurn(conversationId: string): Promise<void> {
    const partition = this.partition();
    if (!partition || this.phase === 'offline' || this.phase === 'halted') return;
    const conversation = this.deps.store.conversation(partition, conversationId);
    if (!conversation || conversation.origin !== 'server') return;
    await this.run('turn');
  }

  /**
   * Attaches the `local` partition to the account (design rule 2); everything moved is pending, agents
   * first. With the engine running, its rows go first: a refusal (PARTITION_BUSY) leaves everything as it was.
   */
  async attachLocalData(): Promise<{ rows: number }> {
    const partition = this.accountPartition();
    if (!partition) throw new Error('Not signed in.');
    if (this.engine) await this.engine.attach(LOCAL_PARTITION, partition);
    // The vendor keys follow their rows at once (UA-666), else the account's turns find none and no key goes up.
    const keys = await this.deps.mac?.vendorKeys?.move(LOCAL_PARTITION, partition, confirmedReplacements(this.offer));
    const connectorKeys = await this.deps.mac?.attachConnectors?.(LOCAL_PARTITION, partition, confirmedConnectorKeys(this.offer));
    this.deps.store.upsertAccount({ id: LOCAL_PARTITION, kind: 'local', displayName: 'This Mac' });
    const moved = this.deps.store.attachPartition(LOCAL_PARTITION, partition);
    this.offer = null;
    this.deps.log('local data attached', { account: partition, rows: moved.rows, ...(keys && { keys: keys.moved }), ...(connectorKeys && { connectorKeys: connectorKeys.moved }) });
    this.emit();
    void this.run('attach');
    return moved;
  }

  /** Keep apart: the question goes away until the next sign-in. */
  dismissAttachOffer(): void {
    if (!this.offer) return;
    this.offer = null;
    this.deps.log('local data kept apart');
    this.emit();
  }

  /** Every account with data on this Mac, with how much. */
  partitions(): PartitionInfo[] {
    const current = this.accountPartition();
    return this.deps.store.accounts().filter((account) => account.kind === 'customer').map((account) => ({
      id: account.id,
      displayName: account.displayName,
      attachedAt: account.attachedAt,
      current: account.id === current,
      counts: this.deps.store.counts(account.id),
    }));
  }

  /**
   * Removes an account's partition from this Mac (design rule 3): that partition alone, never the
   * agent data folder. With the engine running, its rows go first (a refusal leaves everything as it
   * was); removing the account in use signs it out before the store's rows go.
   */
  async removeAccountData(accountId: string): Promise<void> {
    const account = this.deps.store.account(accountId);
    if (!account || account.kind !== 'customer') throw new Error('Not an account on this Mac.');
    if (this.engine) await this.engine.remove(accountId);
    if (accountId === this.accountPartition()) await this.deps.identity.signOut();
    this.deps.store.removePartition(accountId);
    this.deps.log('account data removed', { account: accountId });
    this.emit();
  }

  private identityChanged(identity: HostIdentity, starting = false): void {
    const previous = this.previousMode;
    this.previousMode = identity.mode;
    if (identity.mode === 'signedIn') {
      this.clear(this.probeTimer);
      this.probeTimer = null;
      if (previous === 'local' && !starting) void this.raiseOffer(identity.user);
      if (this.phase === 'signedOut' || this.phase === 'offline') this.setPhase('idle');
      this.attempt = 0;
      void this.run('sign-in');
      return;
    }
    if (identity.mode === 'cached') {
      this.cancelRun();
      this.setPhase('offline');
      this.scheduleProbe();
      return;
    }
    this.cancelAll();
    this.offer = null;
    this.setPhase('signedOut');
  }

  /**
   * What the first sign-in offers to attach: the local partition's counts, the engine's while it runs
   * (its rows are the Build data then; the store's when it can't say), jobs and keys always this side's.
   */
  private async raiseOffer(user: HostUser): Promise<void> {
    const store = this.deps.store.counts(LOCAL_PARTITION);
    const engine = this.engine ? await this.engine.counts(LOCAL_PARTITION).catch((error: Error) => {
      this.deps.log('attach counts from the store', { reason: error.message });
      return null;
    }) : null;
    const identity = this.deps.identity.state();
    if (identity.mode !== 'signedIn' || identity.user.id !== user.id) return;
    const { conversations, agents, instructions, parts, connectors } = engine ?? { ...store, agents: store.localAgents };
    const counts = { conversations, agents, jobs: store.jobs, instructions, parts, connectors };
    if (conversations + store.jobs + agents + instructions + parts + connectors === 0) return;
    this.offer = { account: user, ...counts, keys: this.keysToAttach(user) };
    this.deps.log('attach offered', { ...counts, from: engine ? 'engine' : 'store' });
    for (const listener of this.offerListeners) listener(this.offer);
  }

  /** The keys the local partition holds on this Mac, its connectors' then its vendor keys, each flagged where the account already has one of that name (UA-663, UA-666). */
  private keysToAttach(user: HostUser): AttachKey[] {
    const keys = this.deps.mac?.keys;
    if (!keys) return [];
    return [...connectorKeysToAttach(keys, this.deps.store.connectors(LOCAL_PARTITION), LOCAL_PARTITION, user.id), ...vendorKeysToAttach(this.deps.mac?.vendorKeys, LOCAL_PARTITION, user.id)];
  }

  /** A Mac-run server's secret was kept or removed here: which servers this Mac holds every secret of may have changed. */
  secretsChanged(): void {
    const partition = this.partition();
    if (partition) this.storeChanged(partition);
  }

  private storeChanged(partition: Partition): void {
    if (partition !== this.partition() || this.phase === 'halted') return;
    this.clear(this.debounceTimer);
    this.debounceTimer = this.timers.setTimeout(() => {
      this.debounceTimer = null;
      void this.run('change');
    }, DEBOUNCE_MS);
  }

  private schedulePeriodic(): void {
    this.clear(this.periodicTimer);
    this.periodicTimer = this.timers.setTimeout(() => {
      this.periodicTimer = null;
      if ((this.deps.windowOpen?.() ?? true) && this.partition() && this.phase !== 'halted') void this.run('periodic');
      this.schedulePeriodic();
    }, PERIODIC_MS);
  }

  /** While the account is cached or our API can't be reached: every 30 s, is the network up and the origin answering? */
  private scheduleProbe(): void {
    this.clear(this.probeTimer);
    this.probeTimer = this.timers.setTimeout(() => {
      this.probeTimer = null;
      void this.probe();
    }, PROBE_MS);
  }

  private async probe(): Promise<void> {
    const identity = this.deps.identity.state();
    if (identity.mode !== 'cached' && this.phase !== 'offline') return;
    const reachable = this.deps.isOnline() && (await this.deps.client.probe());
    if (!reachable) {
      this.scheduleProbe();
      return;
    }
    this.deps.log('api reachable again');
    if (identity.mode === 'cached') {
      await this.deps.identity.reconnect();
      if (this.deps.identity.state().mode === 'cached') this.scheduleProbe();
      return;
    }
    this.attempt = 0;
    void this.run('network');
  }

  /** One run at a time; a trigger during a run queues one more run after it. */
  private run(reason: string, force = false): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    if (this.phase === 'halted' && !force) return Promise.resolve();
    this.running = this.runOnce(reason, force).finally(() => {
      this.running = null;
      if (this.again) {
        this.again = false;
        void this.run('queued');
      }
    });
    return this.running;
  }

  private async runOnce(reason: string, force: boolean): Promise<void> {
    const partition = this.partition();
    if (!partition) return;
    this.clear(this.retryTimer);
    this.retryTimer = null;
    this.clear(this.debounceTimer);
    this.debounceTimer = null;
    if (force) this.attempt = 0;
    this.nextRetryAt = null;
    this.setPhase('syncing');
    this.deps.log('sync started', { reason, account: partition });
    try {
      const identity = this.deps.identity.state();
      if (identity.mode === 'signedIn') this.deps.store.upsertAccount({ id: partition, kind: 'customer', displayName: identity.user.name });
      const requeued = await this.push(partition);
      await this.keyUploader?.upload(partition);
      await this.pull(partition);
      if (requeued) {
        await this.push(partition);
        await this.keyUploader?.upload(partition);
      }
      this.attempt = 0;
      this.lastError = null;
      this.minimumVersion = null;
      this.deps.store.setSyncState(partition, { lastError: null });
      this.setPhase('idle');
      this.deps.log('sync finished', { account: partition, pending: this.deps.store.pendingCount(partition, PUSHED_TABLES) });
    } catch (error) {
      this.failed(partition, error);
    }
  }

  private failed(partition: Partition, error: unknown): void {
    if (this.partition() !== partition) {
      this.setPhase(this.partition() ? 'idle' : 'signedOut');
      return;
    }
    if (error instanceof UpdateRequiredError) {
      this.lastError = SYNC_CODES.UPDATE_REQUIRED;
      this.minimumVersion = error.minimumVersion;
      this.deps.store.setSyncState(partition, { lastError: this.lastError });
      this.deps.log('sync halted: update required', { minimumVersion: error.minimumVersion });
      this.setPhase('halted');
      return;
    }
    const unreachable = error instanceof Unreachable;
    const code = unreachable ? SYNC_CODES.UNREACHABLE : error instanceof SyncError ? error.code : SYNC_CODES.SERVER_ERROR;
    if (!unreachable && !(error instanceof SyncError)) this.deps.log('sync error', { message: String((error as Error).message) });
    this.lastError = code;
    this.deps.store.setSyncState(partition, { lastError: code });
    const wait = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt++;
    this.nextRetryAt = new Date(this.now() + wait).toISOString();
    this.deps.log('sync failed', { code, retryInMs: wait });
    this.setPhase(unreachable ? 'offline' : 'backoff');
    this.clear(this.retryTimer);
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      void this.run('retry');
    }, wait);
    if (unreachable) this.scheduleProbe();
  }

  // Push

  /** Pushes everything pending, batch by batch; true when a row was kept back for the next pull. */
  private async push(partition: Partition): Promise<boolean> {
    const requeued = new Set<string>();
    const macKeys = await this.macKeysDue(partition);
    for (let pushes = 0; pushes < MAX_PUSHES_PER_RUN; pushes++) {
      const due = macKeys && this.macKeysSaid.get(partition) !== macKeys.said ? macKeys : null;
      const batch = this.buildBatch(partition, requeued, due);
      if (!batch) break;
      const reply = await this.deps.client.push(batch.body);
      if (reply.status === 200) {
        this.accept(partition, batch, isRecord(reply.body) ? (reply.body as PushReply) : {}, requeued);
        this.emit();
        continue;
      }
      const code = isRecord(reply.body) && typeof reply.body.code === 'string' ? reply.body.code : null;
      if (reply.status === 413) {
        if (batch.pushed.length <= 1) {
          this.refuseRows(partition, batch.pushed, code ?? 'SYNC_TOO_LARGE');
          if (batch.macKeys) this.macKeysSaid.set(partition, batch.macKeys);
          continue;
        }
        this.pushBytes = Math.max(64 * 1024, Math.floor(this.pushBytes / 2));
        this.deps.log('push too large: smaller batches', { bytes: this.pushBytes });
        continue;
      }
      if (reply.status === 400 && code === 'SYNC_BAD_ID') {
        const bad = batch.pushed.filter(({ table, key }) => !(SETTINGS_TABLES as readonly SyncedTable[]).includes(table)
          && Object.values(key).some((value) => typeof value === 'string' && !UUID_V4.test(value) && !SERVER_ITEM_ID.test(value) && !String(value).startsWith('bundled:')));
        if (!bad.length) throw new SyncError(code);
        this.refuseRows(partition, bad, code);
        continue;
      }
      if (reply.status === 401) {
        await this.deps.identity.tokenRejected();
        throw new SyncError(SYNC_CODES.UNAUTHORIZED);
      }
      if (reply.status >= 500) throw new SyncError(SYNC_CODES.SERVER_ERROR);
      throw new SyncError(code ?? SYNC_CODES.REFUSED);
    }
    return requeued.size > 0;
  }

  /** Rows the server will never take: their marks go, so the next push isn't the same push. */
  private refuseRows(partition: Partition, rows: PushedKey[], code: string): void {
    this.deps.log('rows refused', { code, rows: rows.length });
    this.deps.store.markPushed(partition, rows, {});
  }

  /**
   * The next push: the first kind with an id map that has rows pending, alone (MAPPED_KINDS); else
   * everything else pending, in the server's order and under the caps, the settings last. The
   * server applies a push's settings after the rest, so a preference goes once every chat, project,
   * connector and Mac-run server it may name is in the same push or already up; this Mac's macKeys
   * once every Mac-run server is. A bundled agent's preference is this Mac's alone and never goes.
   */
  private buildBatch(partition: Partition, requeued: Set<string>, macKeys: MacKeysDue | null): Batch | null {
    const store = this.deps.store;
    const pushed: PushedKey[] = [];
    const body: PushBody = {};
    let bytes = 2;
    const fits = (row: unknown, rows: number): boolean => {
      const size = JSON.stringify(row).length + 1;
      if (rows > 0 && (bytes + size > this.pushBytes || rows >= MAX_ROWS_PER_TABLE)) return false;
      bytes += size;
      return true;
    };

    const itemTombstones: { row: PushTombstone; key: PushedKey }[] = [];
    for (const kind of ID_MAPPED_KINDS) {
      const spec = MAPPED_KINDS[kind] as MappedKind<StoredAgent | StoredItem>;
      const pending = spec.pending(store, partition);
      const gone = pending.map((row) => ({ row, tombstone: spec.tombstone(row) })).filter((entry) => entry.tombstone);
      for (const { row, tombstone } of gone) itemTombstones.push({ row: tombstone!, key: { table: spec.table, key: { id: row.id } } });
      const unpushable = pending.filter((row) => !gone.some((g) => g.row === row) && spec.unpushable(row));
      if (unpushable.length) store.clearPending(partition, spec.table, unpushable.map((row) => ({ id: row.id })));
      const pushable = pending.filter((row) => !gone.some((g) => g.row === row) && !unpushable.includes(row) && !requeued.has(`${spec.table}:${row.id}`));
      if (!pushable.length) continue;
      const rows: unknown[] = [];
      for (const row of pushable) {
        const sent = spec.row(row);
        if (!fits(sent, rows.length)) break;
        rows.push(sent);
        pushed.push({ table: spec.table, key: { id: row.id } });
      }
      (body as Record<string, unknown[]>)[spec.body] = rows;
      return { body, pushed, mapped: kind, macKeys: null };
    }

    const projects = store.pendingProjects(partition);
    const conversations = store.pendingConversations(partition);
    const connectors = store.pendingConnectors(partition);
    const servers = store.pendingLocalServers(partition);
    const allPreferences = store.pendingPreferences(partition);
    const ownPreferences = allPreferences.filter(isBundledPreference);
    if (ownPreferences.length) store.clearPending(partition, 'build_coding_preferences', ownPreferences.map((p) => ({ scope: p.scope, id: p.id })));
    const preferences = allPreferences.filter((p) => !isBundledPreference(p));
    const gone = (table: PushTombstone['table'], storeTable: SyncedTable, id: string, key: Record<string, string>, deletedAt: string | null) =>
      ({ row: { table, id, deletedAt: deletedAt! }, key: { table: storeTable, key } });
    const tombstones: { row: PushTombstone; key: PushedKey }[] = [
      ...itemTombstones,
      ...projects.filter((p) => p.deletedAt).map((p) => gone('projects', 'build_projects', p.id, { id: p.id }, p.deletedAt)),
      ...conversations.filter((c) => c.deletedAt).map((c) => gone('conversations', 'build_conversations', c.id, { id: c.id }, c.deletedAt)),
      ...connectors.filter((c) => c.deletedAt).map((c) => gone('connectors', 'build_connectors', c.id, { id: c.id }, c.deletedAt)),
      ...servers.filter((x) => x.deletedAt).map((x) => gone('localMcpServers', 'build_local_mcp_servers', x.id, { id: x.id }, x.deletedAt)),
      ...preferences.filter((p) => p.deletedAt).map((p) => gone('codingPreferences', 'build_coding_preferences', preferenceKey(p), { scope: p.scope, id: p.id }, p.deletedAt)),
    ];
    // Whether everything a preference may name went in this push or is up already.
    let named = ![...requeued].some((key) => key.startsWith('build_conversations:'));
    let rows = 0;
    for (const tombstone of tombstones) {
      if (!fits(tombstone.row, rows)) break;
      (body.tombstones ??= []).push(tombstone.row);
      pushed.push(tombstone.key);
      rows++;
    }
    rows = 0;
    for (const project of projects.filter((p) => !p.deletedAt && !requeued.has(`build_projects:${p.id}`))) {
      const row = { id: project.id, name: project.name, createdAt: project.createdAt, updatedAt: project.updatedAt };
      if (!fits(row, rows)) {
        named = false;
        break;
      }
      (body.projects ??= []).push(row);
      pushed.push({ table: 'build_projects', key: { id: project.id } });
      rows++;
    }
    rows = 0;
    for (const conversation of conversations.filter((c) => !c.deletedAt && !requeued.has(`build_conversations:${c.id}`))) {
      const row = conversationRow(conversation);
      const pin = { id: conversation.id, pinnedAt: conversation.pinnedAt, updatedAt: conversation.updatedAt };
      if (!fits([row, pin], rows)) {
        named = false;
        break;
      }
      (body.conversations ??= []).push(row);
      (body.pins ??= []).push(pin);
      pushed.push({ table: 'build_conversations', key: { id: conversation.id } });
      rows++;
    }
    rows = 0;
    for (const message of store.pendingMessages(partition, MAX_ROWS_PER_TABLE + requeued.size)) {
      if (requeued.has(`build_messages:${message.id}`)) continue;
      const row = messageRow(message);
      if (!fits(row, rows)) break;
      (body.messages ??= []).push(row);
      pushed.push({ table: 'build_messages', key: { id: message.id } });
      rows++;
    }
    rows = 0;
    for (const jobId of store.pendingJobIds(partition)) {
      if (requeued.has(`build_jobs:${jobId}`)) continue;
      const job = store.job(partition, jobId);
      if (!job) continue;
      const record = jobRecord(job);
      if (!fits(record, rows)) break;
      const entry: PushJob = { record, events: [] };
      const keys: PushedKey[] = [{ table: 'build_jobs', key: { id: jobId } }];
      const events = store.pendingJobEvents(partition, jobId);
      let allEvents = true;
      for (const event of events) {
        const row = { seq: event.seq, ...(isRecord(event.event) ? event.event : { event: event.event }) };
        if (!fits(row, 1)) {
          allEvents = false;
          break;
        }
        entry.events.push(row);
        keys.push({ table: 'build_job_events', key: { job_id: jobId, seq: event.seq } });
      }
      if (allEvents && job.endedAt) {
        const chunks = store.pendingJobDiffChunks(partition, jobId);
        if (chunks.length && fits(chunks.map((c) => c.text), 1)) {
          entry.diffChunks = chunks.map((c) => c.text);
          for (const chunk of chunks) keys.push({ table: 'build_job_diffs', key: { job_id: jobId, chunk: chunk.chunk } });
        }
      }
      (body.jobs ??= []).push(entry);
      pushed.push(...keys);
      rows++;
      if (!allEvents) break;
    }
    rows = 0;
    for (const connector of connectors.filter((c) => !c.deletedAt)) {
      const row = connectorRow(connector);
      if (!fits(row, rows)) {
        named = false;
        break;
      }
      (body.connectors ??= []).push(row);
      pushed.push({ table: 'build_connectors', key: { id: connector.id } });
      rows++;
    }
    rows = 0;
    let serversIn = true;
    for (const server of servers.filter((s) => !s.deletedAt)) {
      const row = localServerRow(server);
      if (!fits(row, rows)) {
        named = serversIn = false;
        break;
      }
      (body.localMcpServers ??= []).push(row);
      pushed.push({ table: 'build_local_mcp_servers', key: { id: server.id } });
      rows++;
    }
    const saidKeys = macKeys && serversIn && fits(macKeys.row, 0) ? macKeys : null;
    if (saidKeys) body.macKeys = [saidKeys.row];
    rows = 0;
    for (const preference of named ? preferences.filter((p) => !p.deletedAt) : []) {
      if (requeued.has(`build_coding_preferences:${preferenceKey(preference)}`)) continue;
      const row = preferenceRow(preference);
      if (!fits(row, rows)) break;
      (body.codingPreferences ??= []).push(row);
      pushed.push({ table: 'build_coding_preferences', key: { scope: preference.scope, id: preference.id } });
      rows++;
    }
    return pushed.length || saidKeys ? { body, pushed, mapped: null, macKeys: saidKeys?.said ?? null } : null;
  }

  /** This Mac's macKeys row: the partition's Mac-run servers it holds every secret of; null without a Mac to name. */
  private async macKeysDue(partition: Partition): Promise<MacKeysDue | null> {
    const mac = this.deps.mac;
    if (!mac) return null;
    const device = mac.device();
    const deviceName = device.name.trim().slice(0, MAX_DEVICE_NAME).trim();
    if (!DEVICE_ID.test(device.id) || !deviceName) return null;
    const held: string[] = [];
    for (const server of this.deps.store.localServers(partition)) if (await mac.holdsSecrets(server)) held.push(server.id);
    const row: PushMacKeys = { deviceId: device.id, deviceName, localMcpServers: held.sort() };
    return { row, said: JSON.stringify(row) };
  }

  /** A 200: the refused rows are sorted out, then the rest is marked pushed in one transaction with the id map and the clamps. */
  private accept(partition: Partition, batch: Batch, reply: PushReply, requeued: Set<string>): void {
    let pushed = batch.pushed;
    const gaps: { jobId: string; expectedSeq: number }[] = [];
    const restored: { kind: 'part' | 'instruction'; id: string }[] = [];
    const refused: (PushedKey & { code: string })[] = [];
    if (batch.macKeys) this.macKeysSaid.set(partition, batch.macKeys);
    for (const rejection of list<Rejection>(reply.rejected)) {
      if (rejection.table === 'macKeys') {
        this.deps.log('mac keys refused', { code: rejection.code });
        continue;
      }
      if (rejection.table === 'tombstones') {
        // A part or instruction the server keeps (someone else's, or a part someone else's instruction places): the account's copy stands, here too.
        const entry = batch.pushed.find((e) => (e.table === 'build_parts' || e.table === 'build_instructions') && e.key.id === rejection.id);
        if (entry) restored.push({ kind: entry.table === 'build_parts' ? 'part' : 'instruction', id: rejection.id });
        this.deps.log('tombstone refused', { table: entry ? (entry.table === 'build_parts' ? 'parts' : 'instructions') : 'tombstones', code: rejection.code });
        continue;
      }
      const table = syncTableOf(rejection.table);
      const key = table && syncKeyOf(table, rejection.id);
      if (!table || !key) continue;
      const ofJob = (entry: PushedKey) => (entry.table === 'build_job_events' || entry.table === 'build_job_diffs') && entry.key.job_id === rejection.id;
      const ofRow = (entry: PushedKey) => (entry.table === table && Object.entries(key).every(([column, value]) => entry.key[column] === value)) || (table === 'build_jobs' && ofJob(entry));
      // A chat's preference refused because the chat waits for the next pull itself waits with it.
      const waits = table === 'build_coding_preferences' && rejection.code === 'CONVERSATION_NOT_FOUND' && key.scope === 'chat' && requeued.has(`build_conversations:${key.id}`);
      if (REQUEUE_CODES.has(rejection.code) || waits) {
        pushed = pushed.filter((entry) => !ofRow(entry));
        requeued.add(`${table}:${rejection.id}`);
        continue;
      }
      if (table === 'build_jobs' && rejection.code === 'DESKTOP_EVENTS_GAP') {
        pushed = pushed.filter((entry) => !(entry.table === 'build_job_events' && entry.key.job_id === rejection.id) && !(entry.table === 'build_job_diffs' && entry.key.job_id === rejection.id));
        const expected = Number(rejection.params?.expectedSeq);
        if (Number.isFinite(expected)) gaps.push({ jobId: rejection.id, expectedSeq: expected });
        continue;
      }
      // SYNC_FORBIDDEN (a change to an instruction or part this account may not make, design rule 35) and every other refusal clear the mark.
      this.deps.log(rejection.code === 'SYNC_FORBIDDEN' ? 'row forbidden' : 'row refused', { table: rejection.table, code: rejection.code });
      // A connector, Mac-run server or preference the server won't take stays on this Mac: a later snapshot without it doesn't remove it.
      if ((SETTINGS_TABLES as readonly SyncedTable[]).includes(table)) {
        pushed = pushed.filter((entry) => !ofRow(entry));
        refused.push({ table, key, code: rejection.code });
      }
    }
    const maps: IdMaps = {};
    for (const kind of ID_MAPPED_KINDS) {
      const key = ID_MAP_REPLY_KEYS[kind];
      const given = (reply as Record<string, unknown>)[key];
      if (isRecord(given)) maps[key] = Object.fromEntries(Object.entries(given).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
    }
    const connectorIds = isRecord(reply.connectorIds) ? Object.fromEntries(Object.entries(reply.connectorIds).filter(([, v]) => typeof v === 'string')) as Record<string, string> : {};
    this.deps.store.markPushed(partition, pushed, { ...maps, connectorIds, refused, clamped: list<Clamp>(reply.clamped).filter((c) => isRecord(c) && typeof c.updatedAt === 'string') });
    if (Object.keys(connectorIds).length) this.deps.log('connectors renamed', { connectors: Object.keys(connectorIds).length });
    for (const item of restored) this.deps.store.restoreDeleted(partition, item.kind, item.id);
    for (const gap of gaps) this.deps.store.markJobEventsPending(partition, gap.jobId, gap.expectedSeq);
    for (const kind of ID_MAPPED_KINDS) {
      const mapped = Object.keys(maps[ID_MAP_REPLY_KEYS[kind]] ?? {}).length;
      if (mapped) this.deps.log(`${kind}s mapped`, { [`${kind}s`]: mapped });
    }
  }

  // Pull

  /** Pages the server's changes from the stored cursor (the whole history on the first pull), applying each page as it comes, and its settings snapshot when it has one. */
  private async pull(partition: Partition): Promise<void> {
    let since = this.deps.store.syncState(partition)?.cursor ?? null;
    let restarted = false;
    for (;;) {
      const reply = await this.deps.client.pull(since, MAX_PULL_LIMIT, this.deps.store.syncState(partition)?.settingsHash ?? null);
      if (reply.status === 200 && isRecord(reply.body)) {
        const page = reply.body as unknown as PullPage;
        const applied = this.deps.store.applyPull(partition, page as PullBatch);
        const settings = isRecord(page.settings) && typeof page.settings.hash === 'string' ? await this.applySettings(partition, page.settings) : 0;
        since = typeof page.cursor === 'string' ? page.cursor : since;
        this.deps.store.setSyncState(partition, { cursor: since, lastPullAt: new Date(this.now()).toISOString() });
        const written = Object.values(applied).reduce((a, b) => a + b, 0) + settings;
        if (written) this.emit();
        if (!page.hasMore) return;
        await this.yieldTurn();
        continue;
      }
      const code = isRecord(reply.body) && typeof reply.body.code === 'string' ? reply.body.code : null;
      if (reply.status === 400 && code === 'SYNC_CURSOR_INVALID' && !restarted) {
        this.deps.log('cursor refused: pulling from the start');
        restarted = true;
        since = null;
        this.deps.store.setSyncState(partition, { cursor: null });
        continue;
      }
      if (reply.status === 401) {
        await this.deps.identity.tokenRejected();
        throw new SyncError(SYNC_CODES.UNAUTHORIZED);
      }
      if (reply.status >= 500) throw new SyncError(SYNC_CODES.SERVER_ERROR);
      throw new SyncError(code ?? SYNC_CODES.REFUSED);
    }
  }

  /**
   * The settings snapshot, then what its removals leave behind on this Mac: the key no
   * connector of the partition uses any more (never a built-in tool's), and a removed Mac-run server's
   * secrets. The hash is kept, so the next pull carries the settings only when they change.
   */
  private async applySettings(partition: Partition, settings: PulledSettings): Promise<number> {
    const applied = this.deps.store.applySettings(partition, settings);
    this.deps.store.setSyncState(partition, { settingsHash: settings.hash });
    this.keyUploader?.forget(partition);
    const mac = this.deps.mac;
    if (mac) {
      for (const ref of new Set(applied.removedRefs)) {
        if (!BUILT_IN_TOOL_TYPES.has(ref) && mac.keys.has(partition, ref) && !this.deps.store.credentialRefInUse(partition, ref)) await mac.keys.delete(partition, ref);
      }
      for (const server of applied.removedServers) await mac.forgetSecrets(server.id, server.secretNames);
      mac.connectorsPulled?.(partition);
    }
    if (applied.written || applied.removed) this.deps.log('settings pulled', { written: applied.written, removed: applied.removed });
    return applied.written + applied.removed;
  }

  // Timers and state

  private cancelRun(): void {
    this.clear(this.debounceTimer);
    this.clear(this.retryTimer);
    this.debounceTimer = null;
    this.retryTimer = null;
    this.nextRetryAt = null;
  }

  private cancelAll(): void {
    this.cancelRun();
    this.clear(this.probeTimer);
    this.probeTimer = null;
  }

  private clear(handle: unknown): void {
    if (handle !== null && handle !== undefined) this.timers.clearTimeout(handle);
  }

  private setPhase(phase: SyncPhase): void {
    this.phase = phase;
    this.emit();
  }

  private emit(): void {
    if (!this.statusListeners.length) return;
    const status = this.status();
    for (const listener of this.statusListeners) listener(status);
  }
}

function conversationRow(conversation: Conversation): NonNullable<PushBody['conversations']>[number] {
  return {
    id: conversation.id,
    title: conversation.title,
    projectId: conversation.projectId,
    lastReadAt: conversation.lastReadAt,
    agentId: conversation.agentId,
    client: MAC_CLIENT,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
  };
}

function messageRow(message: Message): NonNullable<PushBody['messages']>[number] {
  return {
    id: message.id,
    conversationId: message.conversationId,
    role: message.role,
    text: message.content,
    previousMessageId: message.previousMessageId,
    createdAt: message.createdAt,
    ...(message.aiVendor && { aiConfig: [{ aiVendor: message.aiVendor, model: message.model }] }),
    ...(message.activityJson && { activityJson: shownActivity(message.activityJson) }),
    ...(message.instructionId && { instructionId: message.instructionId, instructionVersion: message.instructionVersion }),
  };
}

/** A connector as a push carries it: an MCP server's headers and approved tools, or a spec's operations with their JSON fields as JSON. */
function connectorRow(connector: StoredConnector): PushConnector {
  const base = { id: connector.id, kind: connector.kind, label: connector.label, ref: connector.ref, credentialRef: connector.credentialRef, updatedAt: connector.updatedAt };
  if (connector.kind === 'mcp') {
    return { ...base, headers: connector.headers, tools: connector.tools.map((t) => ({ name: t.name, description: t.description ?? '', ...(t.inputSchema && { inputSchema: t.inputSchema }) })) };
  }
  return {
    ...base,
    operations: connector.operations.filter(isRecord).map((op) => ({
      name: String(op.name ?? ''),
      description: typeof op.description === 'string' ? op.description : '',
      ...jsonField('parameters', op.parameters),
      ...jsonField('request', op.request),
      ...jsonField('responseTransform', op.responseTransform),
    })),
  };
}

/** An operation's field, kept as JSON text, as the JSON the server reads; nothing when it is empty. */
function jsonField(name: string, text: unknown): Record<string, unknown> {
  if (typeof text !== 'string' || !text.trim()) return {};
  try {
    return { [name]: JSON.parse(text) };
  } catch {
    return {};
  }
}

function localServerRow(server: LocalMcpServer): PushLocalServer {
  return {
    id: server.id,
    name: server.name,
    command: server.command,
    args: server.args,
    secretNames: server.secretNames,
    tools: server.tools.map((t) => ({ name: t.name, description: t.description ?? null })),
    toolsReportedAt: server.toolsReportedAt,
    updatedAt: server.updatedAt,
  };
}

function preferenceRow(preference: CodingPreference): PushPreference {
  return { scope: preference.scope, id: preference.id, level: preference.level, mcpServers: preference.mcpServers.map((s) => ({ kind: s.kind, id: s.id })), updatedAt: preference.updatedAt };
}

function latest(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}
