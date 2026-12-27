import type { PrivateServer } from '../../connectors/mcpRemote';
import type { Partition, StoredConnector } from '../../store/buildStore';
import { JsonFile } from '../jsonFile';
import type { LogFields } from '../log';
import { askPerson, LOCAL_SERVER_ASK_MS, LocalServerAnswer } from './localApproval';

/**
 * An MCP connector's address can come from the account, so one on a private network (the person's
 * home or office, or a VPN) is reached only after they allowed it on this Mac (UA-801). What they
 * always allow is the record below, kept in the app's profile only and never synced: the connector,
 * its exact origin and the name of the key that is sent there.
 */

/** The file the person's approvals are kept in, in the app's profile. */
export const CONNECTOR_ADDRESS_APPROVALS_FILE = 'connector-address-approvals.json';

/** What an approval covers besides the connector: scheme, host and port, and the name of its key ('' for none). */
export interface ApprovedAddress {
  origin: string;
  credentialRef: string;
}

interface AddressEntry extends ApprovedAddress {
  approvedAt: string;
}

interface ApprovalsFile {
  version: 1;
  /** By partition, then connector id: an id is unique in its partition only. */
  partitions: Record<Partition, Record<string, AddressEntry>>;
}

/** An address allowed always on this Mac, as Settings lists it. */
export interface ListedAddress {
  connectorId: string;
  address: string;
  approvedAt: string;
}

/** The origin and key of a connector as it is now; null when its address isn't one. */
export function addressOf(connector: Pick<StoredConnector, 'ref' | 'credentialRef'>): ApprovedAddress | null {
  try {
    return { origin: new URL(connector.ref).origin, credentialRef: connector.credentialRef };
  } catch {
    return null;
  }
}

const same = (a: ApprovedAddress, b: ApprovedAddress) => a.origin === b.origin && a.credentialRef === b.credentialRef;
const isEntry = (value: unknown): value is AddressEntry => {
  const entry = value as Partial<AddressEntry> | null;
  return !!entry && typeof entry === 'object' && typeof entry.origin === 'string' && typeof entry.credentialRef === 'string' && typeof entry.approvedAt === 'string';
};

/** The private addresses the person chose to always allow on this Mac, by partition and connector. */
export class ConnectorAddressApprovals {
  private readonly file: JsonFile<ApprovalsFile>;

  constructor(filePath: string, private readonly now: () => Date = () => new Date()) {
    this.file = new JsonFile<ApprovalsFile>(filePath, () => ({ version: 1, partitions: {} }));
  }

  private read(): Map<Partition, Map<string, AddressEntry>> {
    const value = this.file.read() as Partial<ApprovalsFile> | null;
    const partitions = value && typeof value === 'object' && value.version === 1 && value.partitions && typeof value.partitions === 'object' ? value.partitions : {};
    return new Map(Object.entries(partitions).filter(([, held]) => !!held && typeof held === 'object')
      .map(([partition, held]) => [partition, new Map(Object.entries(held).filter((e): e is [string, AddressEntry] => isEntry(e[1])))]));
  }

  private write(partitions: Map<Partition, Map<string, AddressEntry>>): void {
    this.file.write({ version: 1, partitions: Object.fromEntries([...partitions].filter(([, held]) => held.size).map(([partition, held]) => [partition, Object.fromEntries(held)])) });
  }

  /** Whether this address of the connector is the one allowed here, one allowed before it changed, or one never allowed. */
  state(partition: Partition, connectorId: string, address: ApprovedAddress): 'approved' | 'changed' | 'new' {
    const entry = this.read().get(partition)?.get(connectorId);
    if (!entry) return 'new';
    return same(entry, address) ? 'approved' : 'changed';
  }

  approve(partition: Partition, connectorId: string, address: ApprovedAddress): void {
    const partitions = this.read();
    const held = partitions.get(partition) ?? new Map<string, AddressEntry>();
    held.set(connectorId, { origin: address.origin, credentialRef: address.credentialRef, approvedAt: this.now().toISOString() });
    this.write(partitions.set(partition, held));
  }

  forget(partition: Partition, connectorId: string): boolean {
    const partitions = this.read();
    if (!partitions.get(partition)?.delete(connectorId)) return false;
    this.write(partitions);
    return true;
  }

  forgetPartition(partition: Partition): void {
    const partitions = this.read();
    if (partitions.delete(partition)) this.write(partitions);
  }

