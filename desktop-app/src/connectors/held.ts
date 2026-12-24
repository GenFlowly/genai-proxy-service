import type { Partition, StoredConnector } from '../store/buildStore';
import type { ConnectorKeys, CredentialMap } from '../runner/secrets';

/** The keys the platform's own tools keep under their toolType (DynamoDBConstants.BUILT_IN_TOOL_TYPES): removing a connector never removes one. */
export const BUILT_IN_TOOL_TYPES: ReadonlySet<string> = new Set(['WEB_SEARCH']);

/**
 * The remote connectors this Mac can call itself (P-UA-41): the Build store has the connector, and the
 * vault has its key or it needs none. A run calls such a connector from the app, never through our
 * server and never through a CLI's config; the key stays in the app's process.
 */
export class HeldConnectors {
  /** `store` is where the connectors are: the Build store, or the engine's item layer while it runs (engine/items.ts). */
  constructor(private readonly store: { connector(partition: Partition, id: string): StoredConnector | null }, private readonly keys: ConnectorKeys) {}

  /** Whether this Mac has the connector's key, or it needs none. */
  holdsKey(connector: Pick<StoredConnector, 'credentialRef'>): boolean {
    return !connector.credentialRef || this.keys.has(connector.credentialRef);
  }

  /** The partition's connector, when this Mac can call it; else null. */
  held(partition: Partition, id: string): StoredConnector | null {
    const connector = this.store.connector(partition, id);
    return connector && this.holdsKey(connector) ? connector : null;
  }

  /** The key, read as the call is made: empty when the connector needs none, null when it's gone. */
  async credentials(connector: Pick<StoredConnector, 'credentialRef'>): Promise<CredentialMap | null> {
    if (!connector.credentialRef) return {};
    return this.keys.get(connector.credentialRef);
  }
}
