import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ConnectorTool } from '../store/buildStore';
import type { CredentialMap } from '../runner/secrets';

/**
 * An MCP server by its address, reached from this Mac (P-UA-41) the way the retrieval server reaches
 * one (routes/connectors.py, graph_tools/providers/mcp_tool.py): https only, the Streamable HTTP
 * transport, a time limit on every request, its headers' `{{credential.x}}` filled in from the vault
 * only as the request is made. The server's `instructions` are never read: they would be a third
 * party's text in our prompt.
 */

/** mcp_tool.DEFAULT_TIMEOUT_SECONDS */
export const MCP_TIMEOUT_MS = 30_000;
/** routes/connectors.py: a discovered tool's description, at most. */
export const MAX_TOOL_DESCRIPTION_CHARS = 1024;

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export interface RemoteOptions {
  /** The app passes Electron's net.fetch; the global fetch otherwise. */
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Tests only: an http address on this Mac's loopback is let through, for a fake server. */
  allowLoopbackHttp?: boolean;
}

/** A refusal or a failure, with the code the apps translate it by (the retrieval server's catalog). */
export class ConnectorCallError extends Error {
  constructor(readonly code: string, readonly params: Record<string, string> = {}) {
    super(code);
    this.name = 'ConnectorCallError';
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** safe_client.validate_url's scheme and host checks: the address, or why it is refused. */
export function checkServerUrl(raw: string, allowLoopbackHttp = false): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConnectorCallError(raw.includes('://') ? 'UNSAFE_REQUEST_URL_NO_HOST' : 'UNSAFE_REQUEST_NO_SCHEME');
  }
  if (!url.hostname) throw new ConnectorCallError('UNSAFE_REQUEST_URL_NO_HOST');
  if (url.protocol === 'http:' && allowLoopbackHttp && LOOPBACK.has(url.hostname)) return url;
  if (url.protocol !== 'https:') throw new ConnectorCallError('UNSAFE_REQUEST_NOT_HTTPS', { scheme: url.protocol.replace(/:$/, '') });
  return url;
}

const PLACEHOLDER = /\{\{\s*(args|credential)\.([A-Za-z0-9_]+)\s*\}\}/g;
/** safe_client._RESERVED_HEADERS: dropped, never sent. */
const RESERVED_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'expect']);

/**
 * template.render_mapping for a connection's headers: each `{{credential.x}}` filled in from the
 * map; a header has no call arguments to read. Names are literal; a newline is refused.
 */
export function renderHeaders(templates: Record<string, string>, credentials: CredentialMap): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, template] of Object.entries(templates)) {
    if (name.includes('{{')) throw new ConnectorCallError('TEMPLATE_NAME_TEMPLATED', { name });
    const rendered = String(template ?? '').replace(PLACEHOLDER, (_match, namespace: string, key: string) => {
      if (namespace === 'args') throw new ConnectorCallError('TEMPLATE_ARGUMENT_MISSING', { name: `args.${key}` });
      if (!Object.prototype.hasOwnProperty.call(credentials, key)) throw new ConnectorCallError('TEMPLATE_CREDENTIAL_MISSING', { name: `credential.${key}` });
      return credentials[key];
    });
    if (rendered.includes('{{')) throw new ConnectorCallError('TEMPLATE_UNRESOLVED_PLACEHOLDER', { example: '{{...}}', opener: '{{' });
    if (/[\r\n]/.test(name) || /[\r\n]/.test(rendered)) throw new ConnectorCallError('UNSAFE_REQUEST_HEADER_NEWLINE', { header: name });
    if (RESERVED_HEADERS.has(name.toLowerCase())) continue;
    out[name] = rendered;
  }
  return out;
}

/** A connection to the server, its headers sent with every request; redirects to another origin aren't followed. */
export async function connectRemote(url: URL, headers: Record<string, string>, options: RemoteOptions = {}): Promise<Client> {
  const client = new Client({ name: 'unbiase-code', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers }, redirectPolicy: 'same-origin', ...(options.fetch && { fetch: options.fetch }) });
  try {
    await client.connect(transport, { timeout: options.timeoutMs ?? MCP_TIMEOUT_MS });
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
  return client;
}

/** A tool as discovery keeps it: an object schema (any other becomes an empty one), its description cut. */
function discovered(tool: { name?: unknown; description?: unknown; inputSchema?: unknown }): ConnectorTool | null {
  const name = typeof tool.name === 'string' ? tool.name : '';
  if (!name) return null;
  const schema = tool.inputSchema as Record<string, unknown> | undefined;
  const inputSchema = schema && typeof schema === 'object' && !Array.isArray(schema) && schema.type === 'object' ? schema : { type: 'object', properties: {} };
  return { name, description: (typeof tool.description === 'string' ? tool.description : '').slice(0, MAX_TOOL_DESCRIPTION_CHARS), inputSchema };
}

/** One connection, one tools/list, then close (routes/connectors._list_mcp_tools). */
export async function discoverTools(url: URL, headers: Record<string, string>, options: RemoteOptions = {}): Promise<{ serverName: string; tools: ConnectorTool[] }> {
  const client = await connectRemote(url, headers, options);
  try {
    const listed = await client.listTools(undefined, { timeout: options.timeoutMs ?? MCP_TIMEOUT_MS });
    const tools = (listed.tools ?? []).map(discovered).filter((tool): tool is ConnectorTool => tool !== null);
    return { serverName: client.getServerVersion()?.name ?? '', tools };
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** mcp_tool._flatten_content: the result's blocks as text; a block that isn't text is named, not dropped. */
export function flattenContent(content: unknown): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const block of Array.isArray(content) ? content : [content]) {
    const b = block as { text?: unknown; type?: unknown } | null;
    if (b && b.text !== undefined && b.text !== null) {
      parts.push(String(b.text));
      continue;
    }
    parts.push(`[${typeof b?.type === 'string' ? b.type : 'unknown'} content omitted]`);
  }
  return parts.filter(Boolean).join('\n');
}

/** One call on an open connection: the answer as text (the structured content when there is no text), and whether the server called it an error. */
export async function callRemoteTool(client: Client, tool: string, args: Record<string, unknown>, timeoutMs = MCP_TIMEOUT_MS): Promise<{ text: string; isError: boolean }> {
  const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs });
  let text = flattenContent(result.content);
  const isError = result.isError === true;
  if (!text && !isError && result.structuredContent) text = JSON.stringify(result.structuredContent, null, 2);
  return { text, isError };
}