  /** Forgets what was allowed for a connector that is gone or whose address or key changed: one that comes back is asked about again. */
  prune(partition: Partition, connector: (id: string) => Pick<StoredConnector, 'ref' | 'credentialRef'> | null): string[] {
    const partitions = this.read();
    const held = partitions.get(partition);
    const gone = [...(held ?? [])].filter(([id, entry]) => {
      const now = connector(id);
      const address = now && addressOf(now);
      return !address || !same(address, entry);
    }).map(([id]) => id);
    if (!gone.length) return [];
    for (const id of gone) held!.delete(id);
    this.write(partitions);
    return gone;
  }

  list(partition: Partition): ListedAddress[] {
    return [...(this.read().get(partition) ?? [])].map(([connectorId, entry]) => ({ connectorId, address: entry.origin, approvedAt: entry.approvedAt }));
  }
}

/** Who wants to reach it: a coding run's MCP host, an agent the engine runs, or the person adding it in Settings. */
export type AddressPurpose = 'run' | 'agent' | 'connect';

/** The connector and the server on a private network it leads to. */
export interface AddressAsked extends PrivateServer {
  partition: Partition;
  /** Null while it is being added: it has no id yet. */
  connectorId: string | null;
  name: string;
  credentialRef: string;
}

/** What the dialog shows: the exact address, where it leads, and whether a key is sent there. */
export interface AddressApprovalRequest {
  name: string;
  origin: string;
  addresses: string[];
  credentialRef: string;
  /** The address or the key allowed before has changed since. */
  changed: boolean;
  purpose: AddressPurpose;
}

export interface AddressGateOptions {
  approvals: ConnectorAddressApprovals;
  ask(request: AddressApprovalRequest, signal: AbortSignal): Promise<LocalServerAnswer | null>;
  log(event: string, fields?: LogFields): void;
  askMs?: number;
  /** Whether someone is at this Mac to answer; when nobody is, an address not allowed always is refused at once. */
  attended?: () => boolean;
}

/**
 * Decides whether a connector may reach a server on a private network, the way LocalServerGate
 * decides whether a local server may start. It is asked only where the connector is used or added
 * on this Mac (checkServer's `permit`), never by sync. Allow once holds for the run or the discovery
 * that asked; for an agent the engine runs, until the app quits.
 */
export class ConnectorAddressGate {
  private readonly pending = new Map<string, Promise<boolean>>();
  private readonly forSession = new Set<string>();

  constructor(private readonly options: AddressGateOptions) {}

  async allow(asked: AddressAsked, purpose: AddressPurpose, signal?: AbortSignal): Promise<boolean> {
    const { approvals, log } = this.options;
    const { partition, connectorId } = asked;
    const address: ApprovedAddress = { origin: asked.origin, credentialRef: asked.credentialRef };
    const fields = { connector: connectorId ?? '', purpose };
    const state = connectorId === null ? 'new' : approvals.state(partition, connectorId, address);
    if (state === 'approved') return true;
    // An address that changed is no longer allowed, whatever the answer now.
    if (state === 'changed') approvals.forget(partition, connectorId!);
    const key = sessionKey(purpose, partition, connectorId, address);
    if (this.forSession.has(key)) return true;
    if (signal?.aborted) return false;
    if (this.options.attended && !this.options.attended()) {
      log('connector address refused', { ...fields, answer: 'nobody here' });
      return false;
    }
    const open = this.pending.get(key);
    if (open) return open;
    const request: AddressApprovalRequest = { name: asked.name, ...address, addresses: [...asked.addresses], changed: state === 'changed', purpose };
    const asking = askPerson((ended) => this.options.ask(request, ended), this.options.askMs ?? LOCAL_SERVER_ASK_MS, signal)
      .then((answer) => {
        if (answer !== 'always' && answer !== 'once') {
          log('connector address refused', { ...fields, answer: answer ?? 'none' });
          return false;
        }
        if (answer === 'always' && connectorId !== null) approvals.approve(partition, connectorId, address);
        // Always, for one being added, waits for the id it gets (connected).
        else if (purpose === 'agent' || answer === 'always') this.forSession.add(key);
        log('connector address allowed', { ...fields, always: answer === 'always' });
        return true;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, asking);
    return asking;
  }

  /** The person added a connector here: what they always allowed while adding it is now this connector's. */
  connected(partition: Partition, connector: Pick<StoredConnector, 'id' | 'ref' | 'credentialRef'>): void {
    const address = addressOf(connector);
    if (address && this.forSession.delete(sessionKey('connect', partition, null, address))) this.options.approvals.approve(partition, connector.id, address);
  }

  forget(partition: Partition, connectorId: string): void {
    this.options.approvals.forget(partition, connectorId);
  }
}

const sessionKey = (purpose: AddressPurpose, partition: Partition, connectorId: string | null, address: ApprovedAddress) =>
  JSON.stringify([purpose, partition, connectorId, address.origin, address.credentialRef]);
