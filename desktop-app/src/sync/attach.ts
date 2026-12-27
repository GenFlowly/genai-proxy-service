import type { EnginePartitions } from '../engine/partitions';
import { JsonFile } from '../runner/jsonFile';
import type { LogFields } from '../runner/log';
import type { AttachableVendorKeys, VendorKeyName } from '../runner/secrets';
import { type BuildStore, LOCAL_PARTITION, type Partition } from '../store/buildStore';
import { SyncError, UnsureError } from './syncError';

/** The attach under way, in the app's profile: written before its first step, gone after its last. */
export const ATTACH_NOTE_FILE = 'attach-under-way.json';

/** Moves `from`'s connector keys to `to`; one `to` holds too is replaced only where `replace` says so. How many moved. */
export type AttachConnectors = (from: Partition, to: Partition, replace: (credentialRef: string) => boolean) => Promise<{ moved: number }>;

/** The keys the person confirmed that this Mac's replace the account's, by name. */
export interface Replacing {
  vendorKeys: VendorKeyName[];
  connectorKeys: string[];
}

export interface AttachNote {
  version: 1;
  from: Partition;
  to: Partition;
  /** The sidecar's rows are the account's: whatever of `from` is left belongs to them. */
  rowsMoved: boolean;
  replacing: Replacing;
}

export class AttachNotes {
  private readonly file: JsonFile<AttachNote | null>;

  constructor(filePath: string) {
    this.file = new JsonFile<AttachNote | null>(filePath, () => null);
  }

  read(): AttachNote | null {
    const note = this.file.read() as Partial<AttachNote> | null;
    const whole = !!note && typeof note === 'object' && note.version === 1 && typeof note.from === 'string' && typeof note.to === 'string' && typeof note.rowsMoved === 'boolean'
      && Array.isArray(note.replacing?.vendorKeys) && Array.isArray(note.replacing.connectorKeys);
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
  vendorKeys?: Pick<AttachableVendorKeys, 'move'>;
  attachConnectors?: AttachConnectors;
  log(event: string, fields?: LogFields): void;
}

/**
 * "Sync this Mac": This Mac's data becomes the account's (design rule 2). The sidecar's rows go first,
 * as it can refuse (PARTITION_BUSY), which leaves everything as it was. The keys follow at once, else
 * the account's turns find none and no key goes up (UA-666, UA-663), then the Build store's rows.
 * Every step ends the same when it is repeated, so an attach that stopped halfway is finished later.
 */
export class LocalAttach {
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: LocalAttachDeps) {}

  /** Whether one is under way, or stopped before its end. */
  get pending(): boolean {
    return this.deps.notes.read() !== null;
  }

  run(to: Partition, replacing: Replacing): Promise<{ rows: number }> {
    return this.inTurn(async () => {
      const { notes } = this.deps;
      const before = notes.read();
      if (before) await this.steps(before);
      const note: AttachNote = { version: 1, from: LOCAL_PARTITION, to, rowsMoved: false, replacing };
      notes.write(note);
      try {
        return await this.steps(note);
      } catch (error) {
        if (error instanceof SyncError && !(error instanceof UnsureError) && !notes.read()?.rowsMoved) notes.clear();
        throw error;
      }
    });
  }

  /** Finishes one that stopped; before the sidecar is up (`engineUp`) only one whose rows it moved already. Whether there was one to finish. */
  finish(engineUp: boolean): Promise<boolean> {
    return this.inTurn(async () => {
      const note = this.deps.notes.read();
      if (!note || (!note.rowsMoved && !engineUp)) return false;
      try {
        await this.steps(note);
        return true;
      } catch (error) {
        this.deps.log('attach waits', { account: note.to, message: String((error as Error).message).slice(0, 200) });
        return false;
      }
    });
  }

  /** The account's data left this Mac: nothing is attached to it any more. */
  forget(account: Partition): void {
    if (this.deps.notes.read()?.to === account) this.deps.notes.clear();
  }

  private async steps(note: AttachNote): Promise<{ rows: number }> {
    const { notes, engine, store, vendorKeys, attachConnectors, log } = this.deps;
    const { from, to, replacing } = note;
    let rows = 0;
    if (!note.rowsMoved) {
      rows = (await engine()?.attach(from, to))?.rows ?? 0;
      notes.write({ ...note, rowsMoved: true });
    }
    const keys = await vendorKeys?.move(from, to, ({ namespace, vendor }) => replacing.vendorKeys.some((key) => key.namespace === namespace && key.vendor === vendor));
    const connectorKeys = await attachConnectors?.(from, to, (credentialRef) => replacing.connectorKeys.includes(credentialRef));
    store.upsertAccount({ id: LOCAL_PARTITION, kind: 'local', displayName: 'This Mac' });
    rows += store.attachPartition(from, to).rows;
    notes.clear();
    log('local data attached', { account: to, rows, ...(keys && { keys: keys.moved }), ...(connectorKeys && { connectorKeys: connectorKeys.moved }) });
    return { rows };
  }

  private inTurn<T>(step: () => Promise<T>): Promise<T> {
    const next = this.last.then(step);
    this.last = next.catch(() => undefined);
    return next;
  }
}
