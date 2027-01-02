import crypto from 'crypto';
import { ktTrim } from '../../src/connectors/keys';

/*
 * What the proxy's ConnectorsService does with a connector's name and an import, for the fake sync
 * server (fakeSyncServer.ts) and the tests that seed its rows: the ids it derives, the label it shows
 * and the rows an import saves. The engine on the Mac derives the same (items/connectors.py, whose
 * tests hold them).
 */

/** A refusal of the proxy's, by its code. */
export class ProxyRefusal extends Error {
  constructor(readonly code: string, readonly params: Record<string, string> = {}) {
    super(code);
  }
}

/** The tool name regex the proxy's validator enforces. */
const CONNECTOR_NAME = /^[a-z][a-z0-9_]{2,63}$/;
/** ConnectorsService's cap on one import. */
const MAX_IMPORTED_OPERATIONS = 20;

/** ConnectorsService.labelFor: the URL's host, for a label a person reads. */
export function labelFor(ref: string): string {
  const trimmed = ktTrim(ref);
  const at = trimmed.indexOf('://');
  const afterScheme = at >= 0 ? trimmed.slice(at + 3) : trimmed;
  const authority = afterScheme.split('/')[0];
  const host = authority.slice(authority.indexOf('@') + 1).split(':')[0];
  return host.startsWith('www.') ? host.slice(4) : host;
}

/** ConnectorsService.slugFor: a readable slug of the URL plus a short digest of all of it. */
export function slugFor(ref: string): string {
  const trimmed = ktTrim(ref);
  const at = trimmed.indexOf('://');
  const withoutScheme = at >= 0 ? trimmed.slice(at + 3) : trimmed;
  const readable = withoutScheme.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/^-+|-+$/g, '');
  const digest = crypto.createHash('sha256').update(trimmed, 'utf8').digest().subarray(0, 4).toString('hex');
  return readable ? `${readable}-${digest}` : `spec-${digest}`;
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

const jsonText = (value: unknown) => (value === null || value === undefined ? '' : JSON.stringify(value));

/** The rows the proxy's import saves for the ticked operations: all or none, the names unique. */
export function importOperations(specUrl: string, credentialRef: string, operations: readonly Record<string, unknown>[]) {
  const ref = ktTrim(specUrl);
  if (!ref) throw new ProxyRefusal('CONNECTOR_IMPORT_SPEC_URL_MISSING');
  if (!operations.length) throw new ProxyRefusal('CONNECTOR_IMPORT_NOTHING_SELECTED');
  if (operations.length > MAX_IMPORTED_OPERATIONS) throw new ProxyRefusal('CONNECTOR_IMPORT_TOO_MANY_OPERATIONS', { count: String(operations.length), max: String(MAX_IMPORTED_OPERATIONS) });
  const names = operations.map((op) => ktTrim(String(op.name ?? '')));
  const duplicates = [...new Set(names.filter((name, i) => names.indexOf(name) !== i))].sort();
  if (duplicates.length) throw new ProxyRefusal('CONNECTOR_IMPORT_DUPLICATE_NAMES', { names: duplicates.join(', ') });
  const credential = ktTrim(credentialRef);
  const rows = operations.map((op, i) => ({
    name: names[i], description: ktTrim(String(op.description ?? '')), parameters: jsonText(op.parameters), provider: 'http', request: jsonText(op.request),
    credentialRef: credential, responseTransform: jsonText(op.responseTransform), discoveredTools: '', status: 'draft', origin: 'openapi', originRef: ref, lastDryRunAt: '',
  }));
  return { connectorId: slugFor(ref), label: ktTrim(labelFor(ref)) ? labelFor(ref) : ref, ref, credentialRef: credential, rows };
}
