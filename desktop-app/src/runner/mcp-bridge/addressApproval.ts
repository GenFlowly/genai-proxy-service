import type { ConnectorKeys } from '../../connectors/keys';
import type { FoundServer } from '../../connectors/mcpRemote';
import { operationOrigins } from '../../connectors/origins';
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
 *
 * The connector's key is asked about the same way wherever its address leads (UA-663): a key goes
 * only to the origins it was typed for or was allowed to on this Mac, which connectors/keys.ts keeps
 * with the key.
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
/** What a person was told an address leads to, from the least they said yes to: a server on the internet, one behind a proxy app, one on a private network. */
type Reach = 0 | 1 | 2;
const PUBLIC = 0;
const VIA_PROXY = 1;
const PRIVATE = 2;
const reachOf = (server: Pick<FoundServer, 'isPublic' | 'viaProxy'>): Reach => (server.isPublic ? PUBLIC : server.viaProxy ? VIA_PROXY : PRIVATE);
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

  /** What is allowed for the connector, or null. */
  of(partition: Partition, connectorId: string): ApprovedAddress | null {
    return this.read().get(partition)?.get(connectorId) ?? null;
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

  /** The connectors of the partition something is allowed for, each with when it was. */
  allowedAt(partition: Partition): Record<string, string> {
    return Object.fromEntries([...(this.read().get(partition) ?? [])].map(([connectorId, entry]) => [connectorId, entry.approvedAt]));
  }

  /** The `noted` connectors of `from` are `to`'s now, with what was allowed for each at that time. What is kept for one of `to`'s own by the same id stays. */
  move(from: Partition, to: Partition, noted: Record<string, string>): void {
    const partitions = this.read();
    const held = partitions.get(from) ?? new Map<string, AddressEntry>();
    const moving = [...held].filter(([id, entry]) => noted[id] === entry.approvedAt);
    if (!moving.length) return;
    partitions.set(to, new Map([...moving, ...(partitions.get(to) ?? [])]));
    for (const [id] of moving) held.delete(id);
    this.write(partitions);
  }

  /** The origins a connector that uses the key is always allowed to reach, so that the key was allowed there too. */
  originsFor(partition: Partition, credentialRef: string): string[] {
    return [...new Set([...(this.read().get(partition)?.values() ?? [])].filter((entry) => entry.credentialRef === credentialRef).map((entry) => entry.origin))];
  }

  list(partition: Partition): ListedAddress[] {
    return [...(this.read().get(partition) ?? [])].map(([connectorId, entry]) => ({ connectorId, address: entry.origin, approvedAt: entry.approvedAt }));
  }
}

/** Who wants to reach it: a coding run's MCP host, an agent the engine runs, or the person adding it in Settings. */
export type AddressPurpose = 'run' | 'agent' | 'connect';

/** The connector and the server it leads to. */
export interface AddressAsked extends FoundServer {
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
  /** The other addresses that key is always allowed to go to on this Mac: a connector that names it here may be a new one, or one whose address changed. */
  keyGoesTo?: string[];
  /** The key goes up to the account once it is always allowed here. */
  keyGoesUp?: true;
  /** The server is on the internet: the key is all that is asked about (FoundServer). */
  isPublic?: true;
  /** A proxy app answered for the name (FoundServer). */
  viaProxy: boolean;
  /** The name only means something inside a private network (FoundServer). */
  internalName: boolean;
  /** The address, the key or where the address leads has changed since it was allowed. */
  changed: boolean;
  purpose: AddressPurpose;
  by?: AskedBy;
}

export interface AddressGateOptions extends QuestionsOptions {
  approvals: ConnectorAddressApprovals;
  keys: Pick<ConnectorKeys, 'goesTo' | 'addressesOf' | 'allow' | 'takeBack'>;
  ask: Ask<AddressApprovalRequest>;
  /** Whether the partition's key goes up to the account once it is always allowed to go to `origin` too (CloudCopies.followsLeave). */
  goesUp(partition: Partition, credentialRef: string, origin: string): boolean;
  log(event: string, fields?: LogFields): void;
}

/** Whom something was allowed or refused for: the connector, null while it is being added, at the address it had. */
interface AddressSubject {
  partition: Partition;
  connectorId: string | null;
  address: ApprovedAddress;
}

/**
 * Decides whether a connector may reach a server at a private address and whether its key may be
 * sent to the server it leads to, in one question, the way LocalServerGate decides whether a local
 * server may start. It is asked only where the connector is used or added on this Mac (checkServer's
 * `permit`), never by sync. Allow once holds for the run or the discovery that asked; for an agent
 * the engine runs, until the app quits, as a Deny holds for DENIED_FOR_MS; either no longer than the
 * key they were about.
 */
export class ConnectorAddressGate {
  private readonly questions: Questions<AddressSubject>;
  /** What was allowed for this session: once for an agent, or always for a connector that has no id yet. */
  private readonly forSession = new Map<string, AddressSubject>();

  constructor(private readonly options: AddressGateOptions) {
    this.questions = new Questions(options);
  }

