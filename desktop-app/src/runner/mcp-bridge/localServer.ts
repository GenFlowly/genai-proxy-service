import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ApiReply, ReportedTool } from '../api';
import type { LocalServer } from '../mcpServers';
import type { SecretStore } from '../secrets';
import type { ApprovedServer, LocalServerGate } from './localApproval';

/** What a local server gets from the system: the login shell's PATH and the basics, nothing of the app's own. */
export const SERVER_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG'] as const;

/** The environment a local server starts from, before its secrets: SERVER_ENV, as `source` has them. */
export function serverEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of SERVER_ENV) {
    const value = source[name];
    if (typeof value === 'string') env[name] = value;
  }
  return env;
}

/** Of `env`, what the server is started with: SERVER_ENV and its own declared secrets. */
export function startEnv(server: Pick<LocalServer, 'secretNames'>, env: Record<string, string>): Record<string, string> {
  const allowed = new Set<string>([...SERVER_ENV, ...server.secretNames]);
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => allowed.has(name) && typeof value === 'string'));
}

/**
 * Starts the definition the person allowed (localApproval.ts) over stdio, with SERVER_ENV and its
 * secrets only, and connects to it. Throws if it doesn't start.
 */
export async function connectLocal(approved: ApprovedServer, env: Record<string, string>): Promise<Client> {
  const { server } = approved;
  const client = new Client({ name: 'unbiase-code', version: '0.1.0' });
  await client.connect(new StdioClientTransport({ command: server.command, args: [...server.args], env: startEnv(server, env), stderr: 'ignore' })); // nosemgrep: electron-spawn-from-payload -- the gate's own sink: an ApprovedServer exists only after the person allowed this exact command line on this Mac (UA-681)
  return client;
}

/** A tool as its server lists it, for the item layer: an agent that calls it needs its arguments. */
export function reportedTool({ name, description, inputSchema }: ReportedTool): ReportedTool {
  return { name, ...(description && { description }), ...(inputSchema && { inputSchema }) };
}

export type TestOutcome = { tools: string[]; reported: boolean } | { error: string };

/** What Settings' Test says when the person didn't allow the server's command on this Mac. */
export const TEST_NOT_ALLOWED = "It wasn't allowed to start on this Mac.";
export const TEST_TOO_LONG = "Its command line is too long to show, so it can't be allowed on this Mac.";

/**
 * Settings' Test: starts the server with the secrets kept for it, once the person allowed its
 * command line here, lists its tools, reports them to our app (Settings → Connectors shows them),
 * and stops it. A missing secret is said, never filled in.
 */
export async function testLocalServer(
  server: LocalServer,
  options: {
    secrets: SecretStore;
    env: NodeJS.ProcessEnv;
    gate: Pick<LocalServerGate, 'allow'>;
    report(serverId: string, tools: ReportedTool[]): Promise<ApiReply>;
  },
): Promise<TestOutcome> {
  const env = serverEnv(options.env);
  for (const name of server.secretNames) {
    const value = await options.secrets.get(server.id, name);
    if (value === null) return { error: `${name} isn't set yet. Set it first.` };
    env[name] = value;
  }
  let said = TEST_NOT_ALLOWED;
  const approved = await options.gate.allow(server, 'test', { refused: ({ why }) => { if (why === 'too long') said = TEST_TOO_LONG; } });
  if (!approved) return { error: said };
  let client: Client;
  try {
    client = await connectLocal(approved, env);
  } catch (error) {
    return { error: `It didn't start: ${(error as Error).message}` };
  }
  try {
    const { tools } = await client.listTools();
    const reply = await options.report(server.id, tools.map(reportedTool))
      .catch((): ApiReply => ({ status: 0, body: null }));
    return { tools: tools.map((t) => t.name), reported: reply.status === 200 };
  } catch (error) {
    return { error: `It started, but its tools couldn't be listed: ${(error as Error).message}` };
  } finally {
    await client.close().catch(() => undefined);
  }
}
