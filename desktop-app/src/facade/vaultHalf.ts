import type { Device } from '../connectors/device';
import { holdsPlainSecret, PLACEHOLDER_PREFIX } from '../connectors/credentialHeaders';
import { type ConnectorDrafts, DRAFT_HEADER } from '../engine/connectorGateway';
import { BUILT_IN_TOOL_TYPES, type ConnectorKeys, savedOrigins, typedKeyName } from '../connectors/keys';
import type { ItemSource } from '../engine/items';
import type { ConnectorAddressGate } from '../runner/mcp-bridge/addressApproval';
import type { SecretStore } from '../runner/secrets';
import { json, message } from './respond';
import { FACADE_CODES, type FacadeRequest } from './types';

/** What Electron holds of a relayed connector call (UA-613, P-UA-41): the vault's connector keys, the Mac-run servers' secrets, this Mac. */
export interface VaultHalfDeps {
  keys: Pick<ConnectorKeys, 'set' | 'delete' | 'has' | 'addressesOf'>;
  /** The partition's connectors, read afresh: which one a saved key is for, and whether another still uses a removed one's. */
  items: Pick<ItemSource, 'load' | 'connector' | 'connectors'>;
  /** The discoveries and previews the page starts: where each goes, kept here, the sidecar given only its id (UA-962). */
  drafts: Pick<ConnectorDrafts, 'mint' | 'revoke'>;
  /** Resolves once the partition has the keys an earlier version kept for it (connectors/oldKeys.ts). */
  keysReady?: (partition: string) => Promise<void>;
  localSecrets: Pick<SecretStore, 'has'>;
  device: Device;
  /** Forgets a removed local server's "Always allow" on this Mac (UA-681); a failed removal only means it is asked about again. */
  forgetApproval?: (serverId: string) => void;
  /** The private addresses connectors may reach from this Mac (UA-801): an added connector gets what was allowed while adding it, a removed one's is forgotten. */
  addressGate?: Pick<ConnectorAddressGate, 'connected' | 'forget'>;
  log?: (event: string, fields: Record<string, string | number | boolean>) => void;
}

/** The page's calls that reach a server it names, before anything is kept: an MCP server's discovery and an API description's preview. */
const DISCOVER = '/v1/connectors/mcp/discover';
const PREVIEW = '/v1/connectors/openapi/preview';
/** CredentialHeaders.PLACEHOLDER_EXAMPLE, the literal the plain-key refusal suggests. */
const PLACEHOLDER_EXAMPLE = `${PLACEHOLDER_PREFIX}some_key}}`;

/** The host a draft's dialog names it by, until it has a name of its own. */
function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** A removal of one connector or Mac-run server, by its id. */
const REMOVAL = /^\/v1\/(?:connectors|local-mcp-servers)\/([^/]+)$/;

/**
 * A relayed call as the sidecar gets it: the body to send and the headers, or the page's refusal. `commit` is what
 * Electron does of it itself, run once the sidecar can take the call: one answered ENGINE_STARTING has changed nothing.
 */
export type Prepared = { body: Buffer | null; headers: Headers; commit?: () => Promise<void> } | Response;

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
 * credential's value goes to the vault, as the partition's own key for the addresses it was typed for
 * (UA-663), and the sidecar gets the name and settings only (it refuses a body with `credentials` or
 * `sealed`); a removal takes the vault's copy too. The connector routes are sent with `X-Device`, this
 * Mac, for the list's "Connected on".
 */
