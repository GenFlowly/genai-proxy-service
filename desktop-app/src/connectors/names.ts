import crypto from 'crypto';

/**
 * A connector's id and label as the cloud derives them (ConnectorsService.kt), so one made on this
 * Mac looks like one made in the cloud: an MCP server's id is a tool name from its label, an OpenAPI
 * spec's a slug of its address with a digest.
 */

/** The tool name regex the cloud's validator enforces. */
export const CONNECTOR_NAME = /^[a-z][a-z0-9_]{2,63}$/;

/** ConnectorsService.labelFor: the host of an address, for a label a person can read. */
export function labelFor(ref: string): string {
  const trimmed = ref.trim();
  const at = trimmed.indexOf('://');
  const afterScheme = at >= 0 ? trimmed.slice(at + 3) : trimmed;
  const authority = afterScheme.split('/')[0];
  const host = authority.slice(authority.indexOf('@') + 1).split(':')[0];
  return host.replace(/^www\./, '');
}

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

/** ConnectorsService.slugFor: a readable slug of the spec's address plus a short digest of it, the same every time. */
export function specSlugFor(ref: string): string {
  const trimmed = ref.trim();
  const at = trimmed.indexOf('://');
  const withoutScheme = at >= 0 ? trimmed.slice(at + 3) : trimmed;
  const readable = withoutScheme.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/^-+|-+$/g, '');
  const digest = crypto.createHash('sha256').update(trimmed, 'utf8').digest().subarray(0, 4).toString('hex');
  return readable ? `${readable}-${digest}` : `spec-${digest}`;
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
