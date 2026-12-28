import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, CallToolResult, ListToolsRequestSchema, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { McpStdioServer, PermissionLevel } from '../../adapters/types';
import type { HeldConnectors } from '../../connectors/held';
import { ADDRESS_NOT_ALLOWED, ADDRESS_REFUSED, addressNotAllowedText, callRemoteTool, checkServer, connectRemote, ConnectorCallError, KEY_NOT_ALLOWED, keyNotAllowedText, MCP_TIMEOUT_MS, type Permit, renderHeaders, type RemoteOptions } from '../../connectors/mcpRemote';
import { type MessageCode, messageText, MESSAGES } from '../../connectors/messages';
import { checkOperation, OperationRow, runOperation } from '../../connectors/httpTool';
import { operationOrigins } from '../../connectors/origins';
import type { FetchDeps } from '../../connectors/safeClient';
import type { Partition, StoredConnector } from '../../store/buildStore';
import type { ApiReply } from '../api';
import type { JobMcpServer } from '../job';
import type { LogFields } from '../log';
import type { SecretStore } from '../secrets';
import { addressOf, type ConnectorAddressGate } from './addressApproval';
import type { LocalServerGate } from './localApproval';
import { connectLocal, serverEnv } from './localServer';
import type { AskedBy } from './questions';
import { isRecallTool, recallHandlers, Searcher } from './recall';

/** The runner's calls the bridge makes for a job (RunnerApi, with the runner's id). */
export interface BridgeApi {
  mcpTools(jobId: string): Promise<ApiReply>;
  mcpCall(jobId: string, call: { connector: string; tool: string; arguments: Record<string, unknown> }): Promise<ApiReply>;
  reportLocalTools(serverId: string, tools: { name: string; description?: string }[]): Promise<ApiReply>;
}

/** A permission request or an AskUserQuestion the CLI sends to the prompt tool (UA-480). */
export interface AskRequest {
  toolName: string;
  input: Record<string, unknown>;
  toolUseId?: string;
}

/** The prompt tool's answer, as Claude Code reads it: allow (with the input it should use), or deny with a reason. */
export type AskReply =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown> }
  | { behavior: 'deny'; message: string };

/**
 * Our own server among the job's, and its tools: approval_prompt is Claude Code's permission
 * prompt tool (it carries AskUserQuestion and permission requests), ask_user is what a model calls
 * itself to ask the person (Codex and OpenCode have no question tool of their own; UA-490), and,
 * while the folder's recall switch is on, search_memory and read_memory over past work (UA-477).
 */
export const APP_SERVER = 'unbiase';
export const ASK_TOOL = 'approval_prompt';
export const ASK_USER_TOOL = 'ask_user';
export const ASK_USER_DESCRIPTION = 'Asks the person running this task a question and waits for the answer: which option they want, or a detail only they know. Use it instead of guessing or ending with a question. Each question can offer options; the person may also type an answer.';
const UNANSWERED: AskReply = { behavior: 'deny', message: "The person didn't answer: the run ended." };

/**
 * Why a server is left out of a run, coded as the servers' messages are (facade/orchestrator/messages.ts):
 * the code and params for the apps to translate, the English with its params filled in as the fallback.
 */
export const LEFT_OUT_MESSAGES = {
  /** UA-233, UA-571: at this level the run's commands could read what a local server starts with, its secrets among it. */
  LOCAL_MCP_SERVER_KEY_READABLE: '{name} is left out of this run: at this level, commands could read its key.',
  /** UA-681: the person didn't allow the server's command line on this Mac. */
  LOCAL_MCP_SERVER_NOT_ALLOWED: "{name} is left out of this run: its command wasn't allowed on this Mac.",
  /** UA-803: the server's command line is longer than a dialog can show, so nobody can allow it. */
  LOCAL_MCP_SERVER_TOO_LONG: "{name} is left out of this run: its command line is too long to show, so it can't be allowed on this Mac.",
  /** UA-801: the person didn't allow the connector's server, at a private address, on this Mac. */
  CONNECTOR_LEFT_OUT_NOT_ALLOWED: "{name} is left out of this run: {address} leads to a private address and wasn't allowed on this Mac. Run it again at this Mac and choose Allow.",
  /** UA-663: the person didn't allow the connector's key to be sent to its address on this Mac. */
  CONNECTOR_LEFT_OUT_KEY_NOT_ALLOWED: "{name} is left out of this run: sending its key to {address} wasn't allowed on this Mac. Run it again at this Mac and choose Allow.",
  /** UA-801: the connector leads to an address no connector here may use, such as this Mac's own. */
  CONNECTOR_LEFT_OUT_REFUSED: '{name} is left out of this run: {address} leads to an address a connector on this Mac may not use.',
} as const;

