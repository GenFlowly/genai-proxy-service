import { JsonFile } from '../runner/jsonFile';
import type { CredentialMap, Secrets } from '../runner/secrets';
import type { Partition, StoredConnector } from '../store/buildStore';
import { connectorOrigins, originsOf } from './origins';
import type { Sealed } from './sealing';

/** Kotlin's Char.isWhitespace, which String.trim and isBlank use: a key's name is read as the proxy reads it. */
const KT_SPACE = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const KT_TRIM = new RegExp(`^[${KT_SPACE}]+|[${KT_SPACE}]+$`, 'g');
export const ktTrim = (text: string): string => text.replace(KT_TRIM, '');

/**
 * A remote connector's key on this Mac (P-UA-41, UA-663). It belongs to one partition (This Mac or an
 * account): a connector of another one that names the same key never gets it. And it goes only to the
 * addresses the person gave it to on this Mac: where they typed it for, or what they answered "always"
 * to. A connector's address can come from the account, so an address is never added by a sync.
 */

/**
 * The name a connector gives its key, or a key is kept under, as the page sends it; '' without one. Read
 * as the engine's half and the cloud read it (items/connectors.py key_name, http_tool.py), which JavaScript's
 * own trim doesn't: genai-engine/tests/fixtures/key_names.json has the cases. Null for one with U+0085 in
 * it, which each of them would read as another name: it is refused with KEY_NAME_INVALID.
 */
export const typedKeyName = (value: unknown): string | null => (typeof value !== 'string' ? '' : value.includes('\u0085') ? null : ktTrim(value));

/** The keys the platform's own tools keep under their toolType (DynamoDBConstants.BUILT_IN_TOOL_TYPES): never a connector's, and never removed with one. */
export const BUILT_IN_TOOL_TYPES: ReadonlySet<string> = new Set(['WEB_SEARCH']);

/** The file the addresses each key goes to are kept in, and what the cloud has of each, in the app's profile only. */
export const CONNECTOR_KEY_ADDRESSES_FILE = 'connector-key-addresses.json';

/**
 * A key that isn't known to be the one the cloud has. `typed`: the person's own later word, so it goes
 * up in the place of the cloud's. The others go up only where the cloud has none. `moved`: it came with
 * "Sync this Mac" and nobody was asked about one the cloud may have, or the cloud kept another one.
 * `old`: an earlier version kept it, and that one never sent up a key typed again, so the cloud's may be
 * this one or an older one.
 */
export type ChangedHere = 'typed' | 'moved' | 'old';
const CHANGED_HERE: ReadonlySet<unknown> = new Set<ChangedHere>(['typed', 'moved', 'old']);

/**
 * Which key the cloud has by a name: its `savedAt` as the server wrote it, which is only ever compared
 * as text, or NONE_STORED.
 */
export type CloudKey = string;
export const NONE_STORED: CloudKey = 'none';

interface AddressesFile {
  version: 1;
  /** By partition, then the key's name: the origins (scheme, host and port) it goes to. */
  partitions: Record<Partition, Record<string, string[]>>;
  /** The same way: the keys that changed here since the cloud took them. */
  changed?: Record<Partition, Record<string, ChangedHere>>;
  /** The same way: the cloud's key each may take the place of, where that is known. */
  replaces?: Record<Partition, Record<string, CloudKey>>;
  /** The same way: the key as it was sent to the cloud, sealed for it alone, while no answer to that came. */
  sent?: Record<Partition, Record<string, Sealed>>;
  /** The same way, the vendor keys too, by their label: those the cloud kept another one of, until the person was told. */
  untold?: Record<Partition, Record<string, true>>;
}

/** A key read for one use. */
export interface HeldKey {
  credentials: CredentialMap;
  /** Whether it is still the key that is kept and nothing it goes to was taken back: asked just before it is sent. */
  unchanged(): boolean;
  /** Whether it is still the key that is kept, wherever that may go by now. */
  same(): boolean;
}

