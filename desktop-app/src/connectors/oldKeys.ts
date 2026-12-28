import fs from 'fs';
import { JsonFile } from '../runner/jsonFile';
import type { LogFields } from '../runner/log';
import type { Secrets } from '../runner/secrets';
import type { Partition, StoredConnector } from '../store/buildStore';
import { BUILT_IN_TOOL_TYPES, type ConnectorKeys, type OldKeysWaiting } from './keys';
import { connectorOrigins } from './origins';

/**
 * Versions before UA-663 kept one connector key per name for every account on this Mac: the vault's
 * `connector` namespace, by credentialRef alone. Each is handed out once, as a copy, to every
 * partition known then that has a connector naming it, and goes away when the last one was looked at.
 * It replaces a key the partition has only where no other partition could have been meant: whoever
 * went back to such a version and typed a key there typed it for one account, which it doesn't say.
 * One that nobody got is kept, used by nothing, until the person removes it in Settings.
 */

/** The file that says which partitions each old key still waits for, in the app's profile; gone with the last old key. */
export const OLD_CONNECTOR_KEYS_FILE = 'old-connector-keys.json';

interface WaitingFile {
  version: 1;
  /** By the key's name: the partitions whose connectors weren't looked at yet. Empty for a key none of them uses. */
  waiting: Record<string, Partition[]>;
  /** The names of those that were there when this file was found damaged: whether a connector uses one isn't known. */
  unclear?: string[];
}

/**
 * Which partitions each old key waits for. A key is listed the first time it is seen, with the
 * partitions there are then: an account that signs in later never gets it. With a damaged list it
 * can't be told whose a key was, or who has another one since: each waits for nobody, and is kept.
 */
export class OldKeysList implements OldKeysWaiting {
  private readonly file: JsonFile<WaitingFile | null>;
  private readonly waiting: Map<string, Set<Partition>>;
  private readonly unknown: Set<string>;

  constructor(filePath: string, old: readonly string[], partitions: readonly Partition[]) {
    const listedBefore = fs.existsSync(filePath);
    this.file = new JsonFile<WaitingFile | null>(filePath, () => null);
    const value = this.file.read() as Partial<WaitingFile> | null;
    const known = value && typeof value === 'object' && value.version === 1 && value.waiting && typeof value.waiting === 'object' ? new Map<string, unknown>(Object.entries(value.waiting)) : null;
    const damaged = listedBefore && !known;
    const first = damaged ? [] : partitions;
    this.unknown = new Set(old.filter((ref) => damaged || (Array.isArray(value?.unclear) && value.unclear.includes(ref)) || (known?.has(ref) && !Array.isArray(known.get(ref)))));
    this.waiting = new Map(old.map((ref) => {
      if (!known?.has(ref)) return [ref, new Set(first)];
      const listed = known.get(ref);
      return [ref, new Set(Array.isArray(listed) ? listed.filter((p): p is Partition => typeof p === 'string') : [])];
    }));
    this.write();
  }

  refs(): string[] {
    return [...this.waiting.keys()];
  }

  /** The old keys whose use by the partition isn't known yet. */
  waitingFor(partition: Partition): string[] {
    return [...this.waiting].filter(([, partitions]) => partitions.has(partition)).map(([ref]) => ref);
  }

  isWaiting(credentialRef: string, partition: Partition): boolean {
    return this.waiting.get(credentialRef)?.has(partition) ?? false;
  }

  /** The partitions the old key waits for, or any does. */
  partitions(credentialRef?: string): Partition[] {
    const waiting = credentialRef === undefined ? [...this.waiting.values()] : [this.waiting.get(credentialRef) ?? []];
    return [...new Set(waiting.flatMap((partitions) => [...partitions]))];
  }

  /** Whether every partition was looked at for this key. */
  over(credentialRef: string): boolean {
    return this.waiting.get(credentialRef)?.size === 0;
  }

  /** The partition was looked at, or has its own key or none by the person's word: it doesn't get the old one any more. */
  settled(partition: Partition, credentialRef: string | null): void {
    let changed = false;
    for (const [ref, partitions] of this.waiting) if (credentialRef === null || ref === credentialRef) changed = partitions.delete(partition) || changed;
    if (changed) this.write();
  }

  /** Whether nobody can tell any more which connectors use it. */
  unclear(credentialRef: string): boolean {
    return this.unknown.has(credentialRef);
  }

  /** The old key is gone. */
  drop(credentialRef: string): void {
    this.unknown.delete(credentialRef);
    if (this.waiting.delete(credentialRef)) this.write();
  }

  private write(): void {
    if (this.waiting.size) this.file.write({ version: 1, waiting: Object.fromEntries([...this.waiting].map(([ref, partitions]) => [ref, [...partitions]])), ...(this.unknown.size && { unclear: [...this.unknown] }) });
    else this.file.remove();
  }
}

/** The names of the keys an earlier version left in the vault; a built-in tool's lives there still, and is none. */
export function oldKeyNames(vault: Pick<Secrets, 'names'>): string[] {
  return vault.names('connector').filter((ref) => !BUILT_IN_TOOL_TYPES.has(ref));
}

export interface OldConnectorKeysDeps {
  vault: Secrets;
  keys: Pick<ConnectorKeys, 'adopt' | 'has' | 'addressesOf'>;
  list: OldKeysList;
  /** The origins a connector of the partition that uses the key is always allowed to reach here (ConnectorAddressApprovals), so that the key was allowed there too. */
  allowed(partition: Partition, credentialRef: string): string[];
  /** This Mac's own partition: nothing in it ever came from an account, so the person added its connectors here. */
  local: Partition;
  log(event: string, fields?: LogFields): void;
}

