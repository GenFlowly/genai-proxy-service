import { JsonFile } from '../runner/jsonFile';
import type { CredentialMap, FoundKey, NotedKey, Secrets } from '../runner/secrets';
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

/**
 * A key that isn't the one the cloud took last. `typed`: the person's own later word, so it goes up in
 * the place of the cloud's. `moved`: it came with "Sync this Mac" and nobody was asked about one the
 * cloud may have, so it goes up only where the cloud has none.
 */
export type ChangedHere = 'typed' | 'moved';

interface AddressesFile {
  version: 1;
  /** By partition, then the key's name: the origins (scheme, host and port) it goes to. */
  partitions: Record<Partition, Record<string, string[]>>;
  /** The same way: the keys that changed here since the cloud took them. */
  changed?: Record<Partition, Record<string, ChangedHere>>;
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

type ByKey<T> = Map<Partition, Map<string, T>>;

function byKey<T>(value: unknown, take: (of: unknown) => T | null): ByKey<T> {
  const partitions = value && typeof value === 'object' ? Object.entries(value) : [];
  return new Map(partitions.filter(([, refs]) => !!refs && typeof refs === 'object')
    .map(([partition, refs]) => [partition, new Map(Object.entries(refs as object).map(([ref, of]): [string, T | null] => [ref, take(of)]).filter((e): e is [string, T] => e[1] !== null))]));
}

const asRecord = <T>(all: ByKey<T>): Record<Partition, Record<string, T>> => Object.fromEntries([...all].filter(([, refs]) => refs.size).map(([partition, refs]) => [partition, Object.fromEntries(refs)]));

function put<T>(all: ByKey<T>, partition: Partition, credentialRef: string, value: T | null): void {
  const refs = all.get(partition) ?? new Map<string, T>();
  if (value === null) refs.delete(credentialRef);
  else refs.set(credentialRef, value);
  all.set(partition, refs);
}

/** Where each key goes, and which ones changed here since the cloud took them. A damaged file is no address for any key. */
class KeyAddresses {
  private readonly file: JsonFile<AddressesFile>;

  constructor(filePath: string) {
    this.file = new JsonFile<AddressesFile>(filePath, () => ({ version: 1, partitions: {} }));
  }

  private read(): { origins: ByKey<string[]>; changed: ByKey<ChangedHere> } {
    const value = this.file.read() as Partial<AddressesFile> | null;
    const known = value && typeof value === 'object' && value.version === 1 ? value : null;
    return {
      origins: byKey(known?.partitions, (origins) => (Array.isArray(origins) ? origins.filter((o): o is string => typeof o === 'string') : [])),
      changed: byKey(known?.changed, (how) => (how === 'typed' || how === 'moved' ? how : null)),
    };
  }

  of(partition: Partition, credentialRef: string): string[] {
    return this.read().origins.get(partition)?.get(credentialRef) ?? [];
  }

  changed(partition: Partition, credentialRef: string): ChangedHere | null {
    return this.read().changed.get(partition)?.get(credentialRef) ?? null;
  }

  /** The key's addresses are these and no other; none forgets them all. Whether anything changed. */
  put(partition: Partition, credentialRef: string, origins: readonly string[]): boolean {
    const all = this.read();
    const next = [...new Set(origins)];
    const now = all.origins.get(partition)?.get(credentialRef) ?? [];
    if (now.length === next.length && next.every((origin) => now.includes(origin))) return false;
    put(all.origins, partition, credentialRef, next.length ? next : null);
    this.write(all);
    return true;
  }

  mark(partition: Partition, credentialRef: string, how: ChangedHere | null): void {
    const all = this.read();
    if ((all.changed.get(partition)?.get(credentialRef) ?? null) === how) return;
    put(all.changed, partition, credentialRef, how);
    this.write(all);
  }

  forgetPartition(partition: Partition): void {
    const all = this.read();
    if ([all.origins.delete(partition), all.changed.delete(partition)].includes(true)) this.write(all);
  }

