import crypto from 'crypto';
import { JsonFile } from '../jsonFile';
import type { LogFields } from '../log';
import type { LocalServer } from '../mcpServers';
import { type Answer, type Ask, type AskedBy, type AskOptions, Questions, type QuestionsOptions, refusal } from './questions';

/**
 * A local MCP server definition comes from the cloud (the account's Mac-run servers, a job's
 * payload, the synced Build store), so none of them is trusted to start a program on this Mac.
 * What may start is what the person allowed here: the record below, kept in the app's profile
 * only and never synced, of each server's definition hash.
 */

/** The file the person's approvals are kept in, in the app's profile. */
export const LOCAL_SERVER_APPROVALS_FILE = 'mcp-server-approvals.json';

/** What a server's approval covers: the program, its arguments in order, and the names of the secrets it is given. */
export function definitionHash(server: Pick<LocalServer, 'command' | 'args' | 'secretNames'>): string {
  const canonical = JSON.stringify({ command: server.command, args: [...server.args], secretNames: [...new Set(server.secretNames)].sort() });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

interface ApprovalEntry {
  hash: string;
  approvedAt: string;
  /** What was allowed, as the dialog showed it, for Settings' list. */
  name?: string;
  command?: string;
  args?: string[];
}

interface ApprovalsFile {
  version: 1;
  servers: Record<string, ApprovalEntry>;
}

/** A definition allowed always on this Mac, as Settings lists it. */
export interface ListedApproval {
  serverId: string;
  name: string | null;
  command: string | null;
  args: string[];
  approvedAt: string;
}

const HASH = /^[0-9a-f]{64}$/;

/** Whether this definition of the server is the one allowed here, one allowed before it changed, or one never allowed. */
export type ApprovalState = 'approved' | 'changed' | 'new';

/** The definitions the person chose to always allow on this Mac, by server id. */
export class LocalServerApprovals {
  private readonly file: JsonFile<ApprovalsFile>;

  constructor(filePath: string, private readonly now: () => Date = () => new Date()) {
    this.file = new JsonFile<ApprovalsFile>(filePath, () => ({ version: 1, servers: {} }));
  }

  private read(): ApprovalsFile['servers'] {
    const value = this.file.read() as Partial<ApprovalsFile> | null;
    const servers = value && typeof value === 'object' && value.version === 1 && value.servers && typeof value.servers === 'object' ? value.servers : {};
    return Object.fromEntries(Object.entries(servers).filter(([, entry]) => !!entry && typeof entry.hash === 'string' && HASH.test(entry.hash)));
  }

  state(serverId: string, hash: string): ApprovalState {
    const entry = this.read()[serverId];
    if (!entry) return 'new';
    return entry.hash === hash ? 'approved' : 'changed';
  }

  approve(serverId: string, hash: string, shown?: Pick<LocalServer, 'name' | 'command' | 'args'>): void {
    const entry: ApprovalEntry = { hash, approvedAt: this.now().toISOString(), ...(shown && { name: shown.name, command: shown.command, args: [...shown.args] }) };
    this.file.write({ version: 1, servers: { ...this.read(), [serverId]: entry } });
  }

  /** Whether a definition of this server is allowed always (Settings shows the removal only then). */
  has(serverId: string): boolean {
    return serverId in this.read();
  }

  forget(serverId: string): boolean {
    const servers = this.read();
    if (!(serverId in servers)) return false;
    delete servers[serverId];
    this.file.write({ version: 1, servers });
    return true;
  }

  /** Forgets every server the account no longer has: what is allowed is only ever a server that exists. */
  prune(existing: ReadonlySet<string>): string[] {
    const servers = this.read();
    const gone = Object.keys(servers).filter((id) => !existing.has(id));
    if (!gone.length) return [];
    for (const id of gone) delete servers[id];
    this.file.write({ version: 1, servers });
    return gone;
  }

  list(): ListedApproval[] {
    return Object.entries(this.read()).map(([serverId, entry]) => ({
      serverId, name: entry.name ?? null, command: entry.command ?? null, args: Array.isArray(entry.args) ? entry.args : [], approvedAt: entry.approvedAt,
    }));
  }
}

/** The person's answer to the dialog; null when there was none (closed, the job ended, or it timed out). */
export type LocalServerAnswer = Answer;

/** Who wants the server started: a coding run's MCP host, Settings' Test, or an agent the engine runs. */
export type LocalServerPurpose = 'run' | 'test' | 'agent';

/** What the dialog shows: the exact program and arguments, and the names of the secrets it gets. */
export interface LocalServerApprovalRequest {
  serverId: string;
  name: string;
  command: string;
  args: string[];
  secretNames: string[];
  /** A definition allowed before has changed since. */
  changed: boolean;
  purpose: LocalServerPurpose;
  by?: AskedBy;
}

declare const approvedBrand: unique symbol;

/** A definition the person allowed, exactly as it was shown to them: the only thing connectLocal starts. */
export interface ApprovedServer {
  readonly server: Readonly<LocalServer>;
  readonly hash: string;
  readonly [approvedBrand]: true;
}

export interface LocalServerGateOptions extends QuestionsOptions {
  approvals: LocalServerApprovals;
  ask: Ask<LocalServerApprovalRequest>;
  log(event: string, fields?: LogFields): void;
}

/**
 * Decides whether a local server may start. A definition always allowed here starts; any other is
 * put to the person with its full command line: Allow once, Always allow, or Deny. Deny, no answer
 * or the job ending first means it doesn't start. Allow once holds for the run or the Test that
 * asked; for an agent the engine runs it lasts until the app quits, since each of its tool calls
 * starts the server again, and a Deny holds for DENIED_FOR_MS.
 */
export class LocalServerGate {
  private readonly questions: Questions<string>;
  /** What an agent was allowed once: the server and its definition's hash. */
  private readonly forSession = new Map<string, string>();

  constructor(private readonly options: LocalServerGateOptions) {
    this.questions = new Questions(options);
  }

  async allow(server: LocalServer, purpose: LocalServerPurpose, { signal, by, refused }: AskOptions = {}): Promise<ApprovedServer | null> {
    const frozen: LocalServer = Object.freeze({ ...server, args: Object.freeze([...server.args]) as string[], secretNames: Object.freeze([...server.secretNames]) as string[] });
    const hash = definitionHash(frozen);
    const approved = { server: frozen, hash } as ApprovedServer;
    const key = `${frozen.id}\n${hash}`;
    const changed = this.options.approvals.state(frozen.id, hash) === 'changed';
    // A definition that changed in the account is no longer allowed, whatever the answer now.
    if (changed) this.options.approvals.forget(frozen.id);
    const outcome = await this.questions.put({
      key, denialKey: purpose === 'agent' ? key : null, subject: frozen.id,
      allowed: () => this.options.approvals.state(frozen.id, hash) === 'approved' || (purpose === 'agent' && this.forSession.has(key)),
      allow: (answer) => {
        if (answer === 'always') this.options.approvals.approve(frozen.id, hash, frozen);
        else if (purpose === 'agent') this.forSession.set(key, frozen.id);
      },
      ask: (ended, shown) => this.options.ask({ serverId: frozen.id, name: frozen.name, command: frozen.command, args: [...frozen.args], secretNames: [...frozen.secretNames], changed, purpose, ...(by && { by }) }, ended, shown),
      refused,
    }, signal);
    if (outcome === 'already') return approved;
    if (outcome === 'always' || outcome === 'once') {
      this.options.log('local server allowed', { server: frozen.id, always: outcome === 'always', purpose });
      return approved;
    }
    this.options.log('local server refused', { server: frozen.id, answer: refusal(outcome), purpose, changed });
    return null;
  }

  /** The server is gone, or the person took "Always allow" back: nothing of what was allowed or refused for it holds, and its dialog closes. */
  forget(serverId: string): boolean {
    this.drop((id) => id === serverId);
    return this.options.approvals.forget(serverId);
  }

  /** The servers a Deny holds for, so that no agent's question about them opens a dialog, and until when. */
  denials(): { serverId: string; until: Date }[] {
    return this.questions.denials().map(({ subject, until }) => ({ serverId: subject, until }));
  }

  /** The person took a Deny back. */
  askAgain(serverId: string): boolean {
    return this.questions.askAgain((id) => id === serverId);
  }

  /** The same for every server that isn't among `existing`. */
  prune(existing: ReadonlySet<string>): void {
    this.drop((id) => !existing.has(id));
    this.options.approvals.prune(existing);
  }

  private drop(gone: (serverId: string) => boolean): void {
    this.questions.forget(gone);
    for (const [key, id] of this.forSession) if (gone(id)) this.forSession.delete(key);
  }
}
