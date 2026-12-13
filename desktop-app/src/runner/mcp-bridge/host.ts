import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, CallToolResult, ListToolsRequestSchema, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { McpStdioServer } from '../../adapters/types';
import type { ApiReply } from '../api';
import type { JobMcpServer } from '../job';
import type { LogFields } from '../log';
import type { SecretStore } from '../secrets';

/** The runner's calls the bridge makes for a job (RunnerApi, with the runner's id). */
export interface BridgeApi {
  mcpTools(jobId: string): Promise<ApiReply>;
  mcpCall(jobId: string, call: { connector: string; tool: string; arguments: Record<string, unknown> }): Promise<ApiReply>;
  reportLocalTools(serverId: string, tools: { name: string; description?: string }[]): Promise<ApiReply>;
}

export interface McpHostOptions {
  runnerId: string;
  jobId: string;
  servers: JobMcpServer[];
  api: BridgeApi;
  secrets: SecretStore;
  /** Asks the person for a local server's missing secret; null when they cancel. */
  askSecret(request: { server: string; name: string }): Promise<string | null>;
  /** The local servers whose tools this Mac already reported, by id and command line. */
  reported: { has(key: string): boolean; add(key: string): void };
  /** A local server's environment before its secrets: PATH and the system basics. */
  env: NodeJS.ProcessEnv;
  log(event: string, fields?: LogFields): void;
  /** Where the job's folder goes; the system's temporary folder by default. */
  tempDir?: string;
  /** The program that runs relay.js: this app in Node mode, or Node in tests. */
  relayCommand?: { command: string; env: Record<string, string> };
}

/** The folders of this runner's jobs start with this, so a crash's leftovers can be found. */
export function runFolderPrefix(runnerId: string): string {
  return `unbiase-mcp-${runnerId.slice(0, 8)}-`;
}

/** Deletes what a crashed run left: its temporary MCP setup, sockets and relay. */
export function sweepRunFolders(runnerId: string, tempDir = os.tmpdir()): number {
  let swept = 0;
  for (const name of fs.readdirSync(tempDir)) {
    if (!name.startsWith(runFolderPrefix(runnerId))) continue;
    fs.rmSync(path.join(tempDir, name), { recursive: true, force: true });
    swept++;
  }
  return swept;
}

/**
 * What the CLI starts for each server: it pipes the CLI's MCP messages to the host's socket for
 * that server, and back. Written into the job's folder, so it runs the same from a packaged app.
 */
const RELAY = `const net = require('net');
const socket = net.connect(process.argv[2]);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit(0));
`;

/** A server's name as the CLI sees it (mcp__<name>__<tool>): letters, digits and dashes, unique in the job. */
export function serverNames(servers: JobMcpServer[]): string[] {
  const taken = new Set<string>();
  return servers.map((server) => {
    const base = (server.name || server.id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'server';
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    taken.add(name);
    return name;
  });
}

function text(content: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: content }], ...(isError && { isError: true }) };
}

function errorText(reply: ApiReply, fallback: string): string {
  const error = (reply.body as { error?: unknown } | null)?.error;
  return typeof error === 'string' && error ? error : fallback;
}

interface Served {
  server: McpStdioServer;
  listen: net.Server;
  sockets: Set<net.Socket>;
}

/**
 * The MCP servers a coding job may use, offered to its CLI. Each one gets a socket in the job's
 * folder and a line in the CLI's MCP setup that starts the relay to it.
 *
 * - A connector's tools are listed and called through our server (the MCP bridge), so its key and
 *   address never reach this Mac.
 * - A local server is started here, with its secrets from the Keychain in its own environment
 *   only, and the CLI's calls go to it.
 */
export class McpHost {
  readonly servers: McpStdioServer[] = [];
  /** Local servers left out of the run: their secret wasn't given, or they didn't start. */
  readonly skipped: { name: string; reason: string }[] = [];
  private readonly served: Served[] = [];
  private readonly clients: Client[] = [];
  private connectorTools?: Promise<{ connector: string; name: string; description?: string; inputSchema?: Tool['inputSchema'] }[]>;

  private constructor(readonly dir: string, private readonly options: McpHostOptions) {}

  static async start(options: McpHostOptions): Promise<McpHost> {
    const dir = fs.mkdtempSync(path.join(options.tempDir ?? os.tmpdir(), runFolderPrefix(options.runnerId)));
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(path.join(dir, 'relay.js'), RELAY, { mode: 0o600 });
    const host = new McpHost(dir, options);
    try {
      const names = serverNames(options.servers);
      for (const [i, server] of options.servers.entries()) {
        const handlers = server.kind === 'connector' ? host.connector(server) : await host.local(server);
        if (handlers) await host.serve(names[i], server, i + 1, handlers);
      }
    } catch (error) {
      await host.close();
      throw error;
    }
    return host;
  }