  async allow(asked: AddressAsked, purpose: AddressPurpose, { signal, by, refused }: AskOptions = {}): Promise<boolean> {
    const { approvals, keys, log } = this.options;
    const { partition, connectorId, viaProxy, internalName, isPublic, credentialRef } = asked;
    if (isPublic && !credentialRef) return true;
    const address: ApprovedAddress = { origin: asked.origin, credentialRef };
    const subject: AddressSubject = { partition, connectorId, address };
    const reach = reachOf(asked);
    const state = () => (isPublic ? 'approved' : connectorId === null ? 'new' : approvals.state(partition, connectorId, address, viaProxy));
    const changed = state() === 'changed';
    // An address that changed is no longer allowed, whatever the answer now.
    if (changed) approvals.forget(partition, connectorId!);
    const key = sessionKey(purpose, subject, reach);
    const keyGoesTo = credentialRef ? keys.addressesOf(partition, credentialRef).filter((origin) => origin !== address.origin) : [];
    const request: AddressApprovalRequest = { name: asked.name, ...address, ...(keyGoesTo.length && { keyGoesTo }), addresses: [...asked.addresses], ...(isPublic && { isPublic }), viaProxy, internalName, changed, purpose, ...(by && { by }) };
    const outcome = await this.questions.put({
      // Of the key alone, the same question whichever connector asks it.
      key: JSON.stringify(isPublic ? { partition, address } : subject), denialKey: purpose === 'agent' ? key : null, subject,
      allowed: () => (state() === 'approved' && (!credentialRef || keys.goesTo(partition, credentialRef, address.origin)))
        || REACHES.some((allowed) => allowed >= reach && this.forSession.has(sessionKey(purpose, subject, allowed))),
      allow: (answer) => {
        if (answer === 'always') {
          if (credentialRef) keys.allow(partition, credentialRef, address.origin);
          if (!isPublic && connectorId !== null) approvals.approve(partition, connectorId, address, viaProxy);
        }
        // Always, for one being added, waits for the id it gets (connected).
        if ((purpose === 'agent' && answer === 'once') || (answer === 'always' && !isPublic && connectorId === null)) this.forSession.set(key, subject);
      },
      ask: (ended, shown) => this.options.ask({ ...request, ...(credentialRef && this.options.goesUp(partition, credentialRef, address.origin) && { keyGoesUp: true }) }, ended, shown),
      refused,
    }, signal);
    if (outcome === 'already') return true;
    const fields = { connector: connectorId ?? '', purpose, about: isPublic ? 'key' : 'address' };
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
    const allowed = [PRIVATE, VIA_PROXY].filter((reach) => this.forSession.delete(sessionKey('connect', { partition, connectorId: null, address }, reach as Reach)));
    if (allowed.length) this.options.approvals.approve(partition, connector.id, address, allowed[0] === VIA_PROXY);
  }

  /** The connector is gone, or the person took "Always allow" back: nothing of what was allowed or refused for it holds, its key's address among it, and its dialog closes. */
  forget(partition: Partition, connectorId: string): boolean {
    this.drop((subject) => subject.partition === partition && subject.connectorId === connectorId);
    const { approvals, keys } = this.options;
    const allowed = approvals.of(partition, connectorId);
    if (allowed?.credentialRef) keys.takeBack(partition, allowed.credentialRef, allowed.origin);
    return approvals.forget(partition, connectorId);
  }

  /** The partition's key changed, or an address of it was taken back: what was asked, allowed once or refused was about the key as it was. */
  forgetKey(partition: Partition, credentialRef: string): void {
    this.drop((subject) => subject.partition === partition && subject.address.credentialRef === credentialRef);
  }

  /** The partition's connectors a Deny holds for, so that no agent's question about them opens a dialog, and until when. */
  denials(partition: Partition): { connectorId: string; until: Date }[] {
    return this.questions.denials().flatMap(({ subject, until }) => (subject.partition === partition && subject.connectorId !== null ? [{ connectorId: subject.connectorId, until }] : []));
  }

  /** The person took a Deny back. */
  askAgain(partition: Partition, connectorId: string): boolean {
    return this.questions.askAgain((subject) => subject.partition === partition && subject.connectorId === connectorId);
  }

  /** The connectors of the partition whose address the person always allows, each with when they said so. */
  allowedAt(partition: Partition): Record<string, string> {
    return this.options.approvals.allowedAt(partition);
  }

  /** This Mac's connectors became an account's: the addresses `noted` for them stay allowed, and what is open or holds for the session only is asked again. */
  move(from: Partition, to: Partition, noted: Record<string, string>): void {
    this.drop((subject) => subject.partition === from);
    this.options.approvals.move(from, to, noted);
  }

  /** The account's data left this Mac. */
  forgetPartition(partition: Partition): void {
    this.drop((subject) => subject.partition === partition);
    this.options.approvals.forgetPartition(partition);
  }

  /** The partition's connectors were written by a sync: what holds for one that is gone, or whose address or key changed, is forgotten. One that comes back is asked about again. */
  prune(partition: Partition, connector: (id: string) => Pick<StoredConnector, 'kind' | 'ref' | 'credentialRef' | 'operations'> | null): void {
    this.drop((subject) => {
      if (subject.partition !== partition || subject.connectorId === null) return false;
      const now = connector(subject.connectorId);
      if (!now || now.credentialRef !== subject.address.credentialRef) return true;
      const origins = now.kind === 'openapi' ? operationOrigins(now.operations) : [addressOf(now)?.origin];
      return !origins.includes(subject.address.origin);
    });
    this.options.approvals.prune(partition, connector);
  }

  private drop(gone: (subject: AddressSubject) => boolean): void {
    this.questions.forget(gone);
    for (const [key, subject] of this.forSession) if (gone(subject)) this.forSession.delete(key);
  }
}

const REACHES: readonly Reach[] = [PUBLIC, VIA_PROXY, PRIVATE];
const sessionKey = (purpose: AddressPurpose, { partition, connectorId, address }: AddressSubject, reach: Reach) =>
  JSON.stringify([purpose, partition, connectorId, address.origin, address.credentialRef, reach]);