/** What happened to a key: another value, none any more or an address taken back (`changed`), or one more address (`allowed`). */
export type KeyChange = { partition: Partition; credentialRef: string; what: 'changed' | 'allowed' };

/** The earlier versions' keys still to be handed out (oldKeys.ts): a partition that is given its own key, or loses it, doesn't get the old one afterwards. */
export interface OldKeysWaiting {
  settled(partition: Partition, credentialRef: string | null): void;
  isWaiting(credentialRef: string, partition: Partition): boolean;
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

interface KeptOfKeys {
  origins: ByKey<string[]>;
  changed: ByKey<ChangedHere>;
  replaces: ByKey<CloudKey>;
  sent: ByKey<Sealed>;
  untold: ByKey<true>;
}

/** Where each key goes, which ones changed here since the cloud took them and which of the cloud's each may replace. A damaged file is no address for any key. */
class KeyAddresses {
  private readonly file: JsonFile<AddressesFile>;

  constructor(filePath: string) {
    this.file = new JsonFile<AddressesFile>(filePath, () => ({ version: 1, partitions: {} }));
  }

  private read(): KeptOfKeys {
    const value = this.file.read() as Partial<AddressesFile> | null;
    const known = value && typeof value === 'object' && value.version === 1 ? value : null;
    return {
      origins: byKey(known?.partitions, (origins) => (Array.isArray(origins) ? origins.filter((o): o is string => typeof o === 'string') : [])),
      changed: byKey(known?.changed, (how) => (CHANGED_HERE.has(how) ? how as ChangedHere : null)),
      replaces: byKey(known?.replaces, (its) => (typeof its === 'string' && its ? its : null)),
      sent: byKey(known?.sent, (its) => (typeof (its as Sealed | null)?.keyId === 'string' ? its as Sealed : null)),
      untold: byKey(known?.untold, (its) => (its === true ? its : null)),
    };
  }

  of(partition: Partition, credentialRef: string): string[] {
    return this.read().origins.get(partition)?.get(credentialRef) ?? [];
  }

  changed(partition: Partition, credentialRef: string): ChangedHere | null {
    return this.read().changed.get(partition)?.get(credentialRef) ?? null;
  }

  replaces(partition: Partition, credentialRef: string): CloudKey | null {
    return this.read().replaces.get(partition)?.get(credentialRef) ?? null;
  }

  sent(partition: Partition, credentialRef: string): Sealed | null {
    return this.read().sent.get(partition)?.get(credentialRef) ?? null;
  }

