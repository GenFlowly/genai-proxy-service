import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { CredentialMap } from '../runner/secrets';
import type { StoredConnector } from '../store/buildStore';
import { checkOperation, type OperationRow, runOperation } from './httpTool';
import { ADDRESS_NOT_ALLOWED, addressNotAllowedText, callRemoteTool, checkServer, connectRemote, ConnectorCallError, MCP_TIMEOUT_MS, type Permit, type RemoteOptions, renderHeaders } from './mcpRemote';
import { type MessageCode, messageText, MESSAGES } from './messages';
import type { FetchDeps } from './safeClient';

export interface ConnectorCallerOptions {
  /** The connector's key, read as a call is made: empty when it needs none, null when it's gone. */
  credentials(): Promise<CredentialMap | null>;
  /** Whether an MCP server at a private address may be reached. An API's never may. */
  permit: Permit;
  remote: RemoteOptions;
  fetch: FetchDeps;
}

/**
 * The calls to one connector this Mac holds, made in the app with the key read just then: a coding
 * run's (runner/mcp-bridge/host.ts) and a Chat agent's (engine/connectorCalls.ts). An MCP server
 * keeps one connection, opened at the first call.
 */
export class ConnectorCaller {
  /** The tools as they were approved; an operation the cloud would drop is left out here too. */
  readonly tools: Tool[];
  private readonly operations: OperationRow[];
  private opening: Promise<Client> | null = null;

  constructor(private readonly connector: StoredConnector, private readonly options: ConnectorCallerOptions) {
    this.operations = connector.kind === 'openapi' ? connector.operations.map((op) => ({ ...(op as OperationRow), credentialRef: connector.credentialRef })).filter((op) => {
      try {
        checkOperation(op);
        return true;
      } catch {
        return false;
      }
    }) : [];
    const schema = (value: unknown) => (value ?? { type: 'object' }) as Tool['inputSchema'];
    this.tools = connector.kind === 'mcp'
      ? connector.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: schema(t.inputSchema) }))
      : this.operations.map(checkOperation).map((t) => ({ name: t.name, description: t.description, inputSchema: schema(t.inputSchema) }));
  }

  has(tool: string): boolean {
    return this.tools.some((t) => t.name === tool);
  }

  /** One call of one of `tools`. A connection that failed is opened again for the next one. */
  async call(tool: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    if (this.connector.kind === 'mcp') {
      try {
        return await callRemoteTool(await this.open(), tool, args, this.options.remote.timeoutMs ?? MCP_TIMEOUT_MS);
      } catch (error) {
        await this.close();
        throw error;
      }
    }
    const operation = this.operations.find((op) => op.name === tool)!;
    // runOperation answers every outcome in words for the model, a missing key included, as the cloud's HttpTool does.
    return { text: await runOperation(operation, args, await this.options.credentials(), this.options.fetch), isError: false };
  }

  async close(): Promise<void> {
    const opening = this.opening;
    this.opening = null;
    const client = await opening?.catch(() => null);
    if (client) void client.close().catch(() => undefined);
  }

  private open(): Promise<Client> {
    const { permit, remote } = this.options;
    this.opening ??= (async () => {
      const credentials = await this.options.credentials();
      if (credentials === null) throw new ConnectorCallError('MCP_NOT_CONNECTED');
      return connectRemote(await checkServer(this.connector.ref, permit, remote), renderHeaders(this.connector.headers, credentials), remote);
    })();
    return this.opening;
  }
}

/** A refused call in words, for the model; null for a code that has none. */
function refusalText(error: ConnectorCallError): string | null {
  if (error.code === ADDRESS_NOT_ALLOWED) return addressNotAllowedText(error.params.address);
  return error.code in MESSAGES ? messageText(error.code as MessageCode, error.params) : null;
}

/** Why a call of `tool` got no answer: the code for the log and the record, the words for the model. */
export function callFailure(error: unknown, label: string, tool: string): { code: string; text: string } {
  const code = error instanceof ConnectorCallError ? error.code : /timeout|timed out/i.test(String((error as Error).message)) ? 'MCP_TIMEOUT' : 'MCP_UNREACHABLE';
  if (code === 'MCP_NOT_CONNECTED') return { code, text: `${label}'s key isn't on this Mac.` };
  const refused = error instanceof ConnectorCallError ? refusalText(error) : null;
  return { code, text: `The call to ${tool} didn't go through${refused ? `: ${refused}` : ` (${code}).`}` };
}