export type LeftOutCode = keyof typeof LEFT_OUT_MESSAGES;

export function leftOutText(code: LeftOutCode, params: Record<string, string>): string {
  return LEFT_OUT_MESSAGES[code].replace(/\{(\w+)\}/g, (hole, name: string) => params[name] ?? hole);
}

/** Why a connector whose address was refused is left out, by the refusal's code. */
const LEFT_OUT_BY: Readonly<Record<string, LeftOutCode>> = {
  [ADDRESS_NOT_ALLOWED]: 'CONNECTOR_LEFT_OUT_NOT_ALLOWED', [KEY_NOT_ALLOWED]: 'CONNECTOR_LEFT_OUT_KEY_NOT_ALLOWED', [ADDRESS_REFUSED]: 'CONNECTOR_LEFT_OUT_REFUSED',
};

/** A refused call in words, for the model; null for a code that has none. */
function refusalText(error: ConnectorCallError): string | null {
  if (error.code === ADDRESS_NOT_ALLOWED) return addressNotAllowedText(error.params.address);
  if (error.code === KEY_NOT_ALLOWED) return keyNotAllowedText(error.params.address);
  return error.code in MESSAGES ? messageText(error.code as MessageCode, error.params) : null;
}

/** A server left out of the run: its name, why in a few words, and for a coded reason the message the run shows. */
export interface LeftOut {
  name: string;
  reason: string;
  message?: { code: LeftOutCode; params: Record<string, string>; text: string };
}

/** The MCP bridge's limits for a job's connector calls (McpBridgeActivity.kt), kept when this Mac makes them itself. */
export const MAX_CONNECTOR_CALLS = 200;
export const MAX_CONNECTOR_ARGUMENT_CHARS = 100_000;
export const MAX_CONNECTOR_RESULT_CHARS = 100_000;
const RECORD_ARGUMENT_CHARS = 20_000;
const RECORD_EXCERPT_CHARS = 2_000;

export interface McpHostOptions {
  runnerId: string;
  jobId: string;
  servers: JobMcpServer[];
  api: BridgeApi;
  secrets: SecretStore;
  /** Asks the person for a local server's missing secret; null when they cancel. */
  askSecret(request: { server: string; name: string; by?: AskedBy }): Promise<string | null>;
  /** Answers the CLI's questions to the person; when given, the app's server with the ask tool is served too. */
  ask?: (request: AskRequest) => Promise<AskReply>;
  /** The recall tools over past work in the job's folder (UA-477); when given, the app's server offers them. */
  recall?: RecallOptions;
  /** The local servers whose tools this Mac already reported, by id and command line. */
  reported: { has(key: string): boolean; add(key: string): void };
  /** A local server's environment before its secrets: PATH and the system basics (SERVER_ENV); nothing else is passed on. */
  env: NodeJS.ProcessEnv;
  /** Whether each local server's command line may start here: the person's approval on this Mac (UA-681). */
  gate: Pick<LocalServerGate, 'allow'>;
  /** Aborts when the job ends, so a dialog the host waits on closes. */
  signal?: AbortSignal;
  /** Whose run it is, for the dialogs. */
  by?: AskedBy;
  log(event: string, fields?: LogFields): void;
  /** Where the job's folder goes; the system's temporary folder by default. */
  tempDir?: string;
  /** What the CLI starts to reach a server's socket, before the socket's path; RELAY by default. */
  relayCommand?: { command: string; args: string[] };
  /**
   * The run's level and the levels at which its commands can read what another program was started
   * with (the adapter's serverSecretsReadableAt, UA-233): at those, a local server with secrets isn't started.
   */
  level?: PermissionLevel;
  secretsReadableAt?: readonly PermissionLevel[];
  /**
   * The connectors this Mac holds, in the job's partition (P-UA-41, UA-570): one it holds is served by
   * the host itself, its key read from the vault as each call is made; any other goes through our server.
   */
  connectors?: HostConnectors;
  /** Keeps a call the host made to a connector itself, in the job's record (mcpCalls). */
  recordCall?: (record: Record<string, unknown>) => void;
}

