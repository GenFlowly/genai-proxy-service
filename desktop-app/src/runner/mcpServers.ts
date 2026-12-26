import type { ApiReply } from './api';
import type { JobMcpServer } from './job';

/** An MCP server a coding agent may be allowed to use: an MCP connector, or a local server. */
export interface McpServerOption {
  kind: 'connector' | 'local';
  id: string;
  name: string;
  /** A local server that is started with secrets. */
  hasSecrets?: boolean;
  /** Ticked when the dialog opens: a saved preference's servers, which the person confirms (UA-689). */
  ticked?: boolean;
}

export type LocalServer = Extract<JobMcpServer, { kind: 'local' }>;

/**
 * The account's MCP servers a coding agent may use, from our app: its MCP connectors (an OpenAPI
 * connector isn't an MCP server) and its local servers. A list that can't be read is left out.
 */
export function serverOptions(connectors: ApiReply, locals: ApiReply): McpServerOption[] {
  const fromConnectors = connectors.status === 200
    ? ((connectors.body as { connectors?: { id?: unknown; kind?: unknown; label?: unknown }[] } | null)?.connectors ?? [])
      .filter((c) => c.kind === 'mcp' && typeof c.id === 'string')
      .map((c) => ({ kind: 'connector' as const, id: c.id as string, name: typeof c.label === 'string' && c.label ? c.label : (c.id as string) }))
    : [];
  return [...fromConnectors, ...localServers(locals).map((s) => ({ kind: 'local' as const, id: s.id, name: s.name, ...(s.secretNames.length > 0 && { hasSecrets: true }) }))]
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The account's local servers, as a job would carry them. */
export function localServers(reply: ApiReply): LocalServer[] {
  if (reply.status !== 200) return [];
  return ((reply.body as { servers?: Partial<LocalServer>[] } | null)?.servers ?? [])
    .filter((s): s is LocalServer & Partial<LocalServer> => typeof s.id === 'string' && typeof s.name === 'string' && typeof s.command === 'string')
    .map((s) => ({ kind: 'local', id: s.id, name: s.name, command: s.command, args: s.args ?? [], secretNames: s.secretNames ?? [] }));
}

/** "connector:deepwiki" → the server, or null. */
export function parseServerKey(key: string): { kind: 'connector' | 'local'; id: string } | null {
  const [kind, ...rest] = key.split(':');
  const id = rest.join(':');
  return (kind === 'connector' || kind === 'local') && id ? { kind, id } : null;
}

export const serverKey = (server: { kind: string; id: string }): string => `${server.kind}:${server.id}`;
