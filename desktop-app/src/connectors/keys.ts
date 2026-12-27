import { JsonFile } from '../runner/jsonFile';
import type { CredentialMap, Secrets } from '../runner/secrets';
import type { Partition, StoredConnector } from '../store/buildStore';
import { connectorOrigins, originsOf } from './origins';

/**
 * A remote connector's key on this Mac (P-UA-41, UA-663). It belongs to one partition (This Mac or an
 * account): a connector of another one that names the same key never gets it. And it goes only to the
 * addresses the person gave it to on this Mac: where they typed it for, or what they answered "always"
 * to. A connector's address can come from the account, so an address is never added by a sync.
 */

/** The keys the platform's own tools keep under their toolType (DynamoDBConstants.BUILT_IN_TOOL_TYPES): never a connector's, and never removed with one. */
export const BUILT_IN_TOOL_TYPES: ReadonlySet<string> = new Set(['WEB_SEARCH']);

/** The file the addresses each key goes to are kept in, in the app's profile only. */
export const CONNECTOR_KEY_ADDRESSES_FILE = 'connector-key-addresses.json';

interface AddressesFile {
  version: 1;
  /** By partition, then the key's name: the origins (scheme, host and port) it goes to. */
  partitions: Record<Partition, Record<string, string[]>>;
}

/** A key read for one use. */
export interface HeldKey {
  credentials: CredentialMap;
  /** Whether it is still the key that is kept and nothing it goes to was taken back: asked just before it is sent. */
  unchanged(): boolean;
}

/** What happened to a key: another value, none any more or an address taken back (`changed`), or one more address (`allowed`). */
export type KeyChange = { partition: Partition; credentialRef: string; what: 'changed' | 'allowed' };

/** The earlier versions' keys still to be handed out (oldKeys.ts): a partition that is given its own key, or loses it, doesn't get the old one afterwards. */
export interface OldKeysWaiting {
  settled(partition: Partition, credentialRef: string | null): void;
  attached(from: Partition, to: Partition): void;
}

/** The JSON credential map, or null for anything else. */
export function credentialMap(text: string | null): CredentialMap | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return null;
  }
}

/** Where each key goes. A damaged file is no address for any key. */
class KeyAddresses {
  private readonly file: JsonFile<AddressesFile>;

  constructor(filePath: string) {
    this.file = new JsonFile<AddressesFile>(filePath, () => ({ version: 1, partitions: {} }));
  }

  private read(): Map<Partition, Map<string, string[]>> {
    const value = this.file.read() as Partial<AddressesFile> | null;
    const partitions = value && typeof value === 'object' && value.version === 1 && value.partitions && typeof value.partitions === 'object' ? value.partitions : {};
    return new Map(Object.entries(partitions).filter(([, refs]) => !!refs && typeof refs === 'object')
      .map(([partition, refs]) => [partition, new Map(Object.entries(refs)
        .map(([ref, origins]): [string, string[]] => [ref, Array.isArray(origins) ? origins.filter((o): o is string => typeof o === 'string') : []]))]));
  }

  of(partition: Partition, credentialRef: string): string[] {
    return this.read().get(partition)?.get(credentialRef) ?? [];
  }

  /** The key's addresses are these and no other; none forgets them all. Whether anything changed. */
  put(partition: Partition, credentialRef: string, origins: readonly string[]): boolean {
    const partitions = this.read();
    const refs = partitions.get(partition) ?? new Map<string, string[]>();
    const next = [...new Set(origins)];
    const now = refs.get(credentialRef) ?? [];
    if (now.length === next.length && next.every((origin) => now.includes(origin))) return false;
    if (next.length) refs.set(credentialRef, next);
    else refs.delete(credentialRef);
    partitions.set(partition, refs);
    this.write(partitions);
    return true;
  }

  forgetPartition(partition: Partition): void {
    const partitions = this.read();
    if (partitions.delete(partition)) this.write(partitions);
  }

  private write(partitions: Map<Partition, Map<string, string[]>>): void {
    this.file.write({ version: 1, partitions: Object.fromEntries([...partitions].filter(([, refs]) => refs.size).map(([partition, refs]) => [partition, Object.fromEntries(refs)])) });
  }
}

/**
 * The origins a key the person saved on the page goes to: the `addresses` they typed it for while they
 * added a connector, or, for a new key of the connector `connectorId`, those of its own addresses the
 * key before it was already allowed to. A new address of a connector never comes with the key: its
 * first use asks.
 */
export function savedOrigins(
  keys: Pick<ConnectorKeys, 'addressesOf'>, partition: Partition, credentialRef: string, saved: { addresses?: unknown; connectorId?: unknown },
  connectors: { connector(partition: Partition, id: string): StoredConnector | null },
): string[] {
  if (Array.isArray(saved.addresses)) return originsOf(saved.addresses);
  const connector = typeof saved.connectorId === 'string' ? connectors.connector(partition, saved.connectorId) : null;
  if (!connector || connector.credentialRef !== credentialRef) return [];
  const its = connectorOrigins(connector) ?? [];
  return keys.addressesOf(partition, credentialRef).filter((origin) => its.includes(origin));
}