export interface HostConnectors {
  held: HeldConnectors;
  partition: Partition;
  remote?: RemoteOptions;
  /** Whether an MCP connector may reach a server at a private address: the person's approval on this Mac (UA-801). Without it none may. */
  addressGate: Pick<ConnectorAddressGate, 'allow'>;
  /** How an OpenAPI connector's operation is sent (connectors/httpTool.ts); without it, such a connector is left out. */
  fetch?: FetchDeps;
}

/** What the recall tools search for a job: the app's searcher, scoped to the job's workspace record and the global notes. */
export interface RecallOptions {
  searcher: Searcher;
  workspaceId: string;
}

/**
 * The relay the CLI starts for each server: it pipes the CLI's MCP messages to the host's socket
 * for that server, and back, and exits when either side closes. It is macOS's own netcat, which
 * every Mac has: the packaged app can't run as Node (its RunAsNode fuse is off, scripts/package.js),
 * so a script of our own would need a runtime the CLI's Mac may not have.
 */
export const RELAY = { command: '/usr/bin/nc', args: ['-U'] };

/** The folders of this runner's jobs start with this, so a crash's leftovers can be found. */
export function runFolderPrefix(runnerId: string): string {
  return `unbiase-mcp-${runnerId.slice(0, 8)}-`;
}

/** Deletes what a crashed run left: its temporary MCP setup and sockets. */
export function sweepRunFolders(runnerId: string, tempDir = os.tmpdir()): number {
  let swept = 0;
  for (const name of fs.readdirSync(tempDir)) {
    if (!name.startsWith(runFolderPrefix(runnerId))) continue;
    fs.rmSync(path.join(tempDir, name), { recursive: true, force: true });
    swept++;
  }
  return swept;
}

