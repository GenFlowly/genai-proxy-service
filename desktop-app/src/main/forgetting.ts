import { BUILT_IN_TOOL_TYPES, type ConnectorKeys } from '../connectors/keys';
import type { EngineItems, ItemSource } from '../engine/items';
import type { SyncKeysPosted } from '../engine/sync';
import type { ConnectorAddressApprovals, ConnectorAddressGate } from '../runner/mcp-bridge/addressApproval';
import type { LocalServerGate } from '../runner/mcp-bridge/localApproval';
import type { SecretStore } from '../runner/secrets';
import type { BuildStore, Partition } from '../store/buildStore';
import type { AttachableAddresses, LocalAttach } from '../sync/attach';
import type { ConnectorsNow } from '../sync/attachKeys';
import { SyncError } from '../sync/syncError';
import type { ThisMac } from '../sync/syncEngine';
import { type AccountKeys, removeAccountKeys } from './devices';
import type { NetCache } from './netCache';

/** What this Mac keeps beside the account's connectors and local servers: nothing of it outlives them. */
export interface KeptHere {
  keys: Pick<ConnectorKeys, 'has' | 'delete'>;
  secrets: Pick<SecretStore, 'delete'>;
  servers: Pick<LocalServerGate, 'forget'>;
  addresses: Pick<ConnectorAddressGate, 'prune'>;
}

async function forgetServer(kept: KeptHere, serverId: string, secretNames: string[]): Promise<void> {
  // Before anything that can fail: a removed server is no longer allowed here (UA-681).
  kept.servers.forget(serverId);
  for (const name of secretNames) await kept.secrets.delete(serverId, name);
}

/** The app's own sync: what it does after it applied a pull (syncEngine.ts ThisMac). */
export function afterPull(kept: KeptHere, store: Pick<BuildStore, 'connector'>): Pick<ThisMac, 'forgetSecrets' | 'connectorsPulled'> {
  return {
    forgetSecrets: (serverId, names) => forgetServer(kept, serverId, names),
    connectorsPulled: (partition) => kept.addresses.prune(partition, (id) => store.connector(partition, id)),
  };
}

/** The sidecar's sync: what it left to do here after a run that moved the settings (`POST /host/sync-keys`), then the keys' `upload`. */
export async function afterSidecarSync(
  posted: SyncKeysPosted, kept: KeptHere, items: Pick<EngineItems, 'load' | 'loaded' | 'connector' | 'connectors'>, upload: (account: string) => Promise<unknown>,
): Promise<void> {
  const { account, removedKeys, removedServers } = posted;
  for (const server of removedServers) await forgetServer(kept, server.id, server.secretNames);
  await items.load(account);
  // Before the first load every connector looks gone.
  if (items.loaded(account)) {
    kept.addresses.prune(account, (id) => items.connector(account, id));
    const used = new Set(items.connectors(account).map((connector) => connector.credentialRef));
    for (const ref of removedKeys) if (!BUILT_IN_TOOL_TYPES.has(ref) && !used.has(ref) && kept.keys.has(account, ref)) await kept.keys.delete(account, ref);
  }
  await upload(account);
}

/** The private addresses allowed for the connectors, as "Sync this Mac" takes them along (UA-801). */
export function attachableAddresses(approvals: Pick<ConnectorAddressApprovals, 'copy' | 'forget'>, gate: Pick<ConnectorAddressGate, 'prune'>, connectors: ConnectorsNow, items: Pick<ItemSource, 'connector'>): AttachableAddresses {
  return {
    prune: async (partition) => {
      if (!(await connectors(partition))) throw new SyncError('ENGINE_STARTING');
      gate.prune(partition, (id) => items.connector(partition, id));
    },
    copy: (from, to) => approvals.copy(from, to),
    forget: (partition, connectorIds) => {
      for (const id of connectorIds) approvals.forget(partition, id);
    },
  };
}

/** The account was signed out: its keys leave this Mac, once no "Sync this Mac" is on its way to it any more. How many went. */
export async function accountSignedOut(partition: Partition, keys: AccountKeys, attach: Pick<LocalAttach, 'idle'> | null): Promise<{ keysRemoved: number }> {
  await attach?.idle();
  return { keysRemoved: await removeAccountKeys(keys, partition) };
}

/** The account is gone from the server: its keys leave this Mac (`deleted`), once no "Sync this Mac" is on its way to it any more. */
export async function accountGone<T>(attach: Pick<LocalAttach, 'idle'> | null, deleted: () => Promise<T>): Promise<T> {
  await attach?.idle();
  return deleted();
}

/** The account's data left this Mac: its keys, everything allowed for them and what was answered for it go too, also those of an account that isn't signed in. */
export async function forgetPartition(partition: Partition, keys: AccountKeys, addresses: Pick<ConnectorAddressGate, 'forgetPartition'>, cache: Pick<NetCache, 'clear'>): Promise<void> {
  addresses.forgetPartition(partition);
  try {
    await removeAccountKeys(keys, partition);
  } finally {
    await cache.clear();
  }
}
