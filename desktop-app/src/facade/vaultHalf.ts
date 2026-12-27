import type { Device } from '../connectors/device';
import { BUILT_IN_TOOL_TYPES } from '../connectors/held';
import type { ConnectorAddressGate } from '../runner/mcp-bridge/addressApproval';
import type { ConnectorKeys, SecretStore } from '../runner/secrets';
import { json, message } from './respond';
import type { FacadeRequest } from './types';

/** What Electron holds of a relayed connector call (UA-613, P-UA-41): the vault's connector keys, the Mac-run servers' secrets, this Mac. */
export interface VaultHalfDeps {
  keys: Pick<ConnectorKeys, 'set' | 'delete' | 'has'>;
  localSecrets: Pick<SecretStore, 'has'>;
  device: Device;
  /** Forgets a removed local server's "Always allow" on this Mac (UA-681); a failed removal only means it is asked about again. */
  forgetApproval?: (serverId: string) => void;
  /** The private addresses connectors may reach from this Mac (UA-801): an added connector gets what was allowed while adding it, a removed one's is forgotten. */
  addressGate?: Pick<ConnectorAddressGate, 'connected' | 'forget'>;
  log?: (event: string, fields: Record<string, string | number | boolean>) => void;
}

/** A removal of one connector or Mac-run server, by its id. */
const REMOVAL = /^\/v1\/(?:connectors|local-mcp-servers)\/([^/]+)$/;

/** A relayed call as the sidecar gets it: the body to send and the headers, or the page's refusal. */
export type Prepared = { body: Buffer | null; headers: Headers } | Response;

const AUTH_TYPE = 'api_key';
const CONNECTOR_PATHS = ['/v1/connectors', '/v1/connectors/mcp/connect', '/v1/connectors/openapi/import'];

const isString = (value: unknown): value is string => typeof value === 'string';

function stringMap(value: unknown): Record<string, string> | null {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.every(([, v]) => isString(v)) ? Object.fromEntries(entries as [string, string][]) : null;
}

