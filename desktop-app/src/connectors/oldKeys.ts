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
 * One nobody's connector names is kept, used by nothing, until the person removes it in Settings.
 */

/** The file that says which partitions each old key still waits for, in the app's profile; gone with the last old key. */
export const OLD_CONNECTOR_KEYS_FILE = 'old-connector-keys.json';

interface WaitingFile {
  version: 1;
  /** By the key's name: the partitions whose connectors weren't looked at yet. Empty for a key none of them uses. */
  waiting: Record<string, Partition[]>;
}

/**
 * Which partitions each old key waits for. A key is listed the first time it is seen, with the
 * partitions there are then: an account that signs in later never gets it. With a damaged list it
 * can't be told whose a key was, or who has another one since: each waits for nobody, and is kept.
 */
export class OldKeysList implements OldKeysWaiting {
  private readonly file: JsonFile<WaitingFile | null>;
  private readonly waiting: Map<string, Set<Partition>>;

  constructor(filePath: string, old: readonly string[], partitions: readonly Partition[]) {
    const listedBefore = fs.existsSync(filePath);
    this.file = new JsonFile<WaitingFile | null>(filePath, () => null);
    const value = this.file.read() as Partial<WaitingFile> | null;
    const known = value && typeof value === 'object' && value.version === 1 && value.waiting && typeof value.waiting === 'object' ? new Map<string, unknown>(Object.entries(value.waiting)) : null;
    const first = listedBefore && !known ? [] : partitions;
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

  /** The partitions any old key waits for. */
  partitions(): Partition[] {
    return [...new Set([...this.waiting.values()].flatMap((partitions) => [...partitions]))];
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

  /** `from`'s connectors are `to`'s now: so is what they wait for. */
  attached(from: Partition, to: Partition): void {
    let changed = false;
    for (const partitions of this.waiting.values()) {
      if (!partitions.delete(from)) continue;
      partitions.add(to);
      changed = true;
    }
    if (changed) this.write();
  }

  /** The old key is gone. */
  drop(credentialRef: string): void {
    if (this.waiting.delete(credentialRef)) this.write();
  }

  private write(): void {
    if (this.waiting.size) this.file.write({ version: 1, waiting: Object.fromEntries([...this.waiting].map(([ref, partitions]) => [ref, [...partitions]])) });
    else this.file.remove();
  }
}

/** The names of the keys an earlier version left in the vault; a built-in tool's lives there still, and is none. */
export function oldKeyNames(vault: Pick<Secrets, 'names'>): string[] {
  return vault.names('connector').filter((ref) => !BUILT_IN_TOOL_TYPES.has(ref));
}

export interface OldConnectorKeysDeps {
  vault: Secrets;
  keys: Pick<ConnectorKeys, 'adopt'>;
  list: OldKeysList;
  /** The origins a connector of the partition that uses the key is always allowed to reach here (ConnectorAddressApprovals), so that the key was allowed there too. */
  allowed(partition: Partition, credentialRef: string): string[];
  /** This Mac's own partition: nothing in it ever came from an account, so the person added its connectors here. */
  local: Partition;
  log(event: string, fields?: LogFields): void;
}

export class OldConnectorKeys {
  private last: Promise<unknown> = Promise.resolve();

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
      for (const ref of this.deps.list.waitingFor(partition)) {
        try {
          const users = connectors.filter((connector) => connector.credentialRef === ref);
          if (users.length && !(await this.copy(partition, ref, users))) continue;
          this.deps.list.settled(partition, ref);
          await this.finish(ref);
        } catch (error) {
          this.deps.log('old connector key waits', { message: String((error as Error).message).slice(0, 200) });
        }
      }
    });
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

  /** Whether the partition has it now; one that can't be read now is tried again the next time. */
  private async copy(partition: Partition, ref: string, users: readonly StoredConnector[]): Promise<boolean> {
    const { vault, keys, list, allowed, local, log } = this.deps;
    const text = await vault.get('connector', ref);
    if (text === null) return false;
    const origins = partition === local ? users.flatMap((connector) => connectorOrigins(connector) ?? []) : allowed(partition, ref);
    await keys.adopt(partition, ref, text, origins, () => list.isWaiting(ref, partition));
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