/** A connector as its key's way to the cloud sees it. */
export interface KeyUser {
  credentialRef: string;
  /** Where it takes its key (connectorOrigins); null where that can't be told. */
  origins: readonly string[] | null;
}

/**
 * Whether the key may leave this Mac: the cloud sends it wherever a connector of the account that
 * names it leads, so each of them has to be at addresses the person allowed the key to go to.
 */
export function mayLeave(keys: Pick<ConnectorKeys, 'goesTo'>, partition: Partition, credentialRef: string, connectors: readonly KeyUser[]): boolean {
  return connectors.filter((c) => c.credentialRef === credentialRef).every(({ origins }) => !!origins?.length && origins.every((origin) => keys.goesTo(partition, credentialRef, origin)));
}

/** A connector as mayLeave takes it. */
export const keyUser = (connector: StoredConnector): KeyUser => ({ credentialRef: connector.credentialRef, origins: connectorOrigins(connector) });

export interface ConnectorKeysOptions {
  vault: Secrets;
  /** The addresses file's path. */
  addresses: string;
  old?: OldKeysWaiting;
}

export class ConnectorKeys {
  private readonly vault: Secrets;
  private readonly addresses: KeyAddresses;
  private readonly old: OldKeysWaiting | undefined;
  private readonly listeners: ((change: KeyChange) => void)[] = [];
  /** Counts what `unchanged` compares: up when a change of a key begins, and again when it ended. */
  private readonly revisions = new Map<string, number>();
  private last: Promise<unknown> = Promise.resolve();

  constructor(options: ConnectorKeysOptions) {
    this.vault = options.vault;
    this.addresses = new KeyAddresses(options.addresses);
    this.old = options.old;
  }

  /** Hears each change once it is done. */
  onChange(listener: (change: KeyChange) => void): void {
    this.listeners.push(listener);
  }

  /** The partition's key for its own use, or null when it has none or it can't be read. A built-in tool's is no connector's. */
  async read(partition: Partition, credentialRef: string): Promise<HeldKey | null> {
    if (BUILT_IN_TOOL_TYPES.has(credentialRef)) return null;
    const revision = this.revision(partition, credentialRef);
    const credentials = credentialMap(await this.vault.get('connector-key', keyName(partition, credentialRef)));
    return credentials && { credentials, unchanged: () => this.revision(partition, credentialRef) === revision };
  }

  /** Whether the partition has one, without reading it. */
  has(partition: Partition, credentialRef: string): boolean {
    return BUILT_IN_TOOL_TYPES.has(credentialRef)
      ? this.vault.names('connector').includes(credentialRef)
      : this.vault.names('connector-key').includes(keyName(partition, credentialRef));
  }

  /** The names of the partition's keys, and of the built-in tools' that are kept. */
  refs(partition: Partition): string[] {
    return [...this.vault.names('connector').filter((ref) => BUILT_IN_TOOL_TYPES.has(ref)), ...this.own(partition)];
  }

  /** Changes with the key itself, never with an address it is given: what an answer about the key was for. */
  revision(partition: Partition, credentialRef: string): number {
    return this.revisions.get(keyName(partition, credentialRef)) ?? 0;
  }

  /** Keeps a key for the origins it was typed for, and for no other: what the one before it went to is forgotten first. */
  set(partition: Partition, credentialRef: string, credentials: CredentialMap, origins: readonly string[] = []): Promise<void> {
    return this.inTurn(async () => {
      if (BUILT_IN_TOOL_TYPES.has(credentialRef)) {
        await this.vault.set('connector', credentialRef, JSON.stringify(credentials));
        return this.changed(partition, credentialRef);
      }
      this.old?.settled(partition, credentialRef);
      return this.write(partition, credentialRef, JSON.stringify(credentials), origins);
    });
  }

  /** Keeps an earlier version's key as the partition's, unless it was `settled` before its turn came (oldKeys.ts). */
  adopt(partition: Partition, credentialRef: string, text: string, origins: readonly string[], waiting: () => boolean): Promise<void> {
    return this.inTurn(async () => {
      if (waiting()) await this.write(partition, credentialRef, text, origins);
    });
  }

  delete(partition: Partition, credentialRef: string): Promise<void> {
    return this.inTurn(async () => {
      if (BUILT_IN_TOOL_TYPES.has(credentialRef)) {
        await this.vault.delete('connector', credentialRef);
        return this.changed(partition, credentialRef);
      }
      this.old?.settled(partition, credentialRef);
      return this.remove(partition, credentialRef);
    });
  }