  /** The connector's tools and calls, through our server for this job. */
  private connector(server: Extract<JobMcpServer, { kind: 'connector' }>) {
    const { api, jobId } = this.options;
    return {
      list: async (): Promise<Tool[]> => {
        this.connectorTools ??= api.mcpTools(jobId).then((reply) => {
          if (reply.status !== 200) throw new Error(errorText(reply, `The connector tools couldn't be listed (${reply.status}).`));
          return ((reply.body as { tools?: [] } | null)?.tools ?? []);
        });
        const tools = await this.connectorTools.catch((error) => {
          this.connectorTools = undefined;
          throw error;
        });
        return tools.filter((t) => t.connector === server.id)
          .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema ?? { type: 'object' } }));
      },
      call: async (tool: string, args: Record<string, unknown>): Promise<CallToolResult> => {
        const reply = await api.mcpCall(jobId, { connector: server.id, tool, arguments: args });
        if (reply.status !== 200) return text(errorText(reply, `The call to ${tool} failed (${reply.status}).`), true);
        const body = reply.body as { content?: string; isError?: boolean };
        return text(body.content ?? '', body.isError === true);
      },
    };
  }

  /** Starts the local server with its secrets, and reports its tools the first time. */
  private async local(server: Extract<JobMcpServer, { kind: 'local' }>) {
    const { secrets, askSecret, log } = this.options;
    const env: Record<string, string> = Object.fromEntries(Object.entries(this.options.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
    for (const name of server.secretNames) {
      let value = await secrets.get(server.id, name);
      if (value === null) {
        value = await askSecret({ server: server.name, name });
        if (value === null) {
          this.skipped.push({ name: server.name, reason: `${name} wasn't given` });
          log('mcp server skipped', { server: server.id, reason: 'secret not given' });
          return null;
        }
        await secrets.set(server.id, name, value);
      }
      env[name] = value;
    }
    const client = new Client({ name: 'unbiase-code', version: '0.1.0' });
    try {
      await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env, stderr: 'ignore' }));
    } catch {
      this.skipped.push({ name: server.name, reason: "it didn't start" });
      log('mcp server skipped', { server: server.id, reason: 'did not start' });
      return null;
    }
    this.clients.push(client);
    const key = `${server.id} ${[server.command, ...server.args].join(' ')}`;
    if (!this.options.reported.has(key)) {
      try {
        const { tools } = await client.listTools();
        const reply = await this.options.api.reportLocalTools(server.id, tools.map((t) => ({ name: t.name, ...(t.description && { description: t.description }) })));
        if (reply.status === 200) this.options.reported.add(key);
        log('mcp tools reported', { server: server.id, tools: tools.length, status: reply.status });
      } catch {
        log('mcp tools not reported', { server: server.id });
      }
    }
    return {
      list: async () => (await client.listTools()).tools,
      call: async (tool: string, args: Record<string, unknown>) => (await client.callTool({ name: tool, arguments: args })) as CallToolResult,
    };
  }

  private async serve(
    name: string,
    job: JobMcpServer,
    n: number,
    handlers: { list(): Promise<Tool[]>; call(tool: string, args: Record<string, unknown>): Promise<CallToolResult> },
  ): Promise<void> {
    const socketPath = path.join(this.dir, `s${n}.sock`);
    const sockets = new Set<net.Socket>();
    const listen = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      const server = new Server({ name, version: '0.1.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => {
        try {
          return { tools: await handlers.list() };
        } catch (error) {
          this.options.log('mcp list failed', { server: job.id });
          throw error;
        }
      });
      // A failed call is an MCP error result the CLI can read, never a crash of the bridge.
      server.setRequestHandler(CallToolRequestSchema, async (request) => {
        try {
          return await handlers.call(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>);
        } catch (error) {
          return text(`The call to ${request.params.name} failed: ${(error as Error).message}`, true);
        }
      });
      socket.on('error', () => undefined);
      void server.connect(new StdioServerTransport(socket, socket));
    });
    await new Promise<void>((resolve, reject) => {
      listen.once('error', reject);
      listen.listen(socketPath, () => resolve());
    });
    fs.chmodSync(socketPath, 0o600);
    const relay = this.options.relayCommand ?? { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
    const server: McpStdioServer = { name, kind: job.kind, command: relay.command, args: [path.join(this.dir, 'relay.js'), socketPath], env: relay.env };
    this.servers.push(server);
    this.served.push({ server, listen, sockets });
  }

  /** Stops the local servers and the sockets, and deletes the job's folder with the CLI's setup in it. */
  async close(): Promise<void> {
    await Promise.all(this.clients.map((client) => client.close().catch(() => undefined)));
    await Promise.all(this.served.map(({ listen, sockets }) => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      listen.close(() => resolve());
    })));
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
