import net from 'net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ConnectorTool } from '../store/buildStore';
import type { CredentialMap } from '../runner/secrets';
import { pinnedFetch, type PinnedOptions, type PinnedServer } from './pinned';
import { isInternalName, isLoopbackAddress, isPrivateNetworkAddress, isProxyAddress, isPublicAddress, isTranslatedPublicAddress, systemLookup } from './safeClient';

/**
 * An MCP server by its address, reached from this Mac (P-UA-41) the way the retrieval server reaches
 * one (routes/connectors.py, graph_tools/providers/mcp_tool.py): https only, the Streamable HTTP
 * transport, a time limit on every request, its headers' `{{credential.x}}` filled in from the vault
 * only as the request is made. The server's `instructions` are never read: they would be a third
 * party's text in our prompt.
 *
 * Every connection goes to a CheckedServer and to nothing but the addresses that were checked. A
 * public address needs nobody's leave but for the key that would be sent there (UA-663); one on a
 * private network, or one a proxy app on this Mac gives in place of the server's own, which the
 * cloud always refuses, needs the person's, given on this Mac (UA-801,
 * runner/mcp-bridge/addressApproval.ts); any other is refused whatever they say.
 */

/** mcp_tool.DEFAULT_TIMEOUT_SECONDS */
export const MCP_TIMEOUT_MS = 30_000;
/** The most of one answer, or of one event, an MCP server is read for; a run's record and the model get far less of it. */
export const MAX_ANSWER_BYTES = 10 * 1024 * 1024;
/** routes/connectors.py: a discovered tool's description, at most. */
export const MAX_TOOL_DESCRIPTION_CHARS = 1024;

export interface RemoteOptions extends Pick<PinnedOptions, 'ca' | 'dial' | 'userAgent'> {
  /** For the connection as a whole, for each answer to begin, and for a call. */
  timeoutMs?: number;
  /** Whoever wants the connection is gone: it isn't opened, or it is closed. */
  signal?: AbortSignal;
  /** Tests only: an address on this Mac's loopback is let through, over http too, for a fake server. */
  allowLoopbackHttp?: boolean;
  /** Every address a name has: the system's lookup, or a test's. */
  lookup?: (host: string) => Promise<string[]>;
}