  untold(partition: Partition): string[] {
    return [...(this.read().untold.get(partition)?.keys() ?? [])];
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

  /** The key is another one, or the cloud answered about it: what was sent before that, or untold, is over. */
  mark(partition: Partition, credentialRef: string, how: ChangedHere | null, replaces: CloudKey | null = null, untold = false): void {
    this.keep(partition, credentialRef, { changed: how, replaces, sent: null, untold: untold || null });
  }

  /** Writes what differs from what is kept of the key. */
  keep(partition: Partition, credentialRef: string, of: { changed?: ChangedHere | null; replaces?: CloudKey | null; sent?: Sealed | null; untold?: true | null }): void {
    const all = this.read();
    let differs = false;
    for (const [field, value] of Object.entries(of) as [keyof typeof of, unknown][]) {
      const kept = all[field] as ByKey<unknown>;
      if ((kept.get(partition)?.get(credentialRef) ?? null) === value) continue;
      put(kept, partition, credentialRef, value);
      differs = true;
    }
    if (differs) this.write(all);
  }

  forgetPartition(partition: Partition): void {
    const all = this.read();
    if (Object.values(all).map((kept) => kept.delete(partition)).includes(true)) this.write(all);
  }

  private write({ origins, changed, replaces, sent, untold }: KeptOfKeys): void {
    this.file.write({ version: 1, partitions: asRecord(origins), changed: asRecord(changed), replaces: asRecord(replaces), sent: asRecord(sent), untold: asRecord(untold) });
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
  /** The cloud's key by that name as this Mac knows it now (KeyUploader.known): what one that is typed now may replace. Null where it doesn't know. */
  inCloud?(partition: Partition, credentialRef: string): CloudKey | null;
}

export class ConnectorKeys {
  private readonly vault: Secrets;
  private readonly addresses: KeyAddresses;
  private readonly old: OldKeysWaiting | undefined;
  private readonly inCloud: NonNullable<ConnectorKeysOptions['inCloud']>;
  private readonly listeners: ((change: KeyChange) => void)[] = [];
  /** Counts what `unchanged` compares: up when a change of a key begins, and again when it ended. */
  private readonly revisions = new Map<string, number>();
  /** The same for `same`: the changes of the key itself. */
  private readonly values = new Map<string, number>();
  private last: Promise<unknown> = Promise.resolve();

  constructor(options: ConnectorKeysOptions) {
    this.vault = options.vault;
    this.addresses = new KeyAddresses(options.addresses);
    this.old = options.old;
    this.inCloud = options.inCloud ?? (() => null);
  }

  /** Hears each change once it is done. */
  onChange(listener: (change: KeyChange) => void): void {
    this.listeners.push(listener);
  }

  /** The partition's key for its own use, or null when it has none or it can't be read. A built-in tool's is no connector's. */
  async read(partition: Partition, credentialRef: string): Promise<HeldKey | null> {
    if (BUILT_IN_TOOL_TYPES.has(credentialRef)) return null;
    const name = keyName(partition, credentialRef);
    const [revision, value] = [this.revisions.get(name), this.values.get(name)];
    const credentials = credentialMap(await this.vault.get('connector-key', name));
    return credentials && { credentials, unchanged: () => this.revisions.get(name) === revision, same: () => this.values.get(name) === value };
  }

  /** The partition's own key as it is kept: undefined without one, null when there is one that can't be read, an earlier version's that waits for the partition among them. */
  async text(partition: Partition, credentialRef: string): Promise<string | null | undefined> {
    if (this.own(partition).includes(credentialRef)) return this.vault.get('connector-key', keyName(partition, credentialRef));
    return this.old?.isWaiting(credentialRef, partition) ? null : undefined;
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
      return this.write(partition, credentialRef, JSON.stringify(credentials), origins, 'typed', this.inCloud(partition, credentialRef));
    });
  }

  /** Keeps an earlier version's key as the partition's, unless it was `settled` before its turn came (oldKeys.ts). One in the place of another key here was typed later. */
  adopt(partition: Partition, credentialRef: string, text: string, origins: readonly string[], waiting: () => boolean): Promise<void> {
    return this.inTurn(async () => {
      if (!waiting()) return;
      const has = this.has(partition, credentialRef);
      const same = has && (await this.vault.get('connector-key', keyName(partition, credentialRef))) === text;
      await this.write(partition, credentialRef, text, origins, same ? null : has ? 'typed' : 'old');
    });
  }

  /**
   * Keeps `text` as `to`'s too, with the addresses it goes to, while it is `from`'s key; not in the
   * place of another key than `was` (undefined for none). Whether `to` has it now.
   */
  copy(from: Partition, to: Partition, credentialRef: string, text: string, was: string | null | undefined, how: ChangedHere): Promise<boolean> {
    return this.inTurn(async () => {
      const now = await this.text(to, credentialRef);
      if ((now !== text && now !== was) || (await this.text(from, credentialRef)) !== text) return false;
      const origins = this.addresses.of(from, credentialRef);
      this.old?.settled(to, credentialRef);
      if (now !== text) await this.write(to, credentialRef, text, origins, how);
      else if (this.addresses.put(to, credentialRef, [...this.addresses.of(to, credentialRef), ...origins])) this.tell({ partition: to, credentialRef, what: 'allowed' });
      return true;
    });
  }

