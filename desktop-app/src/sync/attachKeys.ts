import { BUILT_IN_TOOL_TYPES, type ConnectorKeys } from '../connectors/keys';
import type { ListedConnector } from '../engine/items';
import { type Secrets, STAGED_KEY_SUFFIX, vendorKeyLabel, type VendorKeyName, type VendorKeyNamespace, vendorKeysOf } from '../runner/secrets';
import type { Partition } from '../store/buildStore';
import { SyncError } from './syncError';

/** A key "Sync this Mac" takes along, as its dialog names it: the connector or vendor it is for, and whether it replaces one the account holds. */
export interface AttachKey {
  name: string;
  /** True when the account already holds a key of that name: Sync replaces it with this Mac's. */
  replaces: boolean;
  /** A vendor key's place in the vault (UA-666). */
  vendorKey?: VendorKeyName;
  /** A connector key's name (its credentialRef). */
  connectorKey?: string;
}

/** One kind of key as "Sync this Mac" handles it: the connectors' (UA-663) or the vendors' (UA-666). A key's id is the same under every partition. */
export interface AttachableKeys {
  /** `from`'s keys as the dialog names them, each flagged where `to` has one of that name here, or the cloud has. @throws ENGINE_STARTING when that can't be told. */
  offer(from: Partition, to: Partition): Promise<AttachKey[]>;
  /** The ids of what the dialog named; none for a key of the other kind. */
  named(key: Pick<AttachKey, 'connectorKey' | 'vendorKey'>): string[];
  /** The ids of the keys the partition's connectors use now; null when that can't be told. */
  inUse(partition: Partition): Promise<ReadonlySet<string> | null>;
  /** The partition's key as it is kept: undefined without one, null when it can't be read. */
  text(partition: Partition, id: string): Promise<string | null | undefined>;
  /** Keeps `text`, `from`'s key, as `to`'s too; not in the place of another one than `was`. `confirmed`: the person said that it replaces the account's. Whether `to` has it now; never a connector's that `from` has another one of by then. */
  copy(from: Partition, to: Partition, id: string, text: string, was: string | null | undefined, confirmed: boolean): Promise<boolean>;
  /** Deletes the partition's key while it is `only`. */
  delete(partition: Partition, id: string, only: string): Promise<void>;
  /** Of `from`'s vendor keys those whose rows don't go along with the rest: all but `going`. */
  staying(from: Partition, going: ReadonlySet<string>): VendorKeyName[];
  /** After a Sync without an answer: whether the rows of This Mac's that use the key are seen to have moved. */
  moved(from: Partition, id: string): Promise<boolean>;
}

/** The partition's connectors as they are now, never as they were read before; null when that can't be told. */
export type ConnectorsNow = (partition: Partition) => Promise<readonly ListedConnector[] | null>;

/** `inCloud`: whether the cloud has a key by that name for the account. */
export function attachableConnectorKeys(keys: Pick<ConnectorKeys, 'text' | 'copy' | 'delete'>, connectors: ConnectorsNow, inCloud: (account: Partition, credentialRef: string) => boolean): AttachableKeys {
  const keyed = (its: readonly ListedConnector[]) => its.filter(({ credentialRef }) => credentialRef && !BUILT_IN_TOOL_TYPES.has(credentialRef));
  const inUse = async (partition: Partition) => {
    const its = await connectors(partition);
    return its && new Set(keyed(its).map(({ credentialRef }) => credentialRef));
  };
  return {
    async offer(from, to) {
      const [its, theirs] = await Promise.all([connectors(from), connectors(to)]);
      if (!its || !theirs) throw new SyncError('ENGINE_STARTING');
      const offered = new Map<string, AttachKey>();
      for (const { label, credentialRef: ref } of keyed(its)) {
        if (offered.has(ref) || (await keys.text(from, ref)) === undefined) continue;
        offered.set(ref, { name: label || ref, replaces: (await keys.text(to, ref)) !== undefined || inCloud(to, ref), connectorKey: ref });
      }
      return [...offered.values()];
    },
    named: ({ connectorKey }) => (connectorKey === undefined ? [] : [connectorKey]),
    inUse,
    text: (partition, ref) => keys.text(partition, ref),
    copy: (from, to, ref, text, was, confirmed) => keys.copy(from, to, ref, text, was, confirmed ? 'typed' : 'moved'),
    delete: (partition, ref, only) => keys.delete(partition, ref, only),
    staying: () => [],
    moved: async (from, ref) => (await inUse(from))?.has(ref) === false,
  };
}

