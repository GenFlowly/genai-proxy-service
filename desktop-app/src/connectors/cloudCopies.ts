import type { Partition, StoredConnector } from '../store/buildStore';
import { BUILT_IN_TOOL_TYPES, type ConnectorKeys, keyUser, mayLeave } from './keys';

export interface CloudCopiesDeps {
  keys: Pick<ConnectorKeys, 'goesTo'>;
  /** The account whose keys go up, signed in or away for now; null with none. */
  account(): Partition | null;
  /** The partition's connectors as they were last read, each with what the cloud last said of its key (`inCloud`). */
  connectors(partition: Partition): readonly StoredConnector[];
  /** Whether the cloud took the key since it last said so. */
  sent?(partition: Partition, credentialRef: string): boolean;
}

/** What this Mac knows of the cloud's copies of its connector keys. One goes up sealed and never comes back down. */
export class CloudCopies {
  constructor(private readonly deps: CloudCopiesDeps) {}

  has(partition: Partition, credentialRef: string): boolean {
    return this.deps.connectors(partition).some((c) => c.credentialRef === credentialRef && c.inCloud) || (this.deps.sent?.(partition, credentialRef) ?? false);
  }

  /** Whether the account's key goes up once it is allowed to go to `origin` too: the cloud has none, and no connector that uses it is at an address it isn't allowed to go to. */
  followsLeave(partition: Partition, credentialRef: string, origin: string): boolean {
    if (this.deps.account() !== partition || !credentialRef || BUILT_IN_TOOL_TYPES.has(credentialRef) || this.has(partition, credentialRef)) return false;
    const { keys, connectors } = this.deps;
    const allowed = { goesTo: (p: Partition, ref: string, to: string) => (p === partition && ref === credentialRef && to === origin) || keys.goesTo(p, ref, to) };
    return mayLeave(allowed, partition, credentialRef, connectors(partition).map(keyUser));
  }
}
