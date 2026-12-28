import type { PrivateServer } from '../../connectors/mcpRemote';
import type { Partition, StoredConnector } from '../../store/buildStore';
import { JsonFile } from '../jsonFile';
import type { LogFields } from '../log';
import { type Ask, type AskedBy, type AskOptions, Questions, type QuestionsOptions, refusal } from './questions';

/**
 * An MCP connector's address can come from the account, so one that leads to a private address (the
 * person's home or office, a VPN, or a proxy app of theirs) is reached only after they allowed it on
 * this Mac (UA-801). What they always allow is the record below, kept in the app's profile only and
 * never synced: the connector, its exact origin and the name of the key that is sent there. The
 * origin is what is allowed, not the IP addresses its name has: those change with every lease, and
 * with every answer of a proxy app, and are checked again at each connection.
 */

/** The file the person's approvals are kept in, in the app's profile. */
export const CONNECTOR_ADDRESS_APPROVALS_FILE = 'connector-address-approvals.json';

/** What an approval covers besides the connector: scheme, host and port, and the name of its key ('' for none). */
export interface ApprovedAddress {
  origin: string;
  credentialRef: string;
}

interface AddressEntry extends ApprovedAddress {
  /** Allowed while a proxy app answered for the name, which said nothing of a private network. */
  viaProxy: boolean;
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
/** Whether what was allowed for the origin holds now: on a private network it holds through a proxy app too, but not the other way round. */
const holds = (allowedViaProxy: boolean, viaProxy: boolean) => viaProxy || !allowedViaProxy;
const isEntry = (value: unknown): value is AddressEntry => {
  const entry = value as Partial<AddressEntry> | null;
  return !!entry && typeof entry === 'object' && typeof entry.origin === 'string' && typeof entry.credentialRef === 'string' && typeof entry.viaProxy === 'boolean' && typeof entry.approvedAt === 'string';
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

  /** Whether this address of the connector is the one allowed here, one allowed before it or where it leads changed, or one never allowed. */
  state(partition: Partition, connectorId: string, address: ApprovedAddress, viaProxy = false): 'approved' | 'changed' | 'new' {
    const entry = this.read().get(partition)?.get(connectorId);
    if (!entry) return 'new';
    return same(entry, address) && holds(entry.viaProxy, viaProxy) ? 'approved' : 'changed';
  }

  approve(partition: Partition, connectorId: string, address: ApprovedAddress, viaProxy: boolean): void {
    const partitions = this.read();
    const held = partitions.get(partition) ?? new Map<string, AddressEntry>();
    held.set(connectorId, { origin: address.origin, credentialRef: address.credentialRef, viaProxy, approvedAt: this.now().toISOString() });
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

/** The connector and the server at a private address it leads to. */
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
  /** A proxy app answered for the name (PrivateServer). */
  viaProxy: boolean;
  /** The name only means something inside a private network (PrivateServer). */
  internalName: boolean;
  /** The address, the key or where the address leads has changed since it was allowed. */
  changed: boolean;
  purpose: AddressPurpose;
  by?: AskedBy;
}

export interface AddressGateOptions extends QuestionsOptions {
  approvals: ConnectorAddressApprovals;
  ask: Ask<AddressApprovalRequest>;
  log(event: string, fields?: LogFields): void;
}

/** Whom something was allowed or refused for: the connector, null while it is being added, at the address it had. */
interface AddressSubject {
  partition: Partition;
  connectorId: string | null;
  address: ApprovedAddress;
}

/**
 * Decides whether a connector may reach a server at a private address, the way LocalServerGate
 * decides whether a local server may start. It is asked only where the connector is used or added
 * on this Mac (checkServer's `permit`), never by sync. Allow once holds for the run or the discovery
 * that asked; for an agent the engine runs, until the app quits, as a Deny holds for
 * DENIED_FOR_MS.
 */
export class ConnectorAddressGate {
  private readonly questions: Questions<AddressSubject>;
  /** What was allowed for this session: once for an agent, or always for a connector that has no id yet. */
  private readonly forSession = new Map<string, AddressSubject>();

  constructor(private readonly options: AddressGateOptions) {
    this.questions = new Questions(options);
  }

  async allow(asked: AddressAsked, purpose: AddressPurpose, { signal, by, refused }: AskOptions = {}): Promise<boolean> {
    const { approvals, log } = this.options;
    const { partition, connectorId, viaProxy, internalName } = asked;
    const address: ApprovedAddress = { origin: asked.origin, credentialRef: asked.credentialRef };
    const subject: AddressSubject = { partition, connectorId, address };
    const state = () => (connectorId === null ? 'new' : approvals.state(partition, connectorId, address, viaProxy));
    const changed = state() === 'changed';
    // An address that changed is no longer allowed, whatever the answer now.
    if (changed) approvals.forget(partition, connectorId!);
    const key = sessionKey(purpose, subject, viaProxy);
    const request: AddressApprovalRequest = { name: asked.name, ...address, addresses: [...asked.addresses], viaProxy, internalName, changed, purpose, ...(by && { by }) };
    const outcome = await this.questions.put({
      key: JSON.stringify(subject), denialKey: purpose === 'agent' ? key : null, subject,
      allowed: () => state() === 'approved' || [true, false].some((allowed) => holds(allowed, viaProxy) && this.forSession.has(sessionKey(purpose, subject, allowed))),
      allow: (answer) => {
        if (answer === 'always' && connectorId !== null) approvals.approve(partition, connectorId, address, viaProxy);
        // Always, for one being added, waits for the id it gets (connected).
        else if (purpose === 'agent' || answer === 'always') this.forSession.set(key, subject);
      },
      ask: (ended, shown) => this.options.ask(request, ended, shown),
      refused,
    }, signal);
    if (outcome === 'already') return true;
    const fields = { connector: connectorId ?? '', purpose };
    if (outcome !== 'always' && outcome !== 'once') {
      log('connector address refused', { ...fields, answer: refusal(outcome) });
      return false;
    }
    log('connector address allowed', { ...fields, always: outcome === 'always' });
    return true;
  }

  /** The person added a connector here: what they always allowed while adding it is now this connector's. */
  connected(partition: Partition, connector: Pick<StoredConnector, 'id' | 'ref' | 'credentialRef'>): void {
    const address = addressOf(connector);
    if (!address) return;
    const allowed = [false, true].filter((viaProxy) => this.forSession.delete(sessionKey('connect', { partition, connectorId: null, address }, viaProxy)));
    if (allowed.length) this.options.approvals.approve(partition, connector.id, address, allowed[0]);
  }

  /** The connector is gone, or the person took "Always allow" back: nothing of what was allowed or refused for it holds, and its dialog closes. */
  forget(partition: Partition, connectorId: string): boolean {
    this.drop((subject) => subject.partition === partition && subject.connectorId === connectorId);
    return this.options.approvals.forget(partition, connectorId);
  }

  /** The partition's connectors a Deny holds for, so that no agent's question about them opens a dialog, and until when. */
  denials(partition: Partition): { connectorId: string; until: Date }[] {
    return this.questions.denials().flatMap(({ subject, until }) => (subject.partition === partition && subject.connectorId !== null ? [{ connectorId: subject.connectorId, until }] : []));
  }

  /** The person took a Deny back. */
  askAgain(partition: Partition, connectorId: string): boolean {
    return this.questions.askAgain((subject) => subject.partition === partition && subject.connectorId === connectorId);
  }

  /** The account's data left this Mac. */
  forgetPartition(partition: Partition): void {
    this.drop((subject) => subject.partition === partition);
    this.options.approvals.forgetPartition(partition);
  }

  /** The partition's connectors were written by a sync: what holds for one that is gone, or whose address or key changed, is forgotten. One that comes back is asked about again. */
  prune(partition: Partition, connector: (id: string) => Pick<StoredConnector, 'ref' | 'credentialRef'> | null): void {
    this.drop((subject) => {
      if (subject.partition !== partition || subject.connectorId === null) return false;
      const now = connector(subject.connectorId);
      const address = now && addressOf(now);
      return !address || !same(address, subject.address);
    });
    this.options.approvals.prune(partition, connector);
  }

  private drop(gone: (subject: AddressSubject) => boolean): void {
    this.questions.forget(gone);
    for (const [key, subject] of this.forSession) if (gone(subject)) this.forSession.delete(key);
  }
}

const sessionKey = (purpose: AddressPurpose, { partition, connectorId, address }: AddressSubject, viaProxy: boolean) =>
  JSON.stringify([purpose, partition, connectorId, address.origin, address.credentialRef, viaProxy]);