  private write({ origins, changed }: { origins: ByKey<string[]>; changed: ByKey<ChangedHere> }): void {
    this.file.write({ version: 1, partitions: asRecord(origins), changed: asRecord(changed) });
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
      return this.write(partition, credentialRef, JSON.stringify(credentials), origins, 'typed');
    });
  }

  /**
   * Keeps an earlier version's key as the partition's, unless it was `settled` before its turn came
   * (oldKeys.ts). That version sent its keys up itself; one in the place of another key here was typed later.
   */
  adopt(partition: Partition, credentialRef: string, text: string, origins: readonly string[], waiting: () => boolean): Promise<void> {
    return this.inTurn(async () => {
      if (!waiting()) return;
      const another = this.has(partition, credentialRef) && (await this.vault.get('connector-key', keyName(partition, credentialRef))) !== text;
      await this.write(partition, credentialRef, text, origins, another ? 'typed' : null);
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

  /** Whether the partition's key changed here since the cloud took one, and how. */
  changedHere(partition: Partition, credentialRef: string): ChangedHere | null {
    return this.has(partition, credentialRef) ? this.addresses.changed(partition, credentialRef) : null;
  }

  /** The cloud took `held`: the key is no longer one it doesn't have, unless it changed again meanwhile. */
  uploaded(partition: Partition, credentialRef: string, held: Pick<HeldKey, 'unchanged'>): void {
    if (held.unchanged()) this.addresses.mark(partition, credentialRef, null);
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

  /** `from`'s own keys as "Sync this Mac" finds them, by name. */
  present(from: Partition, to: Partition): Record<string, FoundKey> {
    return Object.fromEntries(this.own(from).map((ref) => [ref, { from: this.vault.stamp('connector-key', keyName(from, ref))!, to: this.vault.stamp('connector-key', keyName(to, ref)) }]));
  }

  /**
   * Moves the `noted` keys from `from` to `to`, each with the addresses it went to. One that isn't on
   * both sides as it was found stays, and so does one that would replace `to`'s where the person
   * didn't confirm it. Repeated after a stop, it ends the same.
   */
  move(from: Partition, to: Partition, noted: Record<string, NotedKey>): Promise<{ moved: number; kept: number }> {
    return this.inTurn(async () => {
      this.old?.attached(from, to);
      for (const ref of this.own(to)) this.old?.settled(to, ref);
      let moved = 0;
      let kept = 0;
      for (const ref of this.own(from)) {
        const key = noted[ref];
        const [here, there] = [keyName(from, ref), keyName(to, ref)];
        if (!key || this.vault.stamp('connector-key', here) !== key.from) continue;
        const mayReplace = this.vault.stamp('connector-key', there) === key.to && (key.to === null || key.replace);
        const text = await this.vault.get('connector-key', here);
        const same = text !== null && text === await this.vault.get('connector-key', there);
        if (text === null || (!same && !mayReplace)) {
          kept += 1;
          continue;
        }
        this.old?.settled(to, ref);
        if (!same) await this.write(to, ref, text, this.addresses.of(from, ref), key.replace ? 'typed' : 'moved');
        // A move that a stop cut off before its last step: the key is there, its addresses may not be.
        else if (this.addresses.put(to, ref, [...this.addresses.of(to, ref), ...this.addresses.of(from, ref)])) this.tell({ partition: to, credentialRef: ref, what: 'allowed' });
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

  /** The addresses go before the key changes and come back after it, so a key is never kept beside another one's; that it `changed` is kept before it does. */
  private async write(partition: Partition, credentialRef: string, text: string, origins: readonly string[], changed: ChangedHere | null): Promise<void> {
    this.bump(partition, credentialRef);
    this.addresses.put(partition, credentialRef, []);
    if (changed) this.addresses.mark(partition, credentialRef, changed);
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
      this.addresses.mark(partition, credentialRef, null);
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
