import type { Device } from '../../connectors/device';
import { HeldConnectors } from '../../connectors/held';
import { BUILT_IN_TOOL_TYPES, type ConnectorKeys, keyUser, mayLeave, savedOrigins, typedKeyName } from '../../connectors/keys';
import { refusedAddress, storeForAddresses } from '../../connectors/cloudAddresses';
import { isSealingKey, seal, sealText, type SealingKey, vectorDbAad, vendorKeyAad } from '../../connectors/sealing';
import type { SecretStore } from '../../runner/secrets';
import type { BuildStore, LocalMcpServer, Partition, StoredConnector } from '../../store/buildStore';
import type { ConnectorAddressGate } from '../../runner/mcp-bridge/addressApproval';
import type { ServerCall } from '../forward';
import { message, offline } from '../respond';
import { hostOnly } from '../routes';
import { FACADE_CODES, type FacadeRequest, type Handler } from '../types';
import { forward } from './agentNeeds';
import { serverOf } from './mcpServers';
import { bodyOf, isString, json, noContent, refuse } from './replies';

/** The credential map's authType the pages send (Settings → Connectors). */
const AUTH_TYPE = 'api_key';

/** A connector as the page lists it (models/api/Connector.kt), with where it works (contract v1 "Connector list"). */
export interface ListedConnector {
  id: string;
  kind: 'mcp' | 'openapi' | 'local';
  label: string;
  ref: string;
  toolCount: number;
  credentialRef: string;
  connectedAt: string;
  local?: ReturnType<typeof serverOf>;
  cloud: boolean;
  macs: Device[];
}

function remoteConnectorOf(connector: StoredConnector, macs: Device[]): ListedConnector {
  return {
    id: connector.id,
    kind: connector.kind,
    label: connector.label,
    ref: connector.ref,
    toolCount: connector.kind === 'mcp' ? connector.tools.length : connector.operations.length,
    credentialRef: connector.credentialRef,
    connectedAt: connector.createdAt,
    cloud: connector.inCloud,
    macs,
  };
}

function localConnectorOf(server: LocalMcpServer, macs: Device[]): ListedConnector {
  return {
    id: server.id,
    kind: 'local',
    label: server.name,
    ref: [server.command, ...server.args].join(' '),
    toolCount: server.tools.length,
    credentialRef: '',
    connectedAt: server.createdAt,
    local: serverOf(server),
    cloud: false,
    macs,
  };
}

const byLabel = (a: { label: string; id: string }, b: { label: string; id: string }) =>
  a.label.toLowerCase() < b.label.toLowerCase() ? -1 : a.label.toLowerCase() > b.label.toLowerCase() ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** A field of an operation as a tool record keeps it: JSON text. */
const asJsonText = (value: unknown): string => (isString(value) ? value : value === undefined || value === null ? '' : JSON.stringify(value));

/**
 * An OpenAPI connector's operation as the cloud's tool list shows it (CustomerTool): read-only, the
 * connector's key named. Active: on this Mac the operations a person picked are usable at once, as
 * there's no Tools page without an account to turn drafts on.
 */
function operationRecord(connector: StoredConnector, operation: unknown): Record<string, unknown> | null {
  const op = operation as Record<string, unknown> | null;
  if (!op || !isString(op.name) || !op.name) return null;
  return {
    name: op.name,
    description: isString(op.description) ? op.description : '',
    parameters: asJsonText(op.parameters),
    provider: 'http',
    request: asJsonText(op.request),
    credentialRef: connector.credentialRef,
    responseTransform: asJsonText(op.responseTransform),
    status: 'active',
    version: 1,
    origin: 'openapi',
    originRef: connector.ref,
    lastDryRunAt: '',
    discoveredTools: '',
    createdAt: connector.createdAt,
    updatedAt: connector.updatedAt,
  };
}

/** A body's map of strings, or null when it holds anything else. */
function stringMap(value: unknown): Record<string, string> | null {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.every(([, v]) => isString(v)) ? Object.fromEntries(entries as [string, string][]) : null;
}

