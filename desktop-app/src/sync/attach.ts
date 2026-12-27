import type { EnginePartitions } from '../engine/partitions';
import type { HostIdentity } from '../facade/types';
import { JsonFile } from '../runner/jsonFile';
import type { LogFields } from '../runner/log';
import { type AttachableVendorKeys, type FoundKey, type NotedKey, STAGED_KEY_SUFFIX, vendorKeyId, type VendorKeyName } from '../runner/secrets';
import { type BuildStore, LOCAL_PARTITION, type Partition } from '../store/buildStore';
import { SyncError, UnsureError } from './syncError';

/** The attach under way, in the app's profile: written before its first step, gone after its last. */
export const ATTACH_NOTE_FILE = 'attach-under-way.json';

/** A key the attach would send up: the connector or vendor it is for, and whether it replaces one the account holds. */
export interface AttachKey {
  name: string;
  /** True when the account already holds a key of that name: Sync replaces it with this Mac's. */
  replaces: boolean;
  /** A vendor key's place in the vault (UA-666). */
  vendorKey?: VendorKeyName;
  /** A connector key's name (its credentialRef). */
  connectorKey?: string;
}

/** The connectors' keys as "Sync this Mac" moves them, and the private addresses allowed for the connectors with when each was, by connector id. */
export interface AttachableConnectors {
  present(from: Partition, to: Partition): { keys: Record<string, FoundKey>; addresses: Record<string, string> };
  /** Moves the noted ones that are as they were found, and no other. */
  move(from: Partition, to: Partition, noted: { keys: Record<string, NotedKey>; addresses: Record<string, string> }): Promise<{ moved: number }>;
}

/** An attach under way. It names what was under `from` when the person pressed Sync: what comes there later is somebody's later word, and stays. */
export interface AttachNote {
  version: 1;
  from: Partition;
  to: Partition;
  /** The rows are the account's: only the keys below are left to move. */
  rowsMoved: boolean;
  /** By credentialRef. */
  connectorKeys: Record<string, NotedKey>;
  /** By vendorKeyId, the staged ones too. */
  vendorKeys: Record<string, NotedKey>;
  /** The private addresses allowed for connectors, by connector id: when each was. */
  addresses: Record<string, string>;
}

const isRecordOf = <T>(value: unknown, is: (entry: unknown) => entry is T): value is Record<string, T> => !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(is);
const isString = (value: unknown): value is string => typeof value === 'string';
const isNotedKey = (value: unknown): value is NotedKey => {
  const key = value as Partial<NotedKey> | null;
  return !!key && typeof key === 'object' && isString(key.from) && (key.to === null || isString(key.to)) && typeof key.replace === 'boolean';
};

export class AttachNotes {
  private readonly file: JsonFile<AttachNote | null>;

  constructor(filePath: string) {
    this.file = new JsonFile<AttachNote | null>(filePath, () => null);
  }

  read(): AttachNote | null {
    const note = this.file.read() as Partial<AttachNote> | null;
    const whole = !!note && typeof note === 'object' && note.version === 1 && isString(note.from) && isString(note.to) && typeof note.rowsMoved === 'boolean'
      && isRecordOf(note.connectorKeys, isNotedKey) && isRecordOf(note.vendorKeys, isNotedKey) && isRecordOf(note.addresses, isString);
    return whole ? note as AttachNote : null;
  }

  write(note: AttachNote): void {
    this.file.write(note);
  }

  clear(): void {
    this.file.remove();
  }
}

export interface LocalAttachDeps {
  notes: AttachNotes;
  /** The sidecar's side, null without one. */
  engine(): Pick<EnginePartitions, 'attach'> | null;
  store: Pick<BuildStore, 'upsertAccount' | 'attachPartition'>;
  vendorKeys?: Pick<AttachableVendorKeys, 'present' | 'move'>;
  attachConnectors?: AttachableConnectors;
  identity(): HostIdentity;
  /** The account in use is gone from the server. */
  detached?(): boolean;
  log(event: string, fields?: LogFields): void;
}

/**
 * "Sync this Mac": This Mac's data becomes the account's (design rule 2). The sidecar's rows go first,
 * as it can refuse (PARTITION_BUSY), which leaves everything as it was, and the Build store's with
 * them. The keys follow at once, else the account's turns find none and no key goes up (UA-666,
 * UA-663). Every step ends the same when it is repeated, so an attach that stopped halfway is
 * finished later, for its own account only and while that one is signed in. Rows don't say when they
 * came, so one that stopped before they had moved is over when its account signs out.
 */
