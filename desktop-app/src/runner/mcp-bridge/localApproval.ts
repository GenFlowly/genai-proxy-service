import crypto from 'crypto';
import { JsonFile } from '../jsonFile';
import type { LogFields } from '../log';
import type { LocalServer } from '../mcpServers';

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
export type LocalServerAnswer = 'once' | 'always' | 'deny';

/** Puts a question to the person and waits at most `askMs`: null when they don't answer, `signal` aborts first, or the dialog fails or says anything else. */
export async function askPerson(ask: (signal: AbortSignal) => Promise<LocalServerAnswer | null>, askMs: number, signal?: AbortSignal): Promise<LocalServerAnswer | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), askMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const ended = new Promise<null>((resolve) => controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
    const answer = await Promise.race([ask(controller.signal).catch((): null => null), ended]);
    return answer === 'once' || answer === 'always' || answer === 'deny' ? answer : null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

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
}

/** How long the dialog waits for an answer before the server is left out. */
export const LOCAL_SERVER_ASK_MS = 5 * 60_000;

declare const approvedBrand: unique symbol;

/** A definition the person allowed, exactly as it was shown to them: the only thing connectLocal starts. */
export interface ApprovedServer {
  readonly server: Readonly<LocalServer>;
  readonly hash: string;
  readonly [approvedBrand]: true;
}

export interface LocalServerGateOptions {
  approvals: LocalServerApprovals;
  ask(request: LocalServerApprovalRequest, signal: AbortSignal): Promise<LocalServerAnswer | null>;
  log(event: string, fields?: LogFields): void;
  askMs?: number;
  /** Whether someone is at this Mac to answer (not idle, not locked); when nobody is, a definition not allowed always is refused at once. */
  attended?: () => boolean;
}

/**
 * Decides whether a local server may start. A definition always allowed here starts; any other is
 * put to the person with its full command line: Allow once, Always allow, or Deny. Deny, no answer
 * or the job ending first means it doesn't start. Allow once for an agent the engine runs lasts
 * until the app quits, since each of its tool calls starts the server again.
 */
export class LocalServerGate {
  private readonly pending = new Map<string, Promise<ApprovedServer | null>>();
  private readonly allowedForSession = new Set<string>();

  constructor(private readonly options: LocalServerGateOptions) {}

  async allow(server: LocalServer, purpose: LocalServerPurpose, signal?: AbortSignal): Promise<ApprovedServer | null> {
    const frozen: LocalServer = Object.freeze({ ...server, args: Object.freeze([...server.args]) as string[], secretNames: Object.freeze([...server.secretNames]) as string[] });
    const hash = definitionHash(frozen);
    const approved = { server: frozen, hash } as ApprovedServer;
    const state = this.options.approvals.state(frozen.id, hash);
    if (state === 'approved') return approved;
    // A definition that changed in the account is no longer allowed, whatever the answer now.
    if (state === 'changed') this.options.approvals.forget(frozen.id);
    const key = `${frozen.id}\n${hash}`;
    if (purpose === 'agent' && this.allowedForSession.has(key)) return approved;
    if (signal?.aborted) return null;
    if (this.options.attended && !this.options.attended()) {
      this.options.log('local server refused', { server: frozen.id, answer: 'nobody here', purpose, changed: state === 'changed' });
      return null;
    }
    const pendingKey = `${purpose}\n${key}`;
    const open = this.pending.get(pendingKey);
    if (open) return open;
    const asking = this.ask(frozen, state === 'changed', purpose, signal)
      .then((answer) => {
        if (answer === 'always') {
          this.options.approvals.approve(frozen.id, hash, frozen);
          this.options.log('local server allowed', { server: frozen.id, always: true, purpose });
          return approved;
        }
        if (answer === 'once') {
          if (purpose === 'agent') this.allowedForSession.add(key);
          this.options.log('local server allowed', { server: frozen.id, always: false, purpose });
          return approved;
        }
        this.options.log('local server refused', { server: frozen.id, answer: answer ?? 'none', purpose, changed: state === 'changed' });
        return null;
      })
      .finally(() => this.pending.delete(pendingKey));
    this.pending.set(pendingKey, asking);
    return asking;
  }

  private ask(server: LocalServer, changed: boolean, purpose: LocalServerPurpose, signal?: AbortSignal): Promise<LocalServerAnswer | null> {
    const request = { serverId: server.id, name: server.name, command: server.command, args: [...server.args], secretNames: [...server.secretNames], changed, purpose };
    return askPerson((ended) => this.options.ask(request, ended), this.options.askMs ?? LOCAL_SERVER_ASK_MS, signal);
  }
}
