import { labelFor } from './openapi';

/**
 * A connector's id as the cloud derives it (ConnectorsService.kt), so one made on this Mac looks like
 * one made in the cloud: an MCP server's id is a tool name from its label (an OpenAPI spec's is
 * openapi.slugFor of its address).
 */

/** The tool name regex the cloud's validator enforces. */
export const CONNECTOR_NAME = /^[a-z][a-z0-9_]{2,63}$/;

/** ConnectorsService.toolNameFrom: a model-facing name from the label, else the host, else a generic one. */
export function connectorNameFrom(label: string, serverUrl: string): string {
  for (const candidate of [label, labelFor(serverUrl), 'mcp server']) {
    const cleaned = candidate.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `mcp_${cleaned}`;
    const name = prefixed.replace(/^_+|_+$/g, '').slice(0, 64);
    if (CONNECTOR_NAME.test(name)) return name;
  }
  return 'mcp_server';
}

/**
 * ConnectorsService.availableName: the derived id, or the first free variant of it. The same address
 * connecting again keeps its id (a reconnect replaces it); another one gets a suffix. Null when even
 * the variants are taken.
 */
export function availableId(derived: string, ref: string, refOf: (id: string) => string | null, separator: '_' | '-'): string | null {
  const free = (id: string) => {
    const taken = refOf(id);
    return taken === null || taken.trim() === ref.trim();
  };
  if (free(derived)) return derived;
  for (let suffix = 2; suffix <= 99; suffix++) {
    const candidate = `${derived.slice(0, 60)}${separator}${suffix}`;
    if (separator === '_' && !CONNECTOR_NAME.test(candidate)) continue;
    if (free(candidate)) return candidate;
  }
  return null;
}