export function vaultHalf(deps: VaultHalfDeps) {
  /** The key a connector the page removes names, until the sidecar says that it is gone. */
  const removing = new WeakMap<FacadeRequest, string>();
  /** The draft a discovery or a preview goes by, until the sidecar answered it. */
  const drafting = new WeakMap<FacadeRequest, string>();
  const here = (holds: boolean): Device[] => (holds && deps.device.id ? [deps.device] : []);

  /** A connector as the page gets it: "Connected on this Mac" from what the vault holds, the other Macs as the sidecar named them. */
  const overlaid = async (partition: string, entry: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const others = (Array.isArray(entry.macs) ? (entry.macs as Device[]) : []).filter((m) => m && isString(m.id) && m.id !== deps.device.id);
    if (entry.kind === 'local') {
      const local = (entry.local ?? {}) as { secretNames?: unknown };
      const names = Array.isArray(local.secretNames) ? local.secretNames.filter(isString) : [];
      const holds = (await Promise.all(names.map((name) => deps.localSecrets.has(String(entry.id), name)))).every(Boolean);
      return { ...entry, macs: [...others, ...here(holds)] };
    }
    const ref = isString(entry.credentialRef) ? entry.credentialRef : '';
    return { ...entry, macs: [...others, ...here(!ref || deps.keys.has(partition, ref))] };
  };

  return {
    async before(request: FacadeRequest, bytes: Buffer | null): Promise<Prepared> {
      const headers = new Headers(request.headers);
      headers.delete('x-device');
      headers.delete(DRAFT_HEADER);
      if (request.method === 'POST' && (request.path === DISCOVER || request.path === PREVIEW)) {
        const body = bodyObject(bytes);
        if (!body) return message(400, 'INVALID_REQUEST_FORMAT');
        const discover = request.path === DISCOVER;
        const url = isString(discover ? body.serverUrl : body.specUrl) ? String(discover ? body.serverUrl : body.specUrl).trim() : '';
        const templates = discover ? stringMap(body.headers) : {};
        if (!templates) return message(400, 'INVALID_REQUEST_FORMAT');
        const plain = Object.entries(templates).find(([name, value]) => holdsPlainSecret(name, value))?.[0];
        if (plain !== undefined) return message(400, 'CONNECTOR_HEADER_PLAIN_TEXT_KEY', { header: plain, credentialExample: PLACEHOLDER_EXAMPLE });
        const credentialRef = discover ? typedKeyName(body.credentialRef) : '';
        if (credentialRef === null) return message(400, FACADE_CODES.KEY_NAME_INVALID);
        const id = deps.drafts.mint({ partition: request.partition, kind: discover ? 'mcp' : 'spec', url, headers: templates, credentialRef, name: hostOf(url) });
        drafting.set(request, id);
        headers.set(DRAFT_HEADER, id);
        return { body: bytes, headers };
      }
      if (CONNECTOR_PATHS.includes(request.path)) headers.set('x-device', JSON.stringify(deps.device));
      const removed = request.method === 'DELETE' ? REMOVAL.exec(request.path) : null;
      if (removed) {
        const id = decodeURIComponent(removed[1]);
        const commit = async () => {
          deps.forgetApproval?.(id);
          deps.addressGate?.forget(request.partition, id);
          await deps.items.load(request.partition);
          removing.set(request, deps.items.connector(request.partition, id)?.credentialRef ?? '');
        };
        return { body: bytes, headers, commit };
      }
      if (request.method === 'DELETE' && request.path.startsWith('/v1/tool-credentials/')) {
        const toolType = decodeURIComponent(request.path.slice('/v1/tool-credentials/'.length));
        if (!toolType || toolType.includes('/') || builtIn(toolType)) return { body: bytes, headers };
        const commit = async () => {
          await deps.keys.delete(request.partition, toolType);
          deps.log?.('connector key removed', { credentialRef: toolType });
        };
        return { body: bytes, headers, commit };
      }
      if (request.method !== 'POST' || request.path !== '/v1/tool-credentials') return { body: bytes, headers };
      const body = bodyObject(bytes);
      if (!body) return message(400, 'INVALID_REQUEST_FORMAT');
      const toolType = typedKeyName(body.toolType);
      if (toolType === null) return message(400, FACADE_CODES.KEY_NAME_INVALID);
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
      const typed = Object.keys(credentials).length > 0;
      if (!typed && (body.settings === undefined || body.settings === null)) return message(400, 'KEY_TOOL_CREDENTIALS_EMPTY');
      if (!typed && !deps.keys.has(request.partition, toolType)) return message(409, 'KEY_VENDOR_KEY_MISSING', { vendor: toolType });
      const commit = async () => {
        await deps.items.load(request.partition);
        await deps.keys.set(request.partition, toolType, credentials, savedOrigins(deps.keys, request.partition, toolType, body, deps.items));
        deps.log?.('connector key kept', { credentialRef: toolType });
      };
      const authType = isString(body.authType) && body.authType ? body.authType : AUTH_TYPE;
      const metadata = { toolType, authType, ...(Object.keys(settings).length && { settings }) };
      headers.set('content-type', 'application/json');
      return { body: Buffer.from(JSON.stringify(metadata), 'utf8'), headers, ...(typed && { commit }) };
    },

    /** Ends the call's draft, whatever became of the call: a relay that threw or went unanswered leaves none usable (UA-962). */
    settled(request: FacadeRequest): void {
      const draft = drafting.get(request);
      if (draft) deps.drafts.revoke(draft);
    },

    /** The sidecar's answer as the page gets it: a connector list or a new connector with this Mac's part laid over. */
    async after(request: FacadeRequest, response: Response): Promise<Response> {
      const removed = removing.get(request);
      if (response.ok && removed && !builtIn(removed)) {
        await deps.items.load(request.partition);
        if (!deps.items.connectors(request.partition).some((c) => c.credentialRef === removed)) await deps.keys.delete(request.partition, removed);
      }
      if (!response.ok || !CONNECTOR_PATHS.includes(request.path) || (request.method === 'GET') !== (request.path === '/v1/connectors')) return response;
      const body = (await response.clone().json().catch(() => null)) as { connectors?: unknown; connector?: unknown } | null;
      if (!body || typeof body !== 'object') return response;
      await deps.keysReady?.(request.partition);
      if (Array.isArray(body.connectors)) {
        const connectors = await Promise.all(body.connectors.map((c) => (c && typeof c === 'object' ? overlaid(request.partition, c as Record<string, unknown>) : c)));
        return json({ ...body, connectors }, { status: response.status });
      }
      if (body.connector && typeof body.connector === 'object') {
        const { kind, id, ref, credentialRef } = body.connector as Record<string, unknown>;
        if (kind === 'mcp' && isString(id) && isString(ref)) deps.addressGate?.connected(request.partition, { id, ref, credentialRef: isString(credentialRef) ? credentialRef : '' });
        return json({ ...body, connector: await overlaid(request.partition, body.connector as Record<string, unknown>) }, { status: response.status });
      }
      return response;
    },
  };
}

export type VaultHalf = ReturnType<typeof vaultHalf>;
