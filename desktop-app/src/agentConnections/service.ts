import type { AgentConnectionsForRun } from '../adapters/types';
import { runStatusCommand, STATUS_LIMIT_MS } from './statusCommand';
import {
  type AgentConnection, type ConnectionChanges, type Harness, HARNESS_NAMES, type HarnessFiles, type HarnessListing, type HarnessReader, type HarnessStatus,
  type LearnedTools, type ListedConnection, type ToolPermission, UnknownConnection,
} from './types';
import { CHROME_SERVER, toolPrefix } from './claudeCode';

/** A tool's name as the MCP specification allows one: 1 to 128 letters, digits, `_`, `-` and `.`. */
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

const TOOL_PERMISSIONS: readonly ToolPermission[] = ['allow', 'ask', 'off'];

/** How long a status run's answer is used before the agents are asked again: each run starts every server the agent checks. */
export const STATUS_CACHE_MS = 60_000;

/** The file of this Mac's profile the tools learned from runs are kept in: names only, never synced. */
export const AGENT_TOOLS_FILE = 'agent-connection-tools.json';

/** `mcp__<server>__<tool>` as Claude Code names a server's tool: plain characters only, the server's part without `__`. */
const LEARNED_TOOL = /^mcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)__([A-Za-z0-9_.-]{1,128})$/;
const MAX_LEARNED_TOOLS = 2_000;
const MAX_TOOLS_PER_SERVER = 300;

/** The tools learned for this connection, under the agent's name of its server. */
function toolsOf(learned: LearnedTools, harness: Harness, connection: AgentConnection): { tools?: { name: string }[] } {
  if (harness !== 'claude-code') return {};
  const server = toolPrefix(connection.kind === 'chrome' ? CHROME_SERVER : connection.name).slice('mcp__'.length, -2);
  const found = learned[harness]?.[server];
  return found ? { tools: found.tools.map((name) => ({ name })) } : {};
}

export interface AgentConnectionsDeps {
  readers: readonly HarnessReader[];
  /** The harness's binary, as the adapters locate it, and the PATH to run it with; `file: null` when it isn't installed. */
  locate(reader: HarnessReader): Promise<{ file: string | null; searchPath: string }>;
  /** The environment a status command runs with: the PATH, the system basics and the agent's own variables, nothing of ours. */
  env(reader: HarnessReader, searchPath: string): NodeJS.ProcessEnv;
  /** The folders the app knows (its workspaces), whose own entries count. */
  folders(): readonly string[];
  changes: ConnectionChanges;
  /** Where the tools learned from runs are kept (a file of this Mac's); none kept without it. */
  learned?: { read(): LearnedTools; write(value: LearnedTools): void };
  statusLimitMs?: number;
  cacheMs?: number;
  now?(): number;
}

interface CachedStatus {
  at: number;
  key: string;
  status: Promise<HarnessStatus>;
  settled: boolean;
}

/**
 * The connections each coding agent on this Mac holds, with their status, and what the person
 * changed about them for Unbiase runs (per partition). An agent that isn't installed has no group.
 * A connection is named by its id only; `setOn` takes an id the readers found and nothing else.
 */
export class AgentConnections {
  private readonly cached = new Map<Harness, CachedStatus>();

  constructor(private readonly deps: AgentConnectionsDeps) {}

  private get now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async installed(): Promise<{ reader: HarnessReader; file: string; searchPath: string }[]> {
    const found = await Promise.all(this.deps.readers.map(async (reader) => ({ reader, ...(await this.deps.locate(reader).catch(() => ({ file: null, searchPath: '' }))) })));
    return found.filter((entry): entry is { reader: HarnessReader; file: string; searchPath: string } => entry.file !== null);
  }

  private files(reader: HarnessReader): HarnessFiles {
    try {
      return reader.readFiles(this.deps.folders());
    } catch {
      return { connections: [], error: 'AGENT_CONNECTIONS_FILE_UNREADABLE' };
    }
  }

  private status(reader: HarnessReader, file: string, searchPath: string, files: HarnessFiles, refresh: boolean): Promise<HarnessStatus> {
    const key = files.connections.map((c) => c.id).join('\n');
    const hit = this.cached.get(reader.harness);
    // A run still under way answers a refresh too: asking again starts every server the agent checks once more.
    if (hit && hit.key === key && (!hit.settled || (!refresh && this.now - hit.at < (this.deps.cacheMs ?? STATUS_CACHE_MS)))) return hit.status;
    const env = this.deps.env(reader, searchPath);
    const limitMs = this.deps.statusLimitMs ?? STATUS_LIMIT_MS;
    const status = reader.status(files, (args, cwd) => runStatusCommand(file, args, { cwd, env, limitMs }))
      .catch((): HarnessStatus => ({ statuses: new Map(), error: 'AGENT_CONNECTIONS_STATUS_FAILED' }));
    const entry: CachedStatus = { at: this.now, key, status, settled: false };
    void status.then(() => {
      entry.settled = true;
    });
    this.cached.set(reader.harness, entry);
    return status;
  }

