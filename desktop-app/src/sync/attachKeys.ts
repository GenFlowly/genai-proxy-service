import { BUILT_IN_TOOL_TYPES, type ConnectorKeys } from '../connectors/keys';
import type { ListedConnector } from '../engine/items';
import type { VendorKeysInCloud } from '../engine/partitions';
import { type Secrets, STAGED_KEY_SUFFIX, vendorKeyLabel, type VendorKeyName, type VendorKeyNamespace, vendorKeysOf } from '../runner/secrets';
import type { Partition } from '../store/buildStore';
import { ATTACH_CODES, SyncError } from './syncError';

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
  /** Whether rows use the keys: the account then has a new one before they are its, and gets none that no row of it uses. */
  readonly ofRows: boolean;
  /** The ids of the keys the partition's connectors use now; null when that can't be told. */
  inUse(partition: Partition): Promise<ReadonlySet<string> | null>;
  /** The partition's key as it is kept: undefined without one, null when it can't be read. */
  text(partition: Partition, id: string): Promise<string | null | undefined>;
  /** Keeps `text`, `from`'s key, as `to`'s too, with what it is for; not in the place of another one than `was`. `confirmed`: the person said that it replaces the account's. Whether `to` has it now; never a connector's that `from` has another one of by then. */
  copy(from: Partition, to: Partition, id: string, text: string, was: string | null | undefined, confirmed: boolean): Promise<boolean>;
  /** Deletes the partition's key while it is `only`. */
  delete(partition: Partition, id: string, only: string): Promise<void>;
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
    ofRows: true,
    inUse,
    text: (partition, ref) => keys.text(partition, ref),
    copy: (from, to, ref, text, was, confirmed) => keys.copy(from, to, ref, text, was, confirmed ? 'typed' : 'moved'),
    delete: (partition, ref, only) => keys.delete(partition, ref, only),
  };
}

/** The sidecar's rows of the vendor keys: when each was set, on which Mac, and what the cloud has. */
export interface VendorKeyRows {
  /** The partition's keys the cloud has as they are here, one a sign-out deleted here too; null while the sidecar can't be asked. The cloud is asked once more for it: a key set on the website a moment ago is one Sync replaces. */
  inCloud(partition: Partition): Promise<VendorKeysInCloud | null>;
  /** Waits until none of the partition's keys is on its way up or down. */
  quiet(partition: Partition): Promise<void>;
  /** This Mac's key becomes the partition's: its row takes over what This Mac's says of the key, and is set on this Mac now, so it goes up and the cloud's older one doesn't come down over it. This Mac's row stays. */
  setHere(partition: Partition, key: VendorKeyName): Promise<void>;
}

/** A vendor key and its staged twin go together, each with its row and only once the rest has moved. No connector uses one: the dialog names all there are, and no other goes. */
export function attachableVendorKeys(vault: Secrets, rows: VendorKeyRows): AttachableKeys {
  const idOf = ({ namespace, vendor }: VendorKeyName) => `${namespace}/${vendor}`;
  const place = (partition: Partition, id: string): [VendorKeyNamespace, string] => {
    const slash = id.indexOf('/');
    return [id.slice(0, slash) as VendorKeyNamespace, `${partition}${id.slice(slash)}`];
  };
  const text = async (partition: Partition, id: string) => {
    const [namespace, name] = place(partition, id);
    return vault.names(namespace).includes(name) ? vault.get(namespace, name) : undefined;
  };
  return {
    async offer(from, to) {
      const its = vendorKeysOf(vault, from);
      if (!its.length) return [];
      const cloud = await rows.inCloud(to);
      if (!cloud) throw new SyncError('ENGINE_STARTING');
      if (cloud.answered === null) throw new SyncError(ATTACH_CODES.ATTACH_KEYS_UNCHECKED);
      const held = new Set([...vendorKeysOf(vault, to), ...cloud.keys].map(idOf));
      // Where the cloud didn't say, each may be in the place of one the account has.
      return its.map((key) => ({ name: vendorKeyLabel(key.namespace, key.vendor), replaces: !cloud.answered || held.has(idOf(key)), vendorKey: key }));
    },
    named: ({ vendorKey }) => (vendorKey ? [idOf(vendorKey), `${idOf(vendorKey)}${STAGED_KEY_SUFFIX}`] : []),
    ofRows: false,
    inUse: async () => new Set(),
    text,
    async copy(_from, to, id, value, was) {
      const staged = id.endsWith(STAGED_KEY_SUFFIX);
      // Before the account's key is deleted, so that one held up for too long costs the account nothing.
      if (!staged) await rows.quiet(to);
      const now = await text(to, id);
      if (now !== value && now !== was) return false;
      if (!staged) {
        // The account has no key while its row changes: wherever this stops, none is left, or goes up, with the address of another.
        if (now !== value && now !== undefined) await vault.delete(...place(to, id));
        const [namespace, name] = place(to, id);
        await rows.setHere(to, { namespace, vendor: name.slice(to.length + 1) });
      }
      await vault.set(...place(to, id), value);
      return true;
    },
    async delete(partition, id, only) {
      if ((await text(partition, id)) === only) await vault.delete(...place(partition, id));
    },
  };
}