export interface ConnectorHandlerDeps {
  /** This Mac, as the list names where a connector works. */
  device?: Device;
  /** Remote connectors' keys, each partition's its own; without them no key is kept or read. */
  keys?: ConnectorKeys;
  /** Resolves once the partition has the keys an earlier version kept for it (connectors/oldKeys.ts). */
  keysReady?: (partition: Partition) => Promise<void>;
  /** Local MCP servers' secrets, by server and name: whether this Mac holds them all, and removing them with the server. Never read. */
  localSecrets?: Pick<SecretStore, 'has' | 'delete'>;
  /** Forgets a removed local server's "Always allow" on this Mac (UA-681). */
  forgetApproval?: (serverId: string) => void;
  /** Our API with the account's token, while signed in: the cloud's list, a removal, a sealed key and the key that seals it. */
  server?: ServerCall;
  /** What the person allowed for a connector on this Mac (UA-801, UA-663): forgotten with the connector. */
  addressGate?: Pick<ConnectorAddressGate, 'connected' | 'forget'>;
  log?: (event: string, fields: Record<string, string | number | boolean>) => void;
}

/** Until the app hands in its own: a device with no name, no keys, no local secrets. */
const NO_DEVICE: Device = { id: '', name: '' };
type Keys = Pick<ConnectorKeys, 'read' | 'has' | 'refs' | 'revision' | 'set' | 'delete' | 'addressesOf' | 'goesTo' | 'uploaded'>;
const NO_KEYS: Keys = {
  read: async () => null, has: () => false, refs: () => [], revision: () => 0, addressesOf: () => [], goesTo: () => false,
  set: async () => { throw new Error('No key can be kept here.'); }, delete: async () => undefined, uploaded: () => undefined,
};
const NO_SECRETS: Pick<SecretStore, 'has' | 'delete'> = { has: async () => false, delete: async () => undefined };

/**
 * The connector routes on this Mac (P-UA-41, UA-568). As This Mac or a cached account they are
 * answered here: the list (the store's remote connectors and local servers), a removal, an MCP
 * server's discovery and connection by its address, an OpenAPI spec's preview and import, and the
 * tool credentials, whose keys go into the vault. Signed in, the list is the cloud's with this Mac's
 * own laid over it, a removal of what this Mac holds goes to the cloud too, and a key is kept in the
 * vault as well and sealed before it leaves for the cloud. No answer ever carries a key.
 */