/** A refusal or a failure, with the code the apps translate it by (the retrieval server's catalog). */
export class ConnectorCallError extends Error {
  constructor(readonly code: string, readonly params: Record<string, string> = {}) {
    super(code);
    this.name = 'ConnectorCallError';
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The person didn't allow a server whose name leads to a private address (UA-801). Params: `address`, its origin. */
export const ADDRESS_NOT_ALLOWED = 'CONNECTOR_ADDRESS_NOT_ALLOWED';
/** The person chose Deny for an agent's use of that server, and are not asked again for a while. Params: `address`, and `until`, in ISO 8601. */
export const ADDRESS_DENIED = 'CONNECTOR_ADDRESS_DENIED';
/** An address no connector on this Mac may use, allowed or not: the cloud's code for one that isn't public. */
export const ADDRESS_REFUSED = 'UNSAFE_REQUEST_HOST_NOT_PUBLIC';

/** The person didn't allow a connector's key to be sent to its address (UA-663). Params: `address`, its origin. */
export const KEY_NOT_ALLOWED = 'CONNECTOR_KEY_NOT_ALLOWED';
/** The person chose Deny when an agent wanted to send it there, and are not asked again for a while. Params: `address`, and `until`, in ISO 8601. */
export const KEY_DENIED = 'CONNECTOR_KEY_DENIED';

export function addressNotAllowedText(address: string): string {
  return `${address} leads to a private address and wasn't allowed on this Mac. Try again, and choose Allow in the window the Mac app opens.`;
}

export function keyNotAllowedText(address: string): string {
  return `The connector's key wasn't sent to ${address}, because that wasn't allowed on this Mac. Try again, and choose Allow in the window the Mac app opens.`;
}

/** safe_client.validate_url's scheme and host checks: the address, or why it is refused. Where it leads is checkServer's. */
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

declare const checkedBrand: unique symbol;

/** What checkServer let through: the only thing connectRemote connects to. */
export interface CheckedServer extends PinnedServer {
  readonly [checkedBrand]: true;
}

/** A server as it was found, for the person's leave. */
export interface FoundServer {
  /** Scheme, host and port. */
  origin: string;
  /** The addresses a connection would use: of a private server, its private ones. */
  addresses: readonly string[];
  /** It is on the internet, so that the connector's key is all there is to ask about. */
  isPublic?: true;
  /** The addresses are a proxy app's (isProxyAddress), so where the server really is can't be told; otherwise it is on a private network. */
  viaProxy: boolean;
  /** The name only means something inside a private network (isInternalName). */
  internalName: boolean;
}

/** Whether the person allows this on this Mac: a server at a private address, and the connector's key to be sent to any. */
export type Permit = (server: FoundServer) => Promise<boolean>;

/**
 * Where `raw` leads, looked up now. Public addresses only: `permit` has the key to decide about, and
 * without a `permit` it is let through. A name that only means something inside a network, or one
 * with any address that isn't public: `permit` decides, and the connection may use its private
 * addresses alone (Bonjour gives a link-local or loopback one beside them, which are never used).
 * Where a proxy app answered for the name, its addresses are the only ones asked about and used. No
 * private address among them, or no `permit`: refused, and nobody is asked. A proxy app answers
 * names, so its block typed as the address itself is refused too.
 */
export async function checkServer(raw: string, permit: Permit | null, options: RemoteOptions = {}): Promise<CheckedServer> {
  const url = checkServerUrl(raw, options.allowLoopbackHttp);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const checked = (addresses: readonly string[]) => ({ url, addresses: Object.freeze([...addresses]) }) as unknown as CheckedServer;
  let found: string[];
  if (net.isIP(host)) found = [host];
  else {
    try {
      found = [...new Set(await (options.lookup ?? systemLookup)(host))];
    } catch {
      throw new ConnectorCallError('UNSAFE_REQUEST_HOST_UNRESOLVED', { host });
    }
  }
  if (!found.length) throw new ConnectorCallError('UNSAFE_REQUEST_HOST_NO_ADDRESSES', { host });
  const internalName = isInternalName(host);
  const isPublic = !internalName && found.every((address) => isPublicAddress(address) || isTranslatedPublicAddress(address));
  if (isPublic || (options.allowLoopbackHttp && found.every(isLoopbackAddress))) {
    if (permit && !(await permit({ origin: url.origin, addresses: found, isPublic: true, viaProxy: false, internalName: false }))) throw new ConnectorCallError(KEY_NOT_ALLOWED, { address: url.origin });
    return checked(found);
  }
  const proxied = net.isIP(host) ? [] : found.filter(isProxyAddress);
  const viaProxy = proxied.length > 0;
  const addresses = viaProxy ? proxied : found.filter(isPrivateNetworkAddress);
  if (!addresses.length || !permit) throw new ConnectorCallError(ADDRESS_REFUSED, { host });
  if (!(await permit({ origin: url.origin, addresses, viaProxy, internalName }))) throw new ConnectorCallError(ADDRESS_NOT_ALLOWED, { address: url.origin });
  return checked(addresses);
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

/**
 * A connection to a checked server, its headers sent with every request. Every request it makes,
 * reconnections and same-origin redirects included, goes through pinnedFetch; a redirect to another
 * origin isn't followed. One deadline holds for all of connecting, the SDK's own only for the first
 * answer; `signal` closes the connection at any time, one that is still being made too.
 */
export async function connectRemote(server: CheckedServer, headers: Record<string, string>, options: RemoteOptions = {}): Promise<Client> {
  const { signal, timeoutMs = MCP_TIMEOUT_MS, ca, dial, userAgent } = options;
  signal?.throwIfAborted();
  const client = new Client({ name: 'unbiase-code', version: '0.1.0' });
  const fetch = pinnedFetch(server, { ca, dial, userAgent, answerWithinMs: timeoutMs, maxBytes: MAX_ANSWER_BYTES });
  const transport = new StreamableHTTPClientTransport(server.url, { requestInit: { headers }, redirectPolicy: 'same-origin', fetch });
  const close = () => void client.close().catch(() => undefined);
  signal?.addEventListener('abort', close, { once: true });
  client.onclose = () => signal?.removeEventListener('abort', close);
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('The server timed out.')), timeoutMs); });
    await Promise.race([client.connect(transport, { timeout: timeoutMs }), late]);
    signal?.throwIfAborted();
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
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
export async function discoverTools(server: CheckedServer, headers: Record<string, string>, options: RemoteOptions = {}): Promise<{ serverName: string; tools: ConnectorTool[] }> {
  const client = await connectRemote(server, headers, options);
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