/** The sidecar's rows of the vendor keys: when each was set, on which Mac, and what the cloud has. */
export interface VendorKeyRows {
  /** The partition's keys the cloud has as they are here, one a sign-out deleted here too; null when that can't be told, as before the cloud was first asked. */
  inCloud(partition: Partition): Promise<readonly VendorKeyName[] | null>;
  /** The keys the partition has a row of; null when that can't be told. */
  named(partition: Partition): Promise<readonly VendorKeyName[] | null>;
  /** This Mac's key becomes the partition's: its row takes over what This Mac's says of the key, and is set on this Mac now, so it goes up and the cloud's older one doesn't come down over it. */
  setHere(partition: Partition, key: VendorKeyName): Promise<void>;
}

/** A vendor key and its staged twin go together. No connector uses one: the dialog names all there are, and no other goes. */
export function attachableVendorKeys(vault: Secrets, rows: VendorKeyRows): AttachableKeys {
  const idOf = ({ namespace, vendor }: VendorKeyName) => `${namespace}/${vendor}`;
  const place = (partition: Partition, id: string): [VendorKeyNamespace, string] => {
    const slash = id.indexOf('/');
    return [id.slice(0, slash) as VendorKeyNamespace, `${partition}${id.slice(slash)}`];
  };
  const rowOf = (id: string) => (id.endsWith(STAGED_KEY_SUFFIX) ? id.slice(0, -STAGED_KEY_SUFFIX.length) : id);
  const text = async (partition: Partition, id: string) => {
    const [namespace, name] = place(partition, id);
    return vault.names(namespace).includes(name) ? vault.get(namespace, name) : undefined;
  };
  return {
    async offer(from, to) {
      const its = vendorKeysOf(vault, from);
      if (!its.length) return [];
      const inCloud = await rows.inCloud(to);
      if (!inCloud) throw new SyncError('ENGINE_STARTING');
      const held = new Set([...vendorKeysOf(vault, to), ...inCloud].map(idOf));
      return its.map((key) => ({ name: vendorKeyLabel(key.namespace, key.vendor), replaces: held.has(idOf(key)), vendorKey: key }));
    },
    named: ({ vendorKey }) => (vendorKey ? [idOf(vendorKey), `${idOf(vendorKey)}${STAGED_KEY_SUFFIX}`] : []),
    inUse: async () => new Set(),
    text,
    async copy(_from, to, id, value, was, confirmed) {
      const now = await text(to, id);
      if (now !== value) {
        if (now !== was) return false;
        await vault.set(...place(to, id), value);
      }
      if (!confirmed || id.endsWith(STAGED_KEY_SUFFIX)) return true;
      // Only then: a row set now sends what the vault has to the account's other devices, which must never be the key before it with this one's address.
      const [namespace, name] = place(to, id);
      await rows.setHere(to, { namespace, vendor: name.slice(to.length + 1) });
      return (await text(to, id)) === value;
    },
    async delete(partition, id, only) {
      if ((await text(partition, id)) === only) await vault.delete(...place(partition, id));
    },
    staying: (from, going) => vendorKeysOf(vault, from).filter((key) => !going.has(idOf(key))),
    moved: async (from, id) => (await rows.named(from))?.every((key) => idOf(key) !== rowOf(id)) ?? false,
  };
}