export function connectorHandlers(store: BuildStore, deps: ConnectorHandlerDeps = {}): Record<string, Handler> {
  const device = deps.device ?? NO_DEVICE;
  const keys: Keys = deps.keys ?? NO_KEYS;
  const localSecrets = deps.localSecrets ?? NO_SECRETS;
  const held = new HeldConnectors(store, keys);
  const log = deps.log ?? (() => undefined);
  const here = (holds: boolean): Device[] => (holds && device.id ? [device] : []);
  const holdsAllSecrets = async (server: LocalMcpServer) => (await Promise.all(server.secretNames.map((name) => localSecrets.has(server.id, name)))).every(Boolean);
  /** The other Macs the account says hold a server's secrets, as the last sync had them. */
  const elsewhere = (server: LocalMcpServer): Device[] => server.macs.filter((m) => m.id !== device.id);

  /** The partition's connectors as this Mac knows them, in the cloud's order. */
  const localList = async (partition: Partition): Promise<ListedConnector[]> => {
    await deps.keysReady?.(partition);
    const remote = store.connectors(partition).map((c) => remoteConnectorOf(c, here(held.holdsKey(c))));
    const locals = await Promise.all(store.localServers(partition).map(async (s) => localConnectorOf(s, [...elsewhere(s), ...here(await holdsAllSecrets(s))])));
    return [...remote, ...locals].sort(byLabel);
  };

  /** This Mac's copy of a removed connector's key goes, unless a connector of the partition still uses it or it is a built-in tool's. */
  const forgetKey = async (partition: Partition, credentialRef: string) => {
    if (credentialRef && !BUILT_IN_TOOL_TYPES.has(credentialRef) && !store.credentialRefInUse(partition, credentialRef)) await keys.delete(partition, credentialRef);
  };

  /** The key a connector only the cloud has names, from the cloud's list; empty when it names none or can't be found. */
  const cloudCredentialRef = async (partition: Partition, id: string): Promise<string> => {
    const reply = await deps.server?.(partition, 'GET', '/v1/connectors');
    const body = reply?.ok ? ((await reply.json().catch(() => null)) as { connectors?: { id?: unknown; kind?: unknown; credentialRef?: unknown }[] } | null) : null;
    const entry = Array.isArray(body?.connectors) ? body!.connectors!.find((c) => c && c.id === id && c.kind !== 'local') : undefined;
    return entry && isString(entry.credentialRef) ? entry.credentialRef : '';
  };

  /** The names the cloud holds a key under, for a cloud that doesn't say `cloud` on its connectors itself; null when it can't say. */
  const cloudKeyRefs = async (partition: Partition): Promise<string[] | null> => {
    const reply = await deps.server?.(partition, 'GET', '/v1/tool-credentials');
    const body = reply?.ok ? ((await reply.json().catch(() => null)) as { toolCredentialStatuses?: { toolType?: unknown; connected?: unknown }[] } | null) : null;
    return Array.isArray(body?.toolCredentialStatuses) ? body!.toolCredentialStatuses!.filter((s) => s?.connected === true && isString(s.toolType)).map((s) => s.toolType as string) : null;
  };

  /** The cloud's list with this Mac's live state laid over it, and what this Mac has that the cloud doesn't yet. */
  const overlaid = async (partition: Partition, cloud: Record<string, unknown>[]): Promise<Record<string, unknown>[]> => {
    const seen = new Set<string>();
    const out: Record<string, unknown>[] = [];
    // A remote connector is in the cloud when it needs no key or the cloud holds its key.
    const refsInCloud = cloud.some((entry) => entry && entry.kind !== 'local' && typeof entry.cloud !== 'boolean') ? await cloudKeyRefs(partition) : [];
    for (const entry of cloud) {
      if (!entry || typeof entry !== 'object' || !isString(entry.id)) continue;
      const local = entry.kind === 'local';
      seen.add(`${local ? 'local' : 'remote'}:${entry.id}`);
      const others = (Array.isArray(entry.macs) ? (entry.macs as Device[]) : []).filter((m) => m && isString(m.id) && m.id !== device.id);
      if (local) {
        const server = store.localServer(partition, entry.id);
        out.push({ ...entry, cloud: false, macs: [...others, ...here(!!server && (await holdsAllSecrets(server)))] });
        continue;
      }
      const ref = isString(entry.credentialRef) ? entry.credentialRef : '';
      const inCloud = typeof entry.cloud === 'boolean' ? entry.cloud : !ref || (refsInCloud ?? []).includes(ref);
      out.push({ ...entry, cloud: inCloud, macs: [...others, ...here(!inCloud && !!ref && keys.has(partition, ref))] });
    }
    for (const connector of await localList(partition)) {
      if (!seen.has(`${connector.kind === 'local' ? 'local' : 'remote'}:${connector.id}`)) out.push(connector as unknown as Record<string, unknown>);
    }
    return out.sort((a, b) => byLabel({ label: String(a.label ?? ''), id: String(a.id) }, { label: String(b.label ?? ''), id: String(b.id) }));
  };

  /** The cloud's key for sealing, or null when it can't be had. */
  const sealingKey = async (partition: Partition): Promise<SealingKey | null> => {
    const reply = await deps.server?.(partition, 'GET', '/v1/tool-credentials/sealing-key');
    if (!reply?.ok) return null;
    const body: unknown = await reply.json().catch(() => null);
    return isSealingKey(body) ? body : null;
  };

  /**
   * The page's plain key save, signed in, as the cloud takes it (UA-635): `text` sealed under
   * `aad(account, vendor)` with the cloud's key, next to the vendor, and nothing else of the body.
   * A body the page sealed itself isn't the page's to send. Without the account the table's forward
   * answers (login required, offline).
   */
  const sealedToCloud = async (
    request: FacadeRequest, path: string, body: Record<string, unknown>, vendorField: string, text: string,
    aad: (customerId: string, vendor: string) => Buffer,
  ): Promise<Response> => {
    if (body.sealed !== undefined) return refuse(400, 'INVALID_REQUEST');
    const vendor = isString(body[vendorField]) ? body[vendorField].trim() : '';
    if (!vendor) return refuse(400, 'MISSING_PARAMETER', { name: vendorField });
    if (hostOnly(request)) return forward();
    const key = await sealingKey(request.partition);
    if (!key) return refuse(503, 'CONNECTOR_SERVICE_UNREACHABLE');
    const cloud = await deps.server?.(request.partition, 'POST', path, { [vendorField]: vendor, sealed: sealText(text, key, aad(request.partition, vendor)) });
    return cloud ?? offline('account');
  };

  /** POST /store-api-key and /store-embedding-key: `{<vendorField>, apiKey}` from the page, the key sealed for the cloud. */
  const sealedKeySave = (path: string, vendorField: string): Handler => async (request) => {
    const body = await bodyOf(request);
    if (!body) return refuse(400, 'INVALID_REQUEST_FORMAT');
    if (!isString(body.apiKey) || !body.apiKey) return refuse(400, 'MISSING_PARAMETER', { name: 'apiKey' });
    return sealedToCloud(request, path, body, vendorField, body.apiKey, vendorKeyAad);
  };

  return {
    /** GET /connectors */
    'connectors.list': async (request) => {
      if (!hostOnly(request) && deps.server) {
        const cloud = await deps.server(request.partition, 'GET', '/v1/connectors');
        if (cloud && !cloud.ok) return cloud;
        if (cloud) {
          const body = (await cloud.json().catch(() => null)) as { connectors?: unknown } | null;
          if (body && Array.isArray(body.connectors)) return json({ ...body, connectors: await overlaid(request.partition, body.connectors as Record<string, unknown>[]) });
        }
      }
      return json({ connectors: await localList(request.partition) });
    },

    /** DELETE /connectors/:id → {id, removed, rowsDeleted}: what this Mac holds goes, with its keys; signed in, the cloud's goes too. */
    'connectors.delete': async (request, params) => {
      const { partition } = request;
      const id = params.id ?? '';
      const connector = store.connector(partition, id);
      const server = connector ? null : store.localServer(partition, id);
      if (!connector && !server) {
        if (hostOnly(request)) return refuse(404, 'CONNECTOR_NOT_FOUND', { id });
        // Signed in, one only the cloud has: the cloud removes it, and this Mac its copy of the key.
        const credentialRef = await cloudCredentialRef(partition, id);
        const cloud = await deps.server?.(partition, 'DELETE', `/v1/connectors/${encodeURIComponent(id)}`);
        if (!cloud) return forward();
        if (cloud.ok) {
          deps.addressGate?.forget(partition, id);
          await forgetKey(partition, credentialRef);
          log('connector removed', { connector: id });
        }
        return cloud;
      }
      let answer: { id: string; removed: number; rowsDeleted: number };
      if (connector) {
        store.deleteConnector(partition, id);
        deps.addressGate?.forget(partition, id);
        await forgetKey(partition, connector.credentialRef);
        const count = connector.kind === 'mcp' ? connector.tools.length : connector.operations.length;
        answer = { id, removed: count, rowsDeleted: connector.kind === 'mcp' ? 1 : count };
      } else {
        store.deleteLocalServer(partition, id);
        for (const name of server!.secretNames) await localSecrets.delete(server!.id, name);
        deps.forgetApproval?.(server!.id);
        answer = { id, removed: server!.tools.length, rowsDeleted: 1 };
      }
      log('connector removed', { connector: id });
      if (!hostOnly(request) && deps.server) {
        const cloud = await deps.server(request.partition, 'DELETE', `/v1/connectors/${encodeURIComponent(id)}`);
        if (cloud?.ok) return cloud;
      }
      return json(answer);
    },

    /** GET /tools, as This Mac: the OpenAPI connectors' operations, so a key can be filed under the names they read. */
    'connectors.tools': async (request) =>
      json({ tools: store.connectors(request.partition).filter((c) => c.kind === 'openapi').flatMap((c) => c.operations.map((op) => operationRecord(c, op)).filter((r) => r !== null)) }),

    /** GET /tool-credentials/sealing-key, in every mode: the page hands the plain key to this Mac, which seals it itself. */
    'credentials.sealingKey': async () => json({ local: true }),

    /**
     * POST /store-api-key {aiVendor, apiKey}, signed in: the key is sealed here for the account and vendor
     * and only the sealed one reaches the cloud (UA-635). Without the account the table's forward answers
     * (login required, offline); with the engine on, the sidecar's vault takes the route before this.
     */
    'credentials.vendorKey': sealedKeySave('/v1/store-api-key', 'aiVendor'),

    /** POST /store-embedding-key {vendor, apiKey}, signed in: sealed here as an LLM key is. */
    'credentials.embeddingKey': sealedKeySave('/v1/store-embedding-key', 'vendor'),

    /** POST /store-vector-db-config {vendor, endpoint, token}, signed in: one sealed `{endpoint, token}` document. */
    'credentials.vectorDb': async (request) => {
      const body = await bodyOf(request);
      if (!body) return refuse(400, 'INVALID_REQUEST_FORMAT');
      if (!isString(body.endpoint) || !body.endpoint) return refuse(400, 'MISSING_PARAMETER', { name: 'endpoint' });
      if (!isString(body.token) || !body.token) return refuse(400, 'MISSING_PARAMETER', { name: 'token' });
      return sealedToCloud(request, '/v1/store-vector-db-config', body, 'vendor', JSON.stringify({ endpoint: body.endpoint, token: body.token }), vectorDbAad);
    },

    /** GET /tool-credentials, as This Mac: which keys the vault holds for it, never a value. */
    'credentials.list': async (request) =>
      json({ toolCredentialStatuses: keys.refs(request.partition).sort().map((toolType) => ({ toolType, authType: AUTH_TYPE, connected: true, connectedAt: null, settings: null })) }),

    /**
     * POST /tool-credentials {toolType, authType, credentials, settings?, addresses?, connectorId?}: the
     * key goes into the vault, for the addresses it was typed for (savedOrigins); signed in, it is also
     * sealed for the cloud and sent as `{sealed, addresses}`, unless a connector of the account would take
     * it to an address it isn't allowed to: it then waits for the person's answer, as a synced one does
     * (sync/keyUpload.ts). One whose addresses the cloud can't reach stays here. A body that is sealed already isn't the page's to send. Settings alone need
     * the account.
     */
    'credentials.store': async (request) => {
      const body = await bodyOf(request);
      if (!body) return refuse(400, 'INVALID_REQUEST_FORMAT');
      if (body.sealed !== undefined) return refuse(400, 'INVALID_REQUEST');
      const toolType = typedKeyName(body.toolType);
      if (toolType === null) return message(400, FACADE_CODES.KEY_NAME_INVALID);
      if (!toolType) return refuse(400, 'MISSING_PARAMETER', { name: 'toolType' });
      const credentials = stringMap(body.credentials);
      const settings = stringMap(body.settings);
      if (!credentials || !settings) return refuse(400, 'INVALID_REQUEST_FORMAT');
      if (!Object.keys(credentials).length) return forward();
      const authType = isString(body.authType) && body.authType ? body.authType : AUTH_TYPE;
      const { partition } = request;
      await keys.set(partition, toolType, credentials, savedOrigins(keys, partition, toolType, body, store));
      log('connector key kept', { credentialRef: toolType });
      const waits = !BUILT_IN_TOOL_TYPES.has(toolType) && !mayLeave(keys, partition, toolType, store.connectors(partition).map(keyUser));
      const here = () => json({ toolCredentialStatus: { toolType, authType, connected: true, connectedAt: null, settings: null } });
      if (hostOnly(request) || waits) return here();
      const held = await keys.read(partition, toolType);
      const key = await sealingKey(partition);
      if (!key) return refuse(503, 'CONNECTOR_SERVICE_UNREACHABLE');
      const sealed = seal(credentials, key, request.partition, toolType);
      const sent = await storeForAddresses(key, keys.addressesOf(partition, toolType), async (addresses) => ({
        cloud: await deps.server?.(partition, 'POST', '/v1/tool-credentials', {
          toolType, authType, sealed, ...(addresses && { addresses }), ...(body.settings !== undefined && body.settings !== null && { settings }),
        }),
      }), async ({ cloud }) => (cloud?.status === 400 ? refusedAddress(await cloud.clone().json().catch(() => null)) : null));
      if (!sent) return here();
      if (sent.cloud?.ok && held) keys.uploaded(partition, toolType, held);
      return sent.cloud ?? offline('connectors');
    },

    /** DELETE /tool-credentials/:toolType: the vault's copy goes; signed in, the cloud's too. */
    'credentials.delete': async (request, params) => {
      const toolType = params.toolType ?? '';
      if (toolType) await keys.delete(request.partition, toolType);
      return hostOnly(request) ? noContent() : forward();
    },
  };
}
