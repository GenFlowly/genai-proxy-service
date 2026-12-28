import type { EnginePartitions } from '../engine/partitions';
import type { HostIdentity } from '../facade/types';
import type { LogFields } from '../runner/log';
import { type BuildStore, LOCAL_PARTITION, type Partition } from '../store/buildStore';
import type { AttachableKeys, AttachKey } from './attachKeys';
import { ATTACH_CODES, KeysRefused, SyncError, UnsureError } from './syncError';

/** The private addresses the person allowed for This Mac's connectors, which keep their ids in the account. */
export interface AttachableAddresses {
  /** Forgets what is allowed for connectors the partition doesn't have; throws while that can't be told. */
  prune(partition: Partition): Promise<void>;
  /** What is allowed under `from` is allowed to `to`'s connectors by the same ids too, where nothing is yet: to which ones. */
  copy(from: Partition, to: Partition): string[];
  forget(partition: Partition, connectorIds: readonly string[]): void;
}

/** What goes with the rows. */
export interface Attachable {
  keys: readonly AttachableKeys[];
  addresses: AttachableAddresses;
}

export interface LocalAttachDeps {
  /** The sidecar's side, null without one. */
  engine(): Pick<EnginePartitions, 'attach'> | null;
  store: Pick<BuildStore, 'upsertAccount' | 'attachPartition'>;
  /** Without it the rows go alone. */
  attachable?: Attachable;
  identity(): HostIdentity;
  /** The account in use is gone from the server. */
  detached?(): boolean;
  log(event: string, fields?: LogFields): void;
}

/** A key of This Mac's as it was when Sync was pressed. */
interface TakenKey {
  kind: AttachableKeys;
  id: string;
  name: string;
  text: string;
  /** What the account had by that name: undefined for none, null for one that can't be read. */
  theirs: string | null | undefined;
  /** The person confirmed that it replaces the account's. */
  replaces: boolean;
}

/** Whether it takes the place of the account's once the rows moved. */
const isReplacement = ({ replaces, theirs, text }: TakenKey): boolean => replaces && theirs !== text;

const FROM = LOCAL_PARTITION;

/**
 * "Sync this Mac": This Mac's data becomes the account's (design rule 2). It copies the connectors'
 * keys to the account, has the sidecar move the rows, then moves the vendors' keys one by one and
 * deletes This Mac's copies (UA-663, UA-666). Nothing is kept about one that stopped, and none is
 * finished later: stopped before the rows moved, This Mac is as it was and the next Sync is a new one;
 * stopped after, a copy of a connector's key is left under This Mac that no connector uses, and the
 * vendors' keys that are still This Mac's are what the next Sync takes.
 *
 * It takes a connector's key only where a connector under This Mac uses it at that moment or the
 * dialog named it, and a vendor's only where the dialog did: a copy that was left is neither, so it
 * never reaches the next account.
 */
export class LocalAttach {
  private last: Promise<unknown> = Promise.resolve();
  private running: Promise<{ rows: number }> | null = null;
  /** The copies of the last one, where no answer came whether the rows moved. */
  private unsure: { to: Partition; keys: readonly TakenKey[] } | null = null;

  constructor(private readonly deps: LocalAttachDeps) {}

  /** This Mac's keys as the dialog names them. */
  async offer(to: Partition): Promise<AttachKey[]> {
    return (await Promise.all((this.deps.attachable?.keys ?? []).map((kind) => kind.offer(FROM, to)))).flat();
  }

  /** `offered` are the keys the person was shown before they pressed Sync, those that replace the account's among them. */
  run(to: Partition, offered: readonly AttachKey[]): Promise<{ rows: number }> {
    return this.apart(() => {
      this.running = this.steps(to, offered).finally(() => { this.running = null; });
      return this.running;
    });
  }

  /** Runs `step` while no Sync does, and none begins before it ended. Not from within a Sync or another such step. */
  apart<T>(step: () => Promise<T>): Promise<T> {
    const next = this.last.then(step);
    this.last = next.catch(() => undefined);
    return next;
  }

  /** Once no Sync runs: one that began for an account that is no longer in use copies nothing to it afterwards. */
  async idle(): Promise<void> {
    await this.running?.catch(() => undefined);
  }

  /**
   * Whether the account's key may not go up yet: a Sync runs, so the key and what the account's rows
   * say of it needn't belong together, or the key is a copy and the rows may still be This Mac's.
   */
  async holds(account: Partition, key: Pick<AttachKey, 'connectorKey' | 'vendorKey'>): Promise<boolean> {
    if (this.running) return true;
    const copy = this.unsure?.to === account ? this.unsure.keys.find(({ kind, id }) => kind.named(key).includes(id)) : undefined;
    return !!copy && (await copy.kind.text(account, copy.id)) === copy.text && (await copy.kind.inUse(FROM))?.has(copy.id) !== false;
  }

  /** Whether a "Sync this Mac" runs now. */
  get syncing(): boolean {
    return this.running !== null;
  }

  private inUse(account: Partition): boolean {
    const who = this.deps.identity();
    return (who.mode === 'signedIn' || who.mode === 'cached') && who.user.id === account && !this.deps.detached?.();
  }

  private mustBeInUse(account: Partition): void {
    if (!this.inUse(account)) throw new Error('Not signed in.');
  }

