import { BUILT_IN_TOOL_TYPES } from '../connectors/held';
import type { EngineItems } from '../engine/items';
import type { SyncKeysPosted } from '../engine/sync';
import type { ConnectorAddressGate } from '../runner/mcp-bridge/addressApproval';
import type { LocalServerGate } from '../runner/mcp-bridge/localApproval';
import type { ConnectorKeys, SecretStore } from '../runner/secrets';
import type { BuildStore } from '../store/buildStore';
import type { ThisMac } from '../sync/syncEngine';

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
  posted: SyncKeysPosted, kept: KeptHere, items: Pick<EngineItems, 'load' | 'loaded' | 'connector'>, upload: (account: string) => Promise<unknown>,
): Promise<void> {
  const { account, removedKeys, removedServers } = posted;
  for (const server of removedServers) await forgetServer(kept, server.id, server.secretNames);
  await items.load(account);
  // Before the first load every connector looks gone.
  if (items.loaded(account)) kept.addresses.prune(account, (id) => items.connector(account, id));
  for (const ref of removedKeys) if (!BUILT_IN_TOOL_TYPES.has(ref) && kept.keys.has(ref)) await kept.keys.delete(ref);
  await upload(account);
}