function bodyObject(bytes: Buffer | null): Record<string, unknown> | null {
  if (!bytes?.length) return null;
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A built-in tool's key (WEB_SEARCH) is a vendor key: the sidecar's key routes hand it to the vault themselves. */
const builtIn = (toolType: string) => BUILT_IN_TOOL_TYPES.has(toolType);

/**
 * The half of a connector call that is Electron's, while the engine runs (UA-613): a tool
 * credential's value goes to the vault's `connector` namespace and the sidecar gets the name and
 * settings only (it refuses a body with `credentials` or `sealed`); a removal takes the vault's copy
 * too. The connector routes are sent with `X-Device`, this Mac, for the list's "Connected on".
 */
export function vaultHalf(deps: VaultHalfDeps) {
  const here = (holds: boolean): Device[] => (holds && deps.device.id ? [deps.device] : []);

  /** A connector as the page gets it: "Connected on this Mac" from what the vault holds, the other Macs as the sidecar named them. */
  const overlaid = async (entry: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const others = (Array.isArray(entry.macs) ? (entry.macs as Device[]) : []).filter((m) => m && isString(m.id) && m.id !== deps.device.id);
    if (entry.kind === 'local') {
      const local = (entry.local ?? {}) as { secretNames?: unknown };
      const names = Array.isArray(local.secretNames) ? local.secretNames.filter(isString) : [];
      const holds = (await Promise.all(names.map((name) => deps.localSecrets.has(String(entry.id), name)))).every(Boolean);
      return { ...entry, macs: [...others, ...here(holds)] };
    }
    const ref = isString(entry.credentialRef) ? entry.credentialRef : '';
    return { ...entry, macs: [...others, ...here(!ref || deps.keys.has(ref))] };
  };

  return {
    async before(request: FacadeRequest, bytes: Buffer | null): Promise<Prepared> {
      const headers = new Headers(request.headers);
      headers.delete('x-device');
      if (CONNECTOR_PATHS.includes(request.path)) headers.set('x-device', JSON.stringify(deps.device));
      const removed = request.method === 'DELETE' ? REMOVAL.exec(request.path) : null;
      if (removed) {
        deps.forgetApproval?.(decodeURIComponent(removed[1]));
        deps.addressGate?.forget(request.partition, decodeURIComponent(removed[1]));
      }
      if (request.method === 'DELETE' && request.path.startsWith('/v1/tool-credentials/')) {
        const toolType = decodeURIComponent(request.path.slice('/v1/tool-credentials/'.length));
        if (toolType && !toolType.includes('/') && !builtIn(toolType)) {
          await deps.keys.delete(toolType);
          deps.log?.('connector key removed', { credentialRef: toolType });
        }
        return { body: bytes, headers };
      }
      if (request.method !== 'POST' || request.path !== '/v1/tool-credentials') return { body: bytes, headers };
      const body = bodyObject(bytes);
      if (!body) return message(400, 'INVALID_REQUEST_FORMAT');
      const toolType = isString(body.toolType) ? body.toolType.trim() : '';
      if (builtIn(toolType)) return { body: bytes, headers };
      if (body.sealed !== undefined) return message(400, 'INVALID_REQUEST');
      if (!toolType) {
        // Nothing to keep: the sidecar refuses it in its own words, sent no value.
        const rest = Object.fromEntries(Object.entries(body).filter(([name]) => name !== 'credentials'));
        headers.set('content-type', 'application/json');
        return { body: Buffer.from(JSON.stringify(rest), 'utf8'), headers };
      }
      const credentials = stringMap(body.credentials);
      const settings = stringMap(body.settings);
      if (!credentials || !settings) return message(400, 'INVALID_REQUEST_FORMAT');
      if (Object.keys(credentials).length) {
        await deps.keys.set(toolType, credentials);
        deps.log?.('connector key kept', { credentialRef: toolType });
      } else if (body.settings === undefined || body.settings === null) {
        return message(400, 'KEY_TOOL_CREDENTIALS_EMPTY');
      } else if (!deps.keys.has(toolType)) {
        return message(409, 'KEY_VENDOR_KEY_MISSING', { vendor: toolType });
      }
      const authType = isString(body.authType) && body.authType ? body.authType : AUTH_TYPE;
      const metadata = { toolType, authType, ...(Object.keys(settings).length && { settings }) };
      headers.set('content-type', 'application/json');
      return { body: Buffer.from(JSON.stringify(metadata), 'utf8'), headers };
    },

    /** The sidecar's answer as the page gets it: a connector list or a new connector with this Mac's part laid over. */
    async after(request: FacadeRequest, response: Response): Promise<Response> {
      if (!response.ok || !CONNECTOR_PATHS.includes(request.path) || (request.method === 'GET') !== (request.path === '/v1/connectors')) return response;
      const body = (await response.clone().json().catch(() => null)) as { connectors?: unknown; connector?: unknown } | null;
      if (!body || typeof body !== 'object') return response;
      if (Array.isArray(body.connectors)) {
        const connectors = await Promise.all(body.connectors.map((c) => (c && typeof c === 'object' ? overlaid(c as Record<string, unknown>) : c)));
        return json({ ...body, connectors }, { status: response.status });
      }
      if (body.connector && typeof body.connector === 'object') {
        const { kind, id, ref, credentialRef } = body.connector as Record<string, unknown>;
        if (kind === 'mcp' && isString(id) && isString(ref)) deps.addressGate?.connected(request.partition, { id, ref, credentialRef: isString(credentialRef) ? credentialRef : '' });
        return json({ ...body, connector: await overlaid(body.connector as Record<string, unknown>) }, { status: response.status });
      }
      return response;
    },
  };
}

export type VaultHalf = ReturnType<typeof vaultHalf>;