  private async steps(to: Partition, offered: readonly AttachKey[]): Promise<{ rows: number }> {
    const { engine, store, attachable, log } = this.deps;
    this.mustBeInUse(to);
    const taken = await this.taken(to, offered);
    // Of an earlier one whose rows may have moved: a refusal of this one says nothing of them.
    const before = this.unsure?.to === to ? this.unsure.keys : [];
    const copied: TakenKey[] = [];
    let allowed: readonly string[] = [];
    let rows = 0;
    // Whether they are the account's by now; null while that isn't known.
    let moved: boolean | null = false;
    try {
      for (const key of taken) {
        if (key.theirs !== undefined || key.replaces || !key.kind.ofRows) continue;
        this.mustBeInUse(to);
        copied.push(key);
        await key.kind.copy(FROM, to, key.id, key.text, undefined, false);
      }
      await attachable?.addresses.prune(FROM);
      allowed = attachable?.addresses.copy(FROM, to) ?? [];
      this.mustBeInUse(to);
      const sidecar = engine();
      if (sidecar) {
        moved = null;
        rows = (await sidecar.attach(FROM, to)).rows;
        moved = true;
      }
      store.upsertAccount({ id: FROM, kind: 'local', displayName: 'This Mac' });
      rows += store.attachPartition(FROM, to).rows;
    } catch (error) {
      if (moved === null && error instanceof SyncError && !(error instanceof UnsureError)) moved = false;
      this.unsure = moved === true ? null : { to, keys: moved === null ? [...before, ...copied] : before };
      if (moved === false) {
        for (const { kind, id, text } of copied) await kind.delete(to, id, text).catch(() => undefined);
        attachable?.addresses.forget(to, allowed);
        throw error;
      }
      throw this.unfinished(to, error as Error);
    }
    this.unsure = null;
    const keys = await this.giveUp(to, taken).catch((error: Error) => { throw this.unfinished(to, error); });
    log('local data attached', { account: to, rows, ...(attachable && { keys }) });
    return { rows };
  }

  /** What stopped it once the rows may be the account's, as the person hears it: signed out meanwhile, there is nothing to go on with. */
  private unfinished(to: Partition, error: Error): Error {
    if (!this.inUse(to)) return error;
    this.deps.log('local data attach unfinished', { account: to, reason: error instanceof SyncError ? error.code : error.name });
    return new SyncError(ATTACH_CODES.ATTACH_UNFINISHED);
  }

  /** The keys that go along, all of them read before anything changes. */
  private async taken(to: Partition, offered: readonly AttachKey[]): Promise<TakenKey[]> {
    const taken: (Omit<TakenKey, 'text'> & { text: string | null })[] = [];
    for (const kind of this.deps.attachable?.keys ?? []) {
      const used = await kind.inUse(FROM);
      if (!used) throw new SyncError('ENGINE_STARTING');
      const shown = new Map(offered.flatMap((key) => kind.named(key).map((id): [string, AttachKey] => [id, key])));
      for (const id of new Set([...shown.keys(), ...used])) {
        const text = await kind.text(FROM, id);
        if (text !== undefined) taken.push({ kind, id, name: shown.get(id)?.name ?? id, text, theirs: await kind.text(to, id), replaces: shown.get(id)?.replaces ?? false });
      }
    }
    const refuse = (code: ConstructorParameters<typeof KeysRefused>[0], keys: { name: string }[]) => {
      if (keys.length) throw new KeysRefused(code, [...new Set(keys.map(({ name }) => name))]);
    };
    refuse('ATTACH_KEYS_UNREADABLE', taken.filter(({ text }) => text === null));
    refuse('ATTACH_KEYS_CHANGED', taken.filter(({ theirs, text, replaces }) => theirs !== undefined && theirs !== text && !replaces));
    return taken as TakenKey[];
  }

  /**
   * The rows are the account's: This Mac's copy of each key goes, once the account has the same key and
   * no connector under This Mac uses it any more. A confirmed replacement is written only now, so that
   * the account has its own key until its connectors change, as is a key no row uses. Signed out
   * meanwhile, the account's copies went with that and This Mac's stay. How many went.
   */
  private async giveUp(to: Partition, taken: readonly TakenKey[]): Promise<number> {
    let gone = 0;
    for (const kind of this.deps.attachable?.keys ?? []) {
      const used = await kind.inUse(FROM);
      if (!used) throw new SyncError('ENGINE_STARTING');
      for (const key of taken.filter((its) => its.kind === kind)) {
        const { id, text, theirs, replaces } = key;
        const now = await kind.text(to, id);
        if ((await kind.text(FROM, id)) === null || (now === null && theirs !== null)) throw new Error("A key can't be read now.");
        // The account's own sync deletes a key no connector of it uses.
        const mayWrite = isReplacement(key) || !kind.ofRows ? now === theirs : now === undefined && !!(await kind.inUse(to))?.has(id);
        if (now !== text && !mayWrite) continue;
        if (!(await kind.copy(FROM, to, id, text, now, replaces)) || used.has(id)) continue;
        this.mustBeInUse(to);
        await kind.delete(FROM, id, text);
        gone += 1;
      }
    }
    await this.deps.attachable?.addresses.prune(FROM);
    return gone;
  }
}