  /** Every installed agent's connections, each with its status and whether Unbiase runs use it in this partition. */
  async list(partition: string, options: { refresh?: boolean } = {}): Promise<HarnessListing[]> {
    const changes = new Map(this.deps.changes.agentConnectionChanges(partition).map((change) => [change.connectionId, change]));
    const learned = this.deps.learned?.read() ?? {};
    return Promise.all((await this.installed()).map(async ({ reader, file, searchPath }): Promise<HarnessListing> => {
      const files = this.files(reader);
      const status = await this.status(reader, file, searchPath, files, options.refresh === true);
      const all: AgentConnection[] = [...files.connections, ...(status.found ?? [])];
      const connections = all.map((connection): ListedConnection => {
        const change = changes.get(connection.id);
        const checked = status.statuses.get(connection.id);
        return {
          ...connection,
          status: connection.status === 'blocked_by_policy' || connection.status === 'off_in_agent' ? connection.status : (checked ?? connection.status),
          holder: reader.harness,
          on: !change?.off,
          permissions: change?.permissions ?? {},
          ...toolsOf(learned, reader.harness, connection),
        };
      });
      return {
        harness: reader.harness,
        name: HARNESS_NAMES[reader.harness],
        connections,
        ...(files.error && { error: files.error }),
        ...(status.error && { statusError: status.error }),
      };
    }));
  }

  /** The connection with this id, as the agents' files (or their last status run) have it now; refused when no agent holds it. */
  async resolve(connectionId: unknown): Promise<AgentConnection> {
    if (typeof connectionId !== 'string' || !connectionId || connectionId.length > 1_000) throw new UnknownConnection();
    for (const { reader } of await this.installed()) {
      const found = this.files(reader).connections.find((c) => c.id === connectionId);
      if (found) return found;
      const fromStatus = (await this.cached.get(reader.harness)?.status)?.found?.find((c) => c.id === connectionId);
      if (fromStatus) return fromStatus;
    }
    throw new UnknownConnection();
  }

  /**
   * What a run of `harness` in `folder` takes from that agent's own connections, by what the person
   * turned off in this partition: the account the run belongs to, never the one signed in now.
   */
  forRun(partition: string, harness: Harness, folder: string): AgentConnectionsForRun | undefined {
    const reader = this.deps.readers.find((r) => r.harness === harness);
    if (!reader?.forRun) return undefined;
    const changes = this.deps.changes.agentConnectionChanges(partition);
    const off = new Set(changes.filter((change) => change.off).map((change) => change.connectionId));
    const permissions = new Map(changes.filter((change) => Object.keys(change.permissions).length > 0).map((change) => [change.connectionId, change.permissions]));
    return reader.forRun(folder, off, permissions);
  }

  /**
   * Keeps the MCP tools a run of `harness` loaded, by server: the Connectors page shows each
   * connection's tools from them. Only Claude Code names them yet. A name that isn't `mcp__<server>__<tool>`
   * of plain characters is dropped; the list of a server not in this run is kept as it was.
   */
  learnTools(harness: Harness, tools: readonly string[]): void {
    if (harness !== 'claude-code' || !this.deps.learned) return;
    const byServer = new Map<string, Set<string>>();
    for (const full of tools.slice(0, MAX_LEARNED_TOOLS)) {
      const match = LEARNED_TOOL.exec(full);
      if (!match) continue;
      byServer.set(match[1], (byServer.get(match[1]) ?? new Set()).add(match[2]));
    }
    if (byServer.size === 0) return;
    const all = this.deps.learned.read();
    const known = { ...(all[harness] ?? {}) };
    const at = new Date(this.now).toISOString();
    for (const [server, names] of byServer) known[server] = { tools: [...names].sort().slice(0, MAX_TOOLS_PER_SERVER), at };
    this.deps.learned.write({ ...all, [harness]: known });
  }

  /** Turns a connection off for Unbiase runs in this partition, or on again (the default, so nothing is kept). */
  async setOn(partition: string, connectionId: unknown, on: unknown): Promise<{ id: string; on: boolean }> {
    if (typeof on !== 'boolean') throw new Error('Say on or off.');
    const connection = await this.resolve(connectionId);
    this.deps.changes.setAgentConnectionOff(partition, connection.id, !on);
    return { id: connection.id, on };
  }

  /**
   * One tool's Allow, Ask or Off for Unbiase runs in this partition; null takes the edit back. Only
   * stored here: a run applies it (UA-957). The tool is a name as MCP spells one, never a path or a command.
   */
  async setPermission(partition: string, connectionId: unknown, tool: unknown, permission: unknown): Promise<{ id: string; tool: string; permission: ToolPermission | null }> {
    if (typeof tool !== 'string' || !TOOL_NAME.test(tool)) throw new Error('Not a tool name.');
    if (permission !== null && !TOOL_PERMISSIONS.includes(permission as ToolPermission)) throw new Error('Say allow, ask or off.');
    const connection = await this.resolve(connectionId);
    this.deps.changes.setAgentConnectionPermission(partition, connection.id, tool, permission as ToolPermission | null);
    return { id: connection.id, tool, permission: permission as ToolPermission | null };
  }
}
