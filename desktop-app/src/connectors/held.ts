import type { Partition, StoredConnector } from '../store/buildStore';
import { BUILT_IN_TOOL_TYPES, type ConnectorKeys, type HeldKey } from './keys';

type Keyed = Pick<StoredConnector, 'accountId' | 'credentialRef'>;

/**
 * The remote connectors this Mac can call itself (P-UA-41): the Build store has the connector, and the
 * vault has its key or it needs none. A run calls such a connector from the app, never through our
 * server and never through a CLI's config; the key stays in the app's process. A connector only ever
 * gets a key of its own partition (UA-663); where that key may go is the gate's question
 * (runner/mcp-bridge/addressApproval.ts), asked before each connection.
 */
export class HeldConnectors {
  /** `store` is where the connectors are: the Build store, or the engine's item layer while it runs (engine/items.ts). */
  constructor(private readonly store: { connector(partition: Partition, id: string): StoredConnector | null }, private readonly keys: Pick<ConnectorKeys, 'has' | 'read' | 'revision'>) {}

  /** Whether this Mac has the connector's key, or it needs none. A built-in tool's key is no connector's. */
  holdsKey(connector: Keyed): boolean {
    const { accountId, credentialRef } = connector;
    return !credentialRef || (!BUILT_IN_TOOL_TYPES.has(credentialRef) && this.keys.has(accountId, credentialRef));
  }

  /** The partition's connector, when this Mac can call it; else null. */
  held(partition: Partition, id: string): StoredConnector | null {
    const connector = this.store.connector(partition, id);
    return connector && this.holdsKey(connector) ? connector : null;
  }

  /** The key, read as the call is made: empty when the connector needs none, null when it's gone. */
  async key(connector: Keyed): Promise<HeldKey | null> {
    if (!connector.credentialRef) return { credentials: {}, unchanged: () => true, same: () => true };
    return this.keys.read(connector.accountId, connector.credentialRef);
  }

  /** Another number once the key is another one: an answer about where it may go was for the key as it was. */
  keyRevision(connector: Keyed): number {
    return this.keys.revision(connector.accountId, connector.credentialRef);
  }
}