  /** Deletes the partition's key; one that isn't `only` stays, where that is given. */
  delete(partition: Partition, credentialRef: string, only?: string): Promise<void> {
    return this.inTurn(async () => {
      if (only !== undefined && (await this.text(partition, credentialRef)) !== only) return undefined;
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

  /** How the partition's key came to be another one than the cloud is known to have, or null where it is that one. */
  changedHere(partition: Partition, credentialRef: string): ChangedHere | null {
    return this.has(partition, credentialRef) ? this.addresses.changed(partition, credentialRef) : null;
  }

  /** The cloud's key the partition's may take the place of: the one it had when this one was typed, or this one itself once the cloud took it. Null where that isn't known. */
  replaces(partition: Partition, credentialRef: string): CloudKey | null {
    return this.has(partition, credentialRef) ? this.addresses.replaces(partition, credentialRef) : null;
  }

  /**
   * The cloud took `held`, `as` its own key: the key is no longer one it doesn't have, unless it changed
   * again meanwhile. Another one typed on the way knew the cloud's key of before (`was`), which `held`
   * replaced, so it may replace `held`.
   */
  uploaded(partition: Partition, credentialRef: string, held: Pick<HeldKey, 'unchanged' | 'same'>, as: CloudKey | null = null, was: CloudKey | null = null): void {
    const { addresses } = this;
    const [changed, replaces] = [addresses.changed(partition, credentialRef), addresses.replaces(partition, credentialRef)];
    if (held.same()) addresses.mark(partition, credentialRef, held.unchanged() ? null : changed, as);
    else if (changed === 'typed' && replaces === was) addresses.mark(partition, credentialRef, changed, as);
  }

  /** The cloud has another key by that name and keeps it: the partition's stays here, and goes up only where the cloud has none. The person is to be told. */
  notTaken(partition: Partition, credentialRef: string): void {
    this.addresses.mark(partition, credentialRef, 'moved', null, true);
  }

  /** The names of the partition's keys the cloud kept another one of that the person wasn't told of yet, also before a restart. */
  untold(partition: Partition): string[] {
    return this.addresses.untold(partition);
  }

  /** The person is to be told of the key by that name, a vendor's by its label, or was. */
  tellOf(partition: Partition, name: string, untold: boolean): void {
    this.addresses.keep(partition, name, { untold: untold || null });
  }

  /** The key as it was sent to the cloud, while no answer to that came: the cloud takes the very same again as no other key, also after a restart. */
  sentAs(partition: Partition, credentialRef: string): Sealed | null {
    return this.addresses.sent(partition, credentialRef);
  }

  /** The key goes to the cloud `as` this; null where that can't be sent again. */
  goesAs(partition: Partition, credentialRef: string, as: Sealed | null): void {
    this.addresses.keep(partition, credentialRef, { sent: as });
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
    bump(this.revisions, partition, credentialRef);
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

  /** The names of the partition's own keys: what removePartition deletes. */
  own(partition: Partition): string[] {
    const prefix = keyName(partition, '');
    return this.vault.names('connector-key').filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length));
  }

  /** The addresses go before the key changes and come back after it, so a key is never kept beside another one's; that it `changed` is kept before it does. */
  private async write(partition: Partition, credentialRef: string, text: string, origins: readonly string[], changed: ChangedHere | null, replaces: CloudKey | null = null): Promise<void> {
    this.changing(partition, credentialRef);
    this.addresses.put(partition, credentialRef, []);
    if (changed) this.addresses.mark(partition, credentialRef, changed, replaces);
    try {
      await this.vault.set('connector-key', keyName(partition, credentialRef), text);
      this.addresses.put(partition, credentialRef, origins);
    } finally {
      this.changing(partition, credentialRef);
      this.changed(partition, credentialRef);
    }
  }

  private async remove(partition: Partition, credentialRef: string): Promise<void> {
    this.changing(partition, credentialRef);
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

  /** The key itself becomes another one, or none. */
  private changing(partition: Partition, credentialRef: string): void {
    bump(this.revisions, partition, credentialRef);
    bump(this.values, partition, credentialRef);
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

const bump = (counts: Map<string, number>, partition: Partition, credentialRef: string) => void counts.set(keyName(partition, credentialRef), (counts.get(keyName(partition, credentialRef)) ?? 0) + 1);