/** A server's name as the CLI sees it (mcp__<name>__<tool>): letters, digits and dashes, unique in the job. */
export function serverNames(servers: JobMcpServer[]): string[] {
  const taken = new Set<string>([APP_SERVER]);
  return servers.map((server) => {
    const base = (server.name || server.id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'server';
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    taken.add(name);
    return name;
  });
}

/** The person's answers, for a model that asked with ask_user; or why there are none. */
export function answersText(reply: AskReply): string {
  if (reply.behavior === 'deny') return `The person didn't answer: ${reply.message}`;
  const answers = (reply.updatedInput?.answers ?? {}) as Record<string, unknown>;
  const lines = Object.entries(answers).map(([question, answer]) => `"${question}" = "${String(answer)}"`);
  return lines.length ? `The person answered: ${lines.join('; ')}.` : 'The person answered nothing.';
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
 * folder and a line in the CLI's MCP setup that starts RELAY to it.
 *
 * - A connector this Mac holds (the store has it, the vault its key or it needs none) is called by
 *   the host itself: its approved tools are listed, and each call is made from the app with the key,
 *   which never goes into the CLI's setup, command line or environment (UA-570).
 * - Any other connector's tools are listed and called through our server (the MCP bridge), so its
 *   key and address never reach this Mac.
 * - A local server is started here once the person allowed its exact command line on this Mac
 *   (localApproval.ts, UA-681), with the secrets kept for it (secrets.ts) in its own environment
 *   only, and the CLI's calls go to it. At a level whose commands can read another program's
 *   environment, one with secrets is left out instead (UA-571).
 */
export class McpHost {
  readonly servers: McpStdioServer[] = [];
  /** Servers left out of the run: a local one's secret wasn't given, it didn't start or its key would be readable; a connector this Mac can't call. */
  readonly skipped: LeftOut[] = [];
  private readonly served: Served[] = [];
  private readonly clients: Client[] = [];
  /** Aborted as the host closes: a connection to a connector that is open, or still being made, ends, and a question about one closes. */
  private readonly closing = new AbortController();
  /** The calls this run made to the connectors it holds, for the bridge's limit. */
  private connectorCalls = 0;
  /** Questions waiting on the person; closing answers them with a refusal. */
  private readonly pendingAsks = new Set<(reply: AskReply) => void>();
  private connectorTools?: Promise<{ connector: string; name: string; description?: string; inputSchema?: Tool['inputSchema'] }[]>;

  private constructor(readonly dir: string, private readonly options: McpHostOptions) {}

  static async start(options: McpHostOptions): Promise<McpHost> {
    const dir = fs.mkdtempSync(path.join(options.tempDir ?? os.tmpdir(), runFolderPrefix(options.runnerId)));
    fs.chmodSync(dir, 0o700);
    const host = new McpHost(dir, options);
    try {
      if (options.ask || options.recall) await host.serve(APP_SERVER, { kind: 'app', id: APP_SERVER }, 0, host.appServer(options.ask, options.recall));
      const names = serverNames(options.servers);
      for (const [i, server] of options.servers.entries()) {
        const held = server.kind === 'connector' ? options.connectors?.held.held(options.connectors.partition, server.id) ?? null : null;
        if (held) {
          const handlers = await host.heldConnector(names[i], held);
          // Its calls aren't our server's to record: the CLI's adapter reports them, as it does a local server's.
          if (handlers) await host.serve(names[i], { kind: 'local', id: server.id }, i + 1, handlers);
          continue;
        }
        const handlers = server.kind === 'connector' ? host.connector(server) : await host.local(server);
        if (handlers) await host.serve(names[i], server, i + 1, handlers);
      }
    } catch (error) {
      await host.close();
      throw error;
    }
    return host;
  }

  /** Where the CLI's questions go: the ask tool, whose reply is the prompt tool's JSON answer. */
  ask?: { server: string; tool: string };

  /**
   * The app's own server: approval_prompt puts Claude Code's request to the person and returns the
   * prompt tool's JSON; ask_user puts a model's own questions to them and returns the answers in
   * words; search_memory and read_memory answer from past work in the folder while recall is on.
   */
  private appServer(ask: ((request: AskRequest) => Promise<AskReply>) | undefined, recall: RecallOptions | undefined) {
    const recalls = recall ? recallHandlers(recall.searcher, recall.workspaceId) : null;
    if (ask) this.ask = { server: APP_SERVER, tool: ASK_TOOL };
    const promptTool: Tool = {
      name: ASK_TOOL,
      description: "Claude Code's permission prompt tool: it carries AskUserQuestion and permission requests to the person and answers in the prompt tool's JSON. To ask the person something yourself, call ask_user.",
      inputSchema: {
        type: 'object',
        properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
        required: ['tool_name', 'input'],
      },
    };
    const askUserTool: Tool = {
      name: ASK_USER_TOOL,
      description: ASK_USER_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                question: { type: 'string', description: 'The question, as a full sentence.' },
                header: { type: 'string', description: 'A short label for it, up to 12 characters.' },
                options: {
                  type: 'array',
                  items: { type: 'object', properties: { label: { type: 'string' }, description: { type: 'string' } }, required: ['label'] },
                },
                multiSelect: { type: 'boolean', description: 'Whether the person may pick several options.' },
              },
              required: ['question'],
            },
          },
        },
        required: ['questions'],
      },
    };
    const put = async (request: AskRequest): Promise<AskReply> => {
      if (!ask) return UNANSWERED;
      let closed: (reply: AskReply) => void = () => undefined;
      const ended = new Promise<AskReply>((resolve) => (closed = resolve));
      this.pendingAsks.add(closed);
      try {
        return await Promise.race([ask(request).catch((): AskReply => UNANSWERED), ended]);
      } finally {
        this.pendingAsks.delete(closed);
      }
    };
    return {
      list: async () => [...(ask ? [askUserTool, promptTool] : []), ...(recalls ? recalls.list() : [])],
      call: async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
        if (recalls && isRecallTool(name)) return recalls.call(name, args);
        if (!ask) return text(`No tool named ${name}.`, true);
        if (name === ASK_TOOL) {
          const reply = await put({
            toolName: String(args.tool_name ?? ''),
            input: args.input && typeof args.input === 'object' ? (args.input as Record<string, unknown>) : {},
            ...(typeof args.tool_use_id === 'string' && { toolUseId: args.tool_use_id }),
          });
          return text(JSON.stringify(reply));
        }
        if (name === ASK_USER_TOOL) {
          const questions = Array.isArray(args.questions) ? args.questions.filter((q) => q && typeof q === 'object' && typeof (q as { question?: unknown }).question === 'string') : [];
          if (!questions.length) return text('ask_user needs at least one question: {"questions":[{"question":"…"}]}.', true);
          const reply = await put({ toolName: 'AskUserQuestion', input: { questions }, toolUseId: `ask_${Date.now().toString(36)}` });
          return text(answersText(reply));
        }
        return text(`No tool named ${name}.`, true);
      },
    };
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

  /**
   * A connector this Mac holds, served from the app: its approved tools listed as they were approved,
   * each call made here with the key read from the vault just then, and kept in the job's record. An
   * MCP connector keeps one connection for the run, opened at the first call. One that leads to a
   * private address, or whose key was never allowed to go to its address, is put to the person before
   * the run starts, as a local server is, and is left out when they don't allow it; each connection is
   * checked again, an API connector's call at the origin it really goes to, and the same question is
   * asked at most once a run while the key stays the same.
   */
  private async heldConnector(name: string, connector: StoredConnector) {
    const { held, fetch, addressGate, partition } = this.options.connectors!;
    const remote: RemoteOptions = { ...this.options.connectors!.remote, signal: this.closing.signal };
    const ended = this.options.signal ? AbortSignal.any([this.options.signal, this.closing.signal]) : this.closing.signal;
    const { log } = this.options;
    if (connector.kind === 'openapi' && !fetch) {
      this.skipped.push({ name: connector.label, reason: "this Mac app can't call it yet" });
      log('mcp server skipped', { server: connector.id, reason: 'no operation runner' });
      return null;
    }
    const answers = new Map<string, Promise<boolean>>();
    const permit: Permit = (server) => {
      const question = JSON.stringify([server.origin, server.isPublic === true, server.viaProxy, held.keyRevision(connector)]);
      const answer = answers.get(question)
        ?? addressGate.allow({ ...server, partition, connectorId: connector.id, name: connector.label, credentialRef: connector.credentialRef }, 'run', { signal: ended, by: this.options.by });
      answers.set(question, answer);
      return answer;
    };
    const refused = await this.refusedConnector(connector, permit, remote);
    if (refused) {
      const { code, address } = refused;
      const params = { name: connector.label, address };
      const what = code === 'CONNECTOR_LEFT_OUT_KEY_NOT_ALLOWED' ? 'key' : 'address';
      this.skipped.push({ name: connector.label, reason: what === 'key' ? "its key wasn't allowed to go to its address on this Mac" : "its address wasn't allowed on this Mac", message: { code, params, text: leftOutText(code, params) } });
      log('mcp server skipped', { server: connector.id, reason: `${what} not allowed on this Mac` });
      return null;
    }
    const timeoutMs = remote.timeoutMs ?? MCP_TIMEOUT_MS;
    // The operations the cloud would offer: one it would drop is left out here too.
    const operations = connector.kind === 'openapi' ? connector.operations.filter((op): op is OperationRow => {
      try {
        checkOperation({ ...(op as OperationRow), credentialRef: connector.credentialRef });
        return true;
      } catch {
        return false;
      }
    }).map((op) => ({ ...op, credentialRef: connector.credentialRef })) : [];
    let opening: Promise<Client> | null = null;
    const open = (): Promise<Client> => {
      opening ??= (async () => {
        const key = await held.key(connector);
        if (key === null) throw new ConnectorCallError('MCP_NOT_CONNECTED');
        const server = await checkServer(connector.ref, permit, remote);
        if (!key.unchanged()) throw new ConnectorCallError('MCP_NOT_CONNECTED');
        return connectRemote(server, renderHeaders(connector.headers, key.credentials), remote);
      })().catch((error: unknown) => {
        opening = null;
        throw error;
      });
      return opening;
    };
    const send = async (tool: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> => {
      if (connector.kind === 'mcp') {
        try {
          return await callRemoteTool(await open(), tool, args, timeoutMs);
        } catch (error) {
          // A connection that failed once is opened again for the next call.
          const client = await opening?.catch(() => null);
          if (client) void client.close().catch(() => undefined);
          opening = null;
          throw error;
        }
      }
      const operation = operations.find((op) => op.name === tool)!;
      const key = await held.key(connector);
      const mayGo = async (origin: string): Promise<void> => {
        if (!(await permit({ origin, addresses: [], isPublic: true, viaProxy: false, internalName: false }))) throw new ConnectorCallError(KEY_NOT_ALLOWED, { address: origin });
        if (key && !key.unchanged()) throw new ConnectorCallError('MCP_NOT_CONNECTED');
      };
      // runOperation answers every other outcome in words for the model, a missing key included, as the cloud's HttpTool does.
      return { text: await runOperation(operation, args, key && key.credentials, { ...fetch!, permit: mayGo }), isError: false };
    };
    const offered = (): Tool[] => connector.kind === 'mcp'
      ? connector.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: (t.inputSchema ?? { type: 'object' }) as Tool['inputSchema'] }))
      : operations.map((op) => {
        const tool = checkOperation(op);
        return { name: tool.name, description: tool.description, inputSchema: (tool.inputSchema ?? { type: 'object' }) as Tool['inputSchema'] };
      });
    return {
      list: async (): Promise<Tool[]> => offered(),
      call: async (tool: string, args: Record<string, unknown>): Promise<CallToolResult> => {
        const argumentsText = JSON.stringify(args);
        const record: Record<string, unknown> = {
          at: new Date().toISOString(), connector: connector.id, server: name, tool,
          arguments: argumentsText.slice(0, RECORD_ARGUMENT_CHARS), ...(argumentsText.length > RECORD_ARGUMENT_CHARS && { argumentsChars: argumentsText.length }),
        };
        const refuse = (code: string, said: string): CallToolResult => {
          this.options.recordCall?.({ ...record, status: 'refused', durationMs: 0, code });
          return text(said, true);
        };
        if (!offered().some((t) => t.name === tool)) return refuse('CODING_MCP_TOOL_NOT_FOUND', `No tool named ${tool}.`);
        if (argumentsText.length > MAX_CONNECTOR_ARGUMENT_CHARS) return refuse('CODING_MCP_ARGUMENTS_TOO_LARGE', `The arguments to ${tool} are over ${MAX_CONNECTOR_ARGUMENT_CHARS} characters.`);
        if (this.connectorCalls >= MAX_CONNECTOR_CALLS) return refuse('CODING_MCP_CALL_LIMIT', `This run has made its ${MAX_CONNECTOR_CALLS} connector calls.`);
        this.connectorCalls++;
        const started = Date.now();
        try {
          const answer = await send(tool, args);
          const chars = answer.text.length;
          this.options.recordCall?.({ ...record, status: 'used', durationMs: Date.now() - started, excerpt: answer.text.slice(0, RECORD_EXCERPT_CHARS), resultChars: chars, isError: answer.isError });
          log('connector called', { server: connector.id, ok: !answer.isError, ms: Date.now() - started });
          const shown = chars > MAX_CONNECTOR_RESULT_CHARS ? `${answer.text.slice(0, MAX_CONNECTOR_RESULT_CHARS)}\n\n[Cut at ${MAX_CONNECTOR_RESULT_CHARS} of ${chars} characters.]` : answer.text;
          return text(shown || 'The call succeeded but returned no content.', answer.isError);
        } catch (error) {
          const code = error instanceof ConnectorCallError ? error.code : /timeout|timed out/i.test(String((error as Error).message)) ? 'MCP_TIMEOUT' : 'MCP_UNREACHABLE';
          this.options.recordCall?.({ ...record, status: 'failed', durationMs: Date.now() - started, code });
          log('connector call failed', { server: connector.id, code });
          return text(code === 'MCP_NOT_CONNECTED' ? `${connector.label}'s key isn't on this Mac.` : `The call to ${tool} didn't go through${error instanceof ConnectorCallError && refusalText(error) ? `: ${refusalText(error)}` : ` (${code}).`}`, true);
        }
      },
    };
  }

  /**
   * Whether the connector is left out, asked before the run starts, when a coding agent doesn't wait
   * for the answer yet: an MCP server that may not be reached or get the key, or an API connector none
   * of whose addresses may get it. Any other failure is said when a call is made: the server may be
   * back by then.
   */
  private async refusedConnector(connector: StoredConnector, permit: Permit, remote: RemoteOptions): Promise<{ code: LeftOutCode; address: string } | null> {
    const refusalOf = async (address: string, leave: Permit, options: RemoteOptions): Promise<LeftOutCode | null> => {
      const error: unknown = await checkServer(address, leave, options).then(() => null, (e: unknown) => e);
      return (error instanceof ConnectorCallError && LEFT_OUT_BY[error.code]) || null;
    };
    if (connector.kind === 'mcp') {
      const code = await refusalOf(connector.ref, permit, remote);
      return code && { code, address: addressOf(connector)?.origin ?? connector.ref };
    }
    if (!connector.credentialRef) return null;
    // No API connector reaches a private address, so nobody is asked about one.
    const onlyPublic: Permit = async (server) => (server.isPublic ? permit(server) : true);
    const { fetch } = this.options.connectors!;
    const origins = operationOrigins(connector.operations);
    const codes: (LeftOutCode | null)[] = [];
    for (const origin of origins) codes.push(await refusalOf(origin, onlyPublic, { ...remote, lookup: fetch?.lookup ?? remote.lookup }));
    return origins.length && codes.every((code) => code === 'CONNECTOR_LEFT_OUT_KEY_NOT_ALLOWED') ? { code: 'CONNECTOR_LEFT_OUT_KEY_NOT_ALLOWED', address: origins[0] } : null;
  }

  /**
   * Starts the local server with its secrets once the person allowed its command line on this Mac,
   * and reports its tools the first time; one with secrets its commands could read, or one not
   * allowed, is left out.
   */
  private async local(server: Extract<JobMcpServer, { kind: 'local' }>) {
    const { secrets, askSecret, log, level, secretsReadableAt } = this.options;
    if (server.secretNames.length && level && secretsReadableAt?.includes(level)) {
      const params = { name: server.name };
      this.skipped.push({ name: server.name, reason: 'at this level, commands could read its key', message: { code: 'LOCAL_MCP_SERVER_KEY_READABLE', params, text: leftOutText('LOCAL_MCP_SERVER_KEY_READABLE', params) } });
      log('mcp server skipped', { server: server.id, reason: 'secrets readable at this level', level });
      return null;
    }
    let tooLong = false;
    const approved = await this.options.gate.allow(server, 'run', { signal: this.options.signal, by: this.options.by, refused: ({ why }) => { tooLong = why === 'too long'; } });
    if (!approved) {
      const params = { name: server.name };
      const code = tooLong ? 'LOCAL_MCP_SERVER_TOO_LONG' : 'LOCAL_MCP_SERVER_NOT_ALLOWED';
      this.skipped.push({ name: server.name, reason: "its command wasn't allowed on this Mac", message: { code, params, text: leftOutText(code, params) } });
      log('mcp server skipped', { server: server.id, reason: tooLong ? 'too long to show' : 'not allowed on this Mac' });
      return null;
    }
    const env = serverEnv(this.options.env);
    for (const name of server.secretNames) {
      let value = await secrets.get(server.id, name);
      if (value === null) {
        value = await askSecret({ server: server.name, name, ...(this.options.by && { by: this.options.by }) });
        if (value === null) {
          this.skipped.push({ name: server.name, reason: `${name} wasn't given` });
          log('mcp server skipped', { server: server.id, reason: 'secret not given' });
          return null;
        }
        await secrets.set(server.id, name, value);
      }
      env[name] = value;
    }
    let client: Client;
    try {
      client = await connectLocal(approved, env);
    } catch {
      this.skipped.push({ name: server.name, reason: "it didn't start" });
      log('mcp server skipped', { server: server.id, reason: 'did not start' });
      return null;
    }
    this.clients.push(client);
    const key = `${server.id} ${[approved.server.command, ...approved.server.args].join(' ')}`;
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
    job: { kind: McpStdioServer['kind']; id: string },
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
    const relay = this.options.relayCommand ?? RELAY;
    const server: McpStdioServer = { name, kind: job.kind, command: relay.command, args: [...relay.args, socketPath] };
    this.servers.push(server);
    this.served.push({ server, listen, sockets });
  }

  /** Stops the local servers and the sockets, and deletes the job's folder with the CLI's setup in it. */
  async close(): Promise<void> {
    this.closing.abort();
    // A question still waiting is refused, and the refusal reaches the CLI before its socket goes.
    if (this.pendingAsks.size) {
      for (const answer of this.pendingAsks) answer(UNANSWERED);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await Promise.all(this.clients.map((client) => client.close().catch(() => undefined)));
    await Promise.all(this.served.map(({ listen, sockets }) => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      listen.close(() => resolve());
    })));
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
