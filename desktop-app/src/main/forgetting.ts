import { BUILT_IN_TOOL_TYPES, type ConnectorKeys } from '../connectors/keys';
import type { OldConnectorKeys } from '../connectors/oldKeys';
import type { AfterLoad, EngineItems } from '../engine/items';
import type { SyncKeysPosted } from '../engine/sync';
import type { ConnectorAddressGate } from '../runner/mcp-bridge/addressApproval';
import type { LocalServerGate } from '../runner/mcp-bridge/localApproval';
import type { SecretStore } from '../runner/secrets';
import type { BuildStore, Partition } from '../store/buildStore';
import type { AttachableConnectors, AttachNotes, LocalAttach } from '../sync/attach';
import type { ThisMac } from '../sync/syncEngine';
import { type AccountKeys, removeAccountKeys } from './devices';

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

/** Sync this Mac (UA-663): the connector keys, the addresses each may go to, and the private addresses allowed for the connectors themselves move together. */
export function attachConnectors(keys: Pick<ConnectorKeys, 'present' | 'move'>, addresses: Pick<ConnectorAddressGate, 'allowedAt' | 'move'>): AttachableConnectors {
  return {
    present: (from, to) => ({ keys: keys.present(from, to), addresses: addresses.allowedAt(from) }),
    async move(from, to, noted) {
      const moved = await keys.move(from, to, noted.keys);
      addresses.move(from, to, noted.addresses);
      return moved;
    },
  };
}

/** An earlier version's keys are handed out by the connectors read of a partition; not by those of one whose connectors are on their way to an account. */
export function handOut(oldKeys: Pick<OldConnectorKeys, 'take'>, attach: Pick<AttachNotes, 'read'>): AfterLoad {
  return async (partition, connectors) => {
    if (attach.read()?.from !== partition) await oldKeys.take(partition, connectors);
  };
}

/** The account was signed out: its keys leave this Mac, once none that "Sync this Mac" had begun to move is still on its way to it. How many went. */
export async function accountSignedOut(partition: Partition, keys: AccountKeys, attach: Pick<LocalAttach, 'keysAtRest'> | null): Promise<{ keysRemoved: number }> {
  await attach?.keysAtRest();
  return { keysRemoved: await removeAccountKeys(keys, partition) };
}

/** The account is gone from the server: nothing is attached to it any more, and its keys leave this Mac (`deleted`). */
export async function accountGone<T>(partition: Partition, attach: Pick<LocalAttach, 'forget' | 'keysAtRest'> | null, deleted: () => Promise<T>): Promise<T> {
  attach?.forget(partition);
  await attach?.keysAtRest();
  return deleted();
}

/** The account's data left this Mac: its keys and everything allowed for them go too, also those of an account that isn't signed in. */
export async function forgetPartition(partition: Partition, keys: AccountKeys, addresses: Pick<ConnectorAddressGate, 'forgetPartition'>): Promise<void> {
  addresses.forgetPartition(partition);
  await removeAccountKeys(keys, partition);
}