export class LocalAttach {
  private last: Promise<unknown> = Promise.resolve();
  private keysMoving: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: LocalAttachDeps) {}

  /** Whether one is under way, or stopped before its end. */
  get pending(): boolean {
    return this.deps.notes.read() !== null;
  }

  /** Whether one to the account in use has only its keys left to move. */
  get keysWait(): boolean {
    const note = this.deps.notes.read();
    return !!note?.rowsMoved && note.to === this.account();
  }

  /** `offered` are the keys the person was shown before they pressed Sync, those that replace the account's among them. */
  run(to: Partition, offered: readonly AttachKey[]): Promise<{ rows: number }> {
    return this.inTurn(async () => {
      const { notes } = this.deps;
      let before = notes.read();
      if (before?.to === to) {
        await this.steps(before);
        before = null;
      }
      this.mustBeIn(to);
      const note = this.begin(to, offered, before);
      notes.write(note);
      try {
        return await this.steps(note);
      } catch (error) {
        if (error instanceof SyncError && !(error instanceof UnsureError) && !notes.read()?.rowsMoved) notes.clear();
        throw error;
      }
    });
  }

  /** Finishes one that stopped, once its account is in use; before the sidecar is up (`engineUp`) only one whose rows had moved. Whether there was one to finish. */
  finish(engineUp: boolean): Promise<boolean> {
    return this.inTurn(async () => {
      const { notes, identity, log } = this.deps;
      const note = notes.read();
      if (!note) return false;
      if (note.to !== this.account()) {
        if (!note.rowsMoved && identity().mode !== 'none') {
          notes.clear();
          log('attach given up: its account is not in use', { account: note.to });
        }
        return false;
      }
      if (!note.rowsMoved && !engineUp) return false;
      try {
        await this.steps(note);
        return true;
      } catch (error) {
        log('attach waits', { account: note.to, message: String((error as Error).message).slice(0, 200) });
        return false;
      }
    });
  }

  /** Nothing is attached to the account any more: its data left this Mac, or it is gone from the server. */
  forget(account: Partition): void {
    if (this.deps.notes.read()?.to === account) this.deps.notes.clear();
  }

  /** Once no key is on its way: the keys of an account that is no longer in use can be deleted then, as none follows. */
  async keysAtRest(): Promise<void> {
    await this.keysMoving;
  }

  private account(): Partition | null {
    const who = this.deps.identity();
    return (who.mode === 'signedIn' || who.mode === 'cached') && !this.deps.detached?.() ? who.user.id : null;
  }

  private mustBeIn(account: Partition): void {
    if (this.account() !== account) throw new Error('Not signed in.');
  }

  /** What This Mac has now. What another account's attach left (`other`) goes along only where the person was shown it. */
  private begin(to: Partition, offered: readonly AttachKey[], other: AttachNote | null): AttachNote {
    const from = LOCAL_PARTITION;
    const { vendorKeys, attachConnectors } = this.deps;
    const found = attachConnectors?.present(from, to) ?? { keys: {}, addresses: {} };
    const noted = (keys: Record<string, FoundKey>, left: Record<string, NotedKey> | undefined, shown: (name: string) => AttachKey | undefined): Record<string, NotedKey> =>
      Object.fromEntries(Object.entries(keys).filter(([name, key]) => shown(name) || left?.[name]?.from !== key.from).map(([name, key]) => [name, { ...key, replace: shown(name)?.replaces ?? false }]));
    return {
      version: 1, from, to, rowsMoved: false,
      connectorKeys: noted(found.keys, other?.connectorKeys, (ref) => offered.find((key) => key.connectorKey === ref)),
      vendorKeys: noted(vendorKeys?.present(from, to) ?? {}, other?.vendorKeys, (id) => offered.find((key) => key.vendorKey && [vendorKeyId(key.vendorKey), `${vendorKeyId(key.vendorKey)}${STAGED_KEY_SUFFIX}`].includes(id))),
      addresses: Object.fromEntries(Object.entries(found.addresses).filter(([id, at]) => other?.addresses[id] !== at)),
    };
  }

  private async steps(note: AttachNote): Promise<{ rows: number }> {
    const { notes, engine, store, log } = this.deps;
    const { from, to } = note;
    let rows = 0;
    if (!note.rowsMoved) {
      rows = (await engine()?.attach(from, to))?.rows ?? 0;
      store.upsertAccount({ id: LOCAL_PARTITION, kind: 'local', displayName: 'This Mac' });
      rows += store.attachPartition(from, to).rows;
      if (this.pending) notes.write({ ...note, rowsMoved: true });
    }
    // Signed out, or forgotten, while the sidecar was at it.
    this.mustBeIn(to);
    if (!this.pending) throw new Error('The attach was given up.');
    const moving = this.moveKeys(note);
    this.keysMoving = moving.catch(() => undefined);
    const moved = await moving;
    notes.clear();
    log('local data attached', { account: to, rows, ...moved });
    return { rows };
  }

  private async moveKeys({ from, to, vendorKeys, connectorKeys, addresses }: AttachNote): Promise<{ keys?: number; connectorKeys?: number }> {
    const vendor = await this.deps.vendorKeys?.move(from, to, vendorKeys);
    const connectors = await this.deps.attachConnectors?.move(from, to, { keys: connectorKeys, addresses });
    return { ...(vendor && { keys: vendor.moved }), ...(connectors && { connectorKeys: connectors.moved }) };
  }

  private inTurn<T>(step: () => Promise<T>): Promise<T> {
    const next = this.last.then(step);
    this.last = next.catch(() => undefined);
    return next;
  }
}