  /** Whether the partition's key may be sent to `origin`. */
  goesTo(partition: Partition, credentialRef: string, origin: string): boolean {
    return !BUILT_IN_TOOL_TYPES.has(credentialRef) && this.has(partition, credentialRef) && this.addresses.of(partition, credentialRef).includes(origin);
  }

  /** The origins the partition's key may be sent to. */
  addressesOf(partition: Partition, credentialRef: string): string[] {
    return this.has(partition, credentialRef) ? this.addresses.of(partition, credentialRef) : [];
  }

  /** The person said the key may always be sent to `origin`. */
  allow(partition: Partition, credentialRef: string, origin: string): void {
    if (BUILT_IN_TOOL_TYPES.has(credentialRef) || !this.has(partition, credentialRef)) return;
    if (this.addresses.put(partition, credentialRef, [...this.addresses.of(partition, credentialRef), origin])) this.tell({ partition, credentialRef, what: 'allowed' });
  }

  /** The person took that back. */
  takeBack(partition: Partition, credentialRef: string, origin: string): void {
    const now = this.addresses.of(partition, credentialRef);
    if (!now.includes(origin)) return;
    this.addresses.put(partition, credentialRef, now.filter((o) => o !== origin));
    this.bump(partition, credentialRef);
    this.changed(partition, credentialRef);
  }

  /** Deletes the partition's keys and what they went to; a built-in tool's stays. How many went. */
  removePartition(partition: Partition): Promise<number> {
    return this.inTurn(async () => {
      this.old?.settled(partition, null);
      const refs = this.own(partition);
      for (const ref of refs) await this.remove(partition, ref);
      this.addresses.forgetPartition(partition);
      return refs.length;
    });
  }

  /**
   * Moves `from`'s keys to `to`, each with the addresses it went to. Another one `to` has by the same
   * name is replaced where `replace` says the person confirmed it; otherwise both stay where they are.
   * Repeated after a stop, it ends the same.
   */
  move(from: Partition, to: Partition, replace: (credentialRef: string) => boolean): Promise<{ moved: number; kept: number }> {
    return this.inTurn(async () => {
      this.old?.attached(from, to);
      for (const ref of this.own(to)) this.old?.settled(to, ref);
      let moved = 0;
      let kept = 0;
      for (const ref of this.own(from)) {
        const text = await this.vault.get('connector-key', keyName(from, ref));
        const same = this.has(to, ref) && text === await this.vault.get('connector-key', keyName(to, ref));
        if (text === null || (this.has(to, ref) && !same && !replace(ref))) {
          kept += 1;
          continue;
        }
        this.old?.settled(to, ref);
        await this.write(to, ref, text, [...(same ? this.addresses.of(to, ref) : []), ...this.addresses.of(from, ref)]);
        await this.remove(from, ref);
        moved += 1;
      }
      return { moved, kept };
    });
  }

  /** The names of the partition's own keys: what removePartition deletes. */
  own(partition: Partition): string[] {
    const prefix = keyName(partition, '');
    return this.vault.names('connector-key').filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length));
  }

  /** The addresses go before the key changes and come back after it, so a key is never kept beside another one's. */
  private async write(partition: Partition, credentialRef: string, text: string, origins: readonly string[]): Promise<void> {
    this.bump(partition, credentialRef);
    this.addresses.put(partition, credentialRef, []);
    try {
      await this.vault.set('connector-key', keyName(partition, credentialRef), text);
      this.addresses.put(partition, credentialRef, origins);
    } finally {
      this.bump(partition, credentialRef);
      this.changed(partition, credentialRef);
    }
  }

  private async remove(partition: Partition, credentialRef: string): Promise<void> {
    this.bump(partition, credentialRef);
    this.addresses.put(partition, credentialRef, []);
    try {
      await this.vault.delete('connector-key', keyName(partition, credentialRef));
    } finally {
      // Whoever answered a question about it meanwhile answered for the key that is gone.
      this.addresses.put(partition, credentialRef, []);
      this.changed(partition, credentialRef);
    }
  }

  private bump(partition: Partition, credentialRef: string): void {
    this.revisions.set(keyName(partition, credentialRef), this.revision(partition, credentialRef) + 1);
  }

  private changed(partition: Partition, credentialRef: string): void {
    this.tell({ partition, credentialRef, what: 'changed' });
  }

  private tell(change: KeyChange): void {
    for (const listener of this.listeners) listener(change);
  }

  /** One change after the other: a key's value and its addresses are two files. */
  private inTurn<T>(change: () => Promise<T>): Promise<T> {
    const next = this.last.then(change);
    this.last = next.catch(() => undefined);
    return next;
  }
}

/** A partition's name has no slash in it, so a name in the vault is one partition's only. */
const keyName = (partition: Partition, credentialRef: string) => `${partition}/${credentialRef}`;
