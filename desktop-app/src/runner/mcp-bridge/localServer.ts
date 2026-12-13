import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ApiReply } from '../api';
import type { LocalServer } from '../mcpServers';
import type { SecretStore } from '../secrets';

/** Starts a local MCP server over stdio with this environment, and connects to it. Throws if it doesn't start. */
export async function connectLocal(server: LocalServer, env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: 'unbiase-code', version: '0.1.0' });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env, stderr: 'ignore' }));
  return client;
}

/** PATH and the system basics, the environment a local server starts from before its secrets. */
export function baseEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

export type TestOutcome = { tools: string[]; reported: boolean } | { error: string };

/**
 * Preferences' Test: starts the server with its secrets from the Keychain, lists its tools,
 * reports them to our app (Settings → Connectors shows them), and stops it. A missing secret is
 * said, never filled in.
 */
export async function testLocalServer(
  server: LocalServer,
  options: { secrets: SecretStore; env: NodeJS.ProcessEnv; report(serverId: string, tools: { name: string; description?: string }[]): Promise<ApiReply> },
): Promise<TestOutcome> {
  const env = baseEnv(options.env);
  for (const name of server.secretNames) {
    const value = await options.secrets.get(server.id, name);
    if (value === null) return { error: `${name} isn't in the Keychain yet. Set it first.` };
    env[name] = value;
  }
  let client: Client;
  try {
    client = await connectLocal(server, env);
  } catch (error) {
    return { error: `It didn't start: ${(error as Error).message}` };
  }
  try {
    const { tools } = await client.listTools();
    const reply = await options.report(server.id, tools.map((t) => ({ name: t.name, ...(t.description && { description: t.description }) })))
      .catch((): ApiReply => ({ status: 0, body: null }));
    return { tools: tools.map((t) => t.name), reported: reply.status === 200 };
  } catch (error) {
    return { error: `It started, but its tools couldn't be listed: ${(error as Error).message}` };
  } finally {
    await client.close().catch(() => undefined);
  }
}