export class OldConnectorKeys {
  private last: Promise<unknown> = Promise.resolve();
  /** The connectors of the partitions looked at since the launch. */
  private readonly looked = new Map<Partition, readonly StoredConnector[]>();

  constructor(private readonly deps: OldConnectorKeysDeps) {}

  /** Finishes what a stop cut off after the last partition was looked at. */
  start(): Promise<void> {
    return this.inTurn(async () => {
      for (const ref of this.deps.list.refs()) await this.finish(ref);
    });
  }

  /**
   * Gives the partition the old keys its `connectors` name, once they were read. The copy is read
   * back before the partition is off the list, and the old key goes only after the last partition, so
   * that a stop at any point repeats a step and loses nothing. An account's copy goes only where this
   * Mac can tell that the person allowed it; anywhere else its first use asks.
   */
  take(partition: Partition, connectors: readonly StoredConnector[]): Promise<void> {
    if (!this.deps.list.waitingFor(partition).length) return Promise.resolve();
    return this.inTurn(async () => {
      this.looked.set(partition, connectors);
      // One that waited for another partition may be decided now that this one was looked at.
      for (let again = true; again;) {
        again = false;
        for (const [each, its] of this.looked) again = (await this.look(each, its)) || again;
      }
    });
  }

  /** Whether any of the partition's old keys was decided. */
  private async look(partition: Partition, connectors: readonly StoredConnector[]): Promise<boolean> {
    let decided = false;
    for (const ref of this.deps.list.waitingFor(partition)) {
      try {
        const users = connectors.filter((connector) => connector.credentialRef === ref);
        if (users.length && !(await this.copy(partition, ref, users))) continue;
        this.deps.list.settled(partition, ref);
        decided = true;
        await this.finish(ref);
      } catch (error) {
        this.deps.log('old connector key waits', { message: String((error as Error).message).slice(0, 200) });
      }
    }
    return decided;
  }

  /** The old keys no connector here uses, by name. */
  unused(): string[] {
    const { vault, list } = this.deps;
    return oldKeyNames(vault).filter((ref) => list.over(ref));
  }

  /** The person removed one of `unused`. */
  remove(credentialRef: string): Promise<boolean> {
    return this.inTurn(async () => {
      if (!this.unused().includes(credentialRef)) return false;
      await this.deps.vault.delete('connector', credentialRef);
      this.deps.list.drop(credentialRef);
      return true;
    });
  }

  /** Whether the partition has it now, or keeps its own; one that can't be read or decided now is tried again the next time. */
  private async copy(partition: Partition, ref: string, users: readonly StoredConnector[]): Promise<boolean> {
    const { vault, keys, list, allowed, local, log } = this.deps;
    const text = await vault.get('connector', ref);
    if (text === null) return false;
    const its = keys.has(partition, ref) ? await vault.get('connector-key', `${partition}/${ref}`) : null;
    if (keys.has(partition, ref) && its !== text) {
      if (vault.names('connector-key').some((name) => name.slice(name.indexOf('/') + 1) === ref && name !== `${partition}/${ref}`)) return true;
      if (list.partitions(ref).length > 1) return false;
    }
    const origins = partition === local ? users.flatMap((connector) => connectorOrigins(connector) ?? []) : allowed(partition, ref);
    await keys.adopt(partition, ref, text, its === text ? [...keys.addressesOf(partition, ref), ...origins] : origins, () => list.isWaiting(ref, partition));
    if (!list.isWaiting(ref, partition)) return true;
    if ((await vault.get('connector-key', `${partition}/${ref}`)) !== text) return false;
    log('old connector key handed out', { credentialRef: ref, addresses: origins.length });
    return true;
  }

  /** After the last partition: the old key goes where a partition has the same one; one nobody has stays. */
  private async finish(ref: string): Promise<void> {
    const { vault, list } = this.deps;
    if (!list.over(ref)) return;
    const text = await vault.get('connector', ref);
    if (text === null) return;
    for (const name of vault.names('connector-key')) {
      if (name.slice(name.indexOf('/') + 1) !== ref || (await vault.get('connector-key', name)) !== text) continue;
      await vault.delete('connector', ref);
      list.drop(ref);
      return;
    }
  }

  private inTurn<T>(step: () => Promise<T>): Promise<T> {
    const next = this.last.then(step);
    this.last = next.catch(() => undefined);
    return next;
  }
}

export interface UnusedKeysDeps {
  old: Pick<OldConnectorKeys, 'unused' | 'remove'>;
  keys: Pick<ConnectorKeys, 'own' | 'delete'>;
  /** The names of the keys This Mac's own connectors use now; null when that can't be told. */
  inUse(): Promise<ReadonlySet<string> | null>;
  local: Partition;
}

/** The connector keys on this Mac that nothing uses, by name: earlier versions', and This Mac's own, as a "Sync this Mac" that stopped halfway leaves one. The person removes them in Settings. */
export class UnusedKeys {
  constructor(private readonly deps: UnusedKeysDeps) {}

  async list(): Promise<string[]> {
    return [...new Set([...this.deps.old.unused(), ...(await this.left())])];
  }

  async remove(credentialRef: string): Promise<boolean> {
    const removed = await this.deps.old.remove(credentialRef);
    if (!(await this.left()).includes(credentialRef)) return removed;
    await this.deps.keys.delete(this.deps.local, credentialRef);
    return true;
  }

  private async left(): Promise<string[]> {
    const used = await this.deps.inUse();
    return used ? this.deps.keys.own(this.deps.local).filter((ref) => !used.has(ref)) : [];
  }
}
