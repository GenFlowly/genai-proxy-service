import fs from 'fs';
import path from 'path';
import type { HeldConnectors } from '../connectors/held';
import type { ConnectorKeys } from '../connectors/keys';
import { MCP_TIMEOUT_MS, type RemoteOptions } from '../connectors/mcpRemote';
import type { EngineGate } from '../facade/facade';
import type { EngineLink } from '../facade/relay';
import { LogFields, RunnerLog } from '../runner/log';
import { BUNDLED_PREFIX, type AgentCatalog } from '../facade/handlers/agents';
import type { LocalJobApi } from '../runner/localJobApi';
import type { ConnectorAddressGate } from '../runner/mcp-bridge/addressApproval';
import type { LocalServerGate } from '../runner/mcp-bridge/localApproval';
import { connectLocal } from '../runner/mcp-bridge/localServer';
import { MemoryVault, Secrets, SecretStore, vendorKeys } from '../runner/secrets';
import { BuildStore, LOCAL_PARTITION } from '../store/buildStore';
import { buildStoreImported, snapshotBuildStoreOnce } from './buildImport';
import { exportDiagnostics } from './diagnostics';
import { engineOutput } from './engineLog';
import { CloudGateway, type CloudGatewayOptions } from './cloud';
import { ConnectorDrafts, ConnectorGateway, ConnectorTickets, TICKET_HEADER } from './connectorGateway';
import { VendorGateway, vendorBases } from './gateway';
import { VendorKeyUploader } from '../sync/vendorKeyUpload';
import { wrappedKeysPort } from './deviceKeys';
import { EngineHost } from './hostServer';
import { EnginePartitions, enginePartitions, vendorKeysInCloud, type VendorKeysInCloudOf } from './partitions';
import { ENGINE_EMBEDDING_MODEL, searchCounters } from './search';
import { EnginePackages, EnginePin, readPin } from './package';
import { AfterLoad, EngineItems, type ListedConnector } from './items';
import { localCodingPort, localMcpPort, vaultKeysPort } from './ports';
import { sandboxed } from './sandbox';
import type { EngineRequest } from './unixHttp';
import { EngineState, EngineSupervisor, PowerSave } from './supervisor';

/** Where the app keeps the pin it was built with: resources/engine/engine.json, inside app.asar once packaged. */
/**
 * `/host/connector-keys`: the names of the partition's connector keys and of their credentials, never a value.
 * Only for the partition the app works for now, as every gateway route (UA-962): a signed-out account's stay unsaid.
 */
export function heldKeyNames(keys: Pick<ConnectorKeys, 'read' | 'refs'>, inUse: (partition: string) => boolean): (partition: string) => Promise<Record<string, string[]>> {
  return async (partition) => {
    if (!inUse(partition)) return {};
    const held: Record<string, string[]> = {};
    for (const ref of keys.refs(partition)) {
      const key = await keys.read(partition, ref);
      if (key && Object.keys(key.credentials).length) held[ref] = Object.keys(key.credentials);
    }
    return held;
  };
}

export const PIN_FILE = path.join('resources', 'engine', 'engine.json');

export interface EngineAppDeps {
  isPackaged: boolean;
  env: NodeJS.ProcessEnv;
  home: string;
  userData: string;
  logsDir: string;
  /** The app's own folder (where resources/engine/engine.json is) and the bundled models. */
  appDir: string;
  bundledModels: string;
  feedUrl: string;
  appVersion: string;
  macOS: string;
  arch: string;
  vault: Secrets;
  store: BuildStore;
  /** The Code agents the sidecar may run that Electron holds: the bundled ones and the Build store's (UA-614). */
  agents?: Pick<AgentCatalog, 'get'>;
  /** Our API as the signed-in account, for the sidecar's sync (UA-829); it needs this Mac's runner id. */
  cloud?: Omit<CloudGatewayOptions, 'runnerId' | 'log' | 'allowLoopbackHttp'>;
  /** A vendor gave no answer (main/connectivity.ts asks whether it is the network). */
  vendorUnreachable?(): void;
  /** The sync client's status whenever it changed (`POST /host/sync-status`, UA-630). */
  syncStatus?(status: Record<string, unknown>): void;
  /** This Mac's runner id, the device id the cloud binds pulled keys to (UA-634). */
  runnerId?: string;
  /** The device key's private half, PEM, for the keys the cloud encrypts for this Mac; null before the first sign-in. */
  deviceKey?(): Promise<string | null>;
  /** Something the page must hear: a server message code and its params (a key replaced elsewhere). */
  notice?(code: string, params: Record<string, string>): void;
  /** Keys set on this Mac go up (`POST /host/keys/upload`, UA-634): our API as the account, and the token's refusal. */
  vendorKeyUpload?: Pick<ConstructorParameters<typeof VendorKeyUploader>[0], 'client' | 'tokenRejected' | 'held'>;
  /** The cloud keeps later keys of these vendors than the partition's own: the person is to be told (`POST /host/keys/not-taken`). */
  keysNotTaken?(partition: string, names: string[]): void;
  /** Whether a "Sync this Mac" runs, while which no key comes down. */
  syncing(): boolean;
  /** Whether the partition is This Mac's own or that of the account in use, at this moment. */
  inUse(partition: string): boolean;
  /** A sync run moved the settings (`POST /host/sync-keys`): the vault's work, in Electron. */
  syncKeys?(body: Record<string, unknown>): void;
  /** Of the given Mac-run servers, the ids this Mac's vault holds every secret of (`POST /host/mac-keys`). */
  macKeys?(partition: string, servers: { id: string; secretNames: string[] }[]): Promise<string[]>;
  localJobs: LocalJobApi;
  /** Ends a job's CLI, as the job loop does on Stop. */
  stopJob(jobId: string): void;
  mcpSecrets: SecretStore;
  connectors: HeldConnectors;
  /** Done with a partition's connectors each time they were read, once the engine has the Build store's. */
  connectorsLoaded?: AfterLoad;
  /** The environment a Mac-run server starts from (the login shell's PATH and the basics). */
  serverEnv(): Promise<Record<string, string>>;
  /** Whether a Mac-run server's command line may start: the person's approval on this Mac (UA-681). */
  localServerGate: Pick<LocalServerGate, 'allow'>;
  /** The partition's connector keys in the vault (UA-663), for the gateway's drafts and the sidecar's list of them. */
  connectorKeys: Pick<ConnectorKeys, 'read' | 'refs'>;
  /** Whether a connector may reach a server at a private address, and its key its address: the person's approval on this Mac (UA-801, UA-663). */
  addressGate: Pick<ConnectorAddressGate, 'allow'>;
  /** How a remote connector is reached, for an MCP server and for an API's operations. */
  connectorRemote: RemoteOptions;
  /** The discoveries and previews the page started (the facade's vaultHalf mints them). */
  connectorDrafts: ConnectorDrafts;
  /** The calls coding runs have in flight (runner/mcp-bridge/host.ts mints them). */
  connectorTickets: ConnectorTickets;
  powerSave: PowerSave;
  /** Whether the Mac is online now (Electron's net.isOnline). */
  online?(): boolean;
  log(event: string, fields?: LogFields): void;
  /** The secrets the app holds besides the engine's own, for the engine log's scrub list. */
  otherSecrets(): readonly (string | null | undefined)[];
  /** Crash reports (UA-627): the setting the sidecar launches with, its envelopes, and its crashes. */
  crashReports?: { on(): boolean; forward(envelope: string): void; engineExited(code: number | null, signal: string | null): void };
}

export interface EngineApp {
  pin: EnginePin;
  supervisor: EngineSupervisor;
  packages: EnginePackages;
  gateway: VendorGateway;
  /** What a turn or a search waits for (the facade's gate). */
  gate(): EngineGate | null;
  /** The sidecar as the facade's relay reaches it (UA-610). */
  link: EngineLink;
  /** Its item layer as the runs on this Mac read it (UA-613, UA-614): Mac-run servers, connectors, saved levels. */
  items: EngineItems;
  /** The partition's connectors as they are now; null while that can't be told, as before the engine has the Build store's. */
  connectorsNow(partition: string): Promise<readonly ListedConnector[] | null>;
  /** Its side of a partition's attach, removal and counts, for the sync engine (UA-630). */
  partitions: EnginePartitions;
  /** The partition's vendor keys the cloud has a copy of. */
  vendorKeysInCloud: VendorKeysInCloudOf;
  /** Every secret the engine side holds now: the launch's token and the keys the gateway has read. */
  secrets(): string[];
  /**
   * A coding run's call of a connector the sidecar holds (UA-964): `POST /engine/partitions/{p}/connectors/{id}/call` on its api
   * socket, the run's ticket for the gateway's questions; the answer's text, whether it is an error and, when no answer came, why.
   */
  connectorCall(partition: string, connectorId: string, tool: string, args: Record<string, unknown>, ticket: string, signal: AbortSignal): Promise<EngineConnectorAnswer>;
  /** Writes the diagnostics zip to the file given (the save panel's); returns it. */
  exportDiagnostics(file: string): Promise<string>;
  stop(): Promise<void>;
}

/** What the sidecar answers for a coding run's connector call: the text the run gets, whether it is an error, and why no answer came. */
export interface EngineConnectorAnswer {
  text: string;
  isError: boolean;
  code: string | null;
}

/**
 * A coding run's connector call as the sidecar's api socket takes it: signed as every
 * `/engine/partitions/{id}/…` route is, with no X-Engine-Partition (the socket takes one only beside a
 * matching X-Identity); the partition is the path's.
 */
export function connectorCallRequest(partition: string, connectorId: string, tool: string, args: Record<string, unknown>, ticket: string): EngineRequest {
  return {
    method: 'POST', path: `/engine/partitions/${encodeURIComponent(partition)}/connectors/${encodeURIComponent(connectorId)}/call`,
    headers: { 'content-type': 'application/json', [TICKET_HEADER]: ticket }, body: JSON.stringify({ tool, arguments: args }),
  };
}

/** The facade's gate for a sidecar state: nothing while ready, ENGINE_FAILED once it can't run, else ENGINE_STARTING. */
export function gateFor(state: EngineState, retryAfterMs: number | null): EngineGate | null {
  if (state.kind === 'ready' || state.kind === 'off') return null;
  if (state.kind === 'failed') return { code: 'ENGINE_FAILED', retryAfterMs: null };
  return { code: 'ENGINE_STARTING', retryAfterMs: retryAfterMs ?? 1_000 };
}

/** The engine an unpackaged app runs from a source tree (sourceEngine): genai-engine and the interpreter of its Mac venv. */
export interface EngineSource {
  root: string;
  python: string;
}

/** The Mac venv's interpreter under a source tree, the one hosts/mac/README.md's Tests section makes. */
export const SOURCE_VENV_PYTHON = path.join('.venv-mac', 'bin', 'python');

/**
 * The engine an unpackaged app runs straight from a genai-engine checkout, for development and
 * the e2e suite: GENFLOWLY_ENGINE_SOURCE names the tree and GENFLOWLY_ENGINE_PYTHON its interpreter
 * (the tree's `.venv-mac` when left out). Its version is the tree's hosts/mac/VERSION. A packaged app
 * never reads either.
 */
export function sourceEngine(deps: Pick<EngineAppDeps, 'isPackaged' | 'env'>): (EngineSource & { version: string }) | null {
  const given = !deps.isPackaged ? deps.env.GENFLOWLY_ENGINE_SOURCE : undefined;
  if (!given) return null;
  const root = path.resolve(given);
  const python = deps.env.GENFLOWLY_ENGINE_PYTHON ? path.resolve(deps.env.GENFLOWLY_ENGINE_PYTHON) : path.join(root, SOURCE_VENV_PYTHON);
  let version: string;
  try {
    version = fs.readFileSync(path.join(root, 'hosts', 'mac', 'VERSION'), 'utf8').trim();
  } catch {
    throw new Error(`GENFLOWLY_ENGINE_SOURCE (${root}) is not a genai-engine tree: it has no hosts/mac/VERSION.`);
  }
  if (!fs.existsSync(python)) throw new Error(`The engine's interpreter ${python} is missing: make the Mac venv (hosts/mac/README.md) or set GENFLOWLY_ENGINE_PYTHON.`);
  return { root, python, version };
}

/**
 * The pin this build runs: resources/engine/engine.json; in an unpackaged app, a genai-engine
 * tree (GENFLOWLY_ENGINE_SOURCE, see sourceEngine) or, under test, a tree of its own
 * (GENFLOWLY_TEST_ENGINE_DIR, the fake sidecar), each run unchecked. Null when there is none of
 * them, or when an unpackaged app under test asks for none (GENFLOWLY_TEST_NO_ENGINE=1, as the e2e
 * suite does, so it never downloads the pinned engine): this build runs no engine, and nothing of
 * it starts.
 */
export function enginePin(deps: Pick<EngineAppDeps, 'isPackaged' | 'env' | 'appDir'>): { pin: EnginePin; testDir: string | null; source?: EngineSource } | null {
  const source = sourceEngine(deps);
  if (source) return { pin: { version: source.version, manifestSha256: '0'.repeat(64) }, testDir: null, source: { root: source.root, python: source.python } };
  const testDir = !deps.isPackaged ? deps.env.GENFLOWLY_TEST_ENGINE_DIR : undefined;
  if (testDir) return { pin: { version: deps.env.GENFLOWLY_TEST_ENGINE_VERSION || '0.0.1', manifestSha256: '0'.repeat(64) }, testDir };
  if (!deps.isPackaged && deps.env.GENFLOWLY_TEST_NO_ENGINE === '1') return null;
  const pin = readPin(path.join(deps.appDir, PIN_FILE));
  return pin ? { pin, testDir: null } : null;
}

/**
 * An unpackaged app under test keeps its vendor keys in memory, from GENFLOWLY_TEST_VENDOR_KEYS
 * ({"llm:local/openai": "<key>"}), never in the Keychain.
 */
function testKeys(deps: Pick<EngineAppDeps, 'isPackaged' | 'env'>): Secrets | null {
  const given = !deps.isPackaged ? deps.env.GENFLOWLY_TEST_VENDOR_KEYS : undefined;
  if (!given) return null;
  const vault = new MemoryVault();
  for (const [key, value] of Object.entries(JSON.parse(given) as Record<string, string>)) vault.values.set(key, value);
  return vault;
}

/** An agent the catalog holds, as the engine loads one: the record, owned by System for a bundled agent, and its nodes. */
export function agentRecord(agents: Pick<AgentCatalog, 'get'>, partition: string, graphId: string): { graph: Record<string, unknown>; nodes: unknown[] } | null {
  const spec = agents.get(partition, graphId);
  if (!spec) return null;
  const { nodes, ...graph } = spec;
  return { graph: { ...graph, customerId: graphId.startsWith(BUNDLED_PREFIX) ? 'System' : partition }, nodes };
}

/**
 * The engine sidecar as the app runs it (P-UA-43): the pinned package, the vendor gateway over the
 * vault's keys, the host socket with the coding and MCP ports, the Seatbelt profile, and the
 * supervisor that starts and keeps it. Null when this build runs no engine.
 */
export function engineApp(deps: EngineAppDeps): EngineApp | null {
  const pinned = enginePin(deps);
  if (!pinned) return null;
  const { pin, testDir, source } = pinned;
  const dataDir = path.join(deps.userData, 'engine-data');
  const downloadedModels = path.join(deps.userData, 'models');
  // The engine reads granite from <modelsDir>/<model id>/: the downloaded copy when there is one, else the bundled one.
  const modelsDir = fs.existsSync(path.join(downloadedModels, ENGINE_EMBEDDING_MODEL, 'manifest.json')) ? downloadedModels : deps.bundledModels;
  const holder: { supervisor: EngineSupervisor | null } = { supervisor: null };
  const items = new EngineItems((request) => {
    if (!holder.supervisor) return Promise.reject(new Error('The engine is not running.'));
    return holder.supervisor.request(request);
  }, async (partition, connectors) => {
    // Without the Build store's rows, a partition that lists none may have some.
    if (connectors.length || buildStoreImported(dataDir)) await deps.connectorsLoaded?.(partition, connectors);
  });
  const packages = new EnginePackages({ dir: path.join(deps.userData, 'engine', 'packages'), feedUrl: deps.feedUrl, log: deps.log, inUse: () => holder.supervisor?.runningRoot ?? null });
  const vault = testKeys(deps) ?? deps.vault;
  const keys = vendorKeys(vault);
  const secrets = (): string[] => [holder.supervisor?.token, ...gateway.keysSeen()].filter((s): s is string => !!s);
  const engineLog = new RunnerLog(path.join(deps.logsDir, 'engine.log'), () => [...deps.otherSecrets(), ...secrets()]);
  const testHttp = !deps.isPackaged && deps.env.GENFLOWLY_TEST_GATEWAY_HTTP === '1';
  const gateway = new VendorGateway({
    key: (namespace, partition, vendor) => keys.get(namespace, partition, vendor),
    log: deps.log,
    unreachable: () => deps.vendorUnreachable?.(),
    bases: vendorBases(deps.env, !deps.isPackaged),
    allowLoopbackHttp: testHttp,
  });
  const connectorGateway = new ConnectorGateway({
    items, held: deps.connectors, keys: deps.connectorKeys, addressGate: deps.addressGate, drafts: deps.connectorDrafts, tickets: deps.connectorTickets,
    remote: deps.connectorRemote, inUse: deps.inUse, kept: (value) => gateway.scrubAlso(value), busy: () => holder.supervisor?.callStarted() ?? (() => undefined), log: deps.log,
  });
  const host = new EngineHost({
    gateway,
    connectorGateway,
    connectorKeys: heldKeyNames(deps.connectorKeys, deps.inUse),
    coding: localCodingPort({ jobs: deps.localJobs, store: deps.store, items, connectors: deps.connectors, stopJob: deps.stopJob }),
    mcp: localMcpPort({
      items,
      secrets: deps.mcpSecrets,
      env: deps.serverEnv,
      gate: deps.localServerGate,
      call: async (server, env, tool, args) => {
        const client = await connectLocal(server, env);
        try {
          const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: MCP_TIMEOUT_MS });
          return {
            content: Array.isArray(result.content) ? result.content : [],
            isError: result.isError === true,
            ...(result.structuredContent !== undefined && { structuredContent: result.structuredContent }),
          };
        } finally {
          await client.close().catch(() => undefined);
        }
      },
    }),
    keys: vaultKeysPort(vault, (value) => gateway.scrubAlso(value)),
    ...(deps.deviceKey && deps.runnerId && {
      wrappedKeys: wrappedKeysPort({
        vault,
        deviceId: deps.runnerId,
        privateKey: deps.deviceKey,
        syncing: () => deps.syncing(),
        inUse: deps.inUse,
        notice: (code, params) => deps.notice?.(code, params),
        kept: (value) => gateway.scrubAlso(value),
        log: deps.log,
      }),
    }),
    ...(deps.vendorKeyUpload && {
      uploadKeys: (partition, items) => new VendorKeyUploader({ ...deps.vendorKeyUpload!, keys, addressOf: (of, vendor) => partitions.keyAddress(of, vendor), log: deps.log }).upload(partition, items),
    }),
    ...(deps.keysNotTaken && { keysNotTaken: deps.keysNotTaken }),
    ...(deps.agents && { agents: { get: (partition, graphId) => agentRecord(deps.agents!, partition, graphId) } }),
    ...(deps.cloud && deps.runnerId && { cloud: new CloudGateway({ ...deps.cloud, runnerId: deps.runnerId, log: deps.log, allowLoopbackHttp: testHttp }) }),
    ...(deps.syncStatus && { syncStatus: deps.syncStatus }),
    ...(deps.syncKeys && { syncKeys: deps.syncKeys }),
    ...(deps.macKeys && { macKeys: deps.macKeys }),
    runActive: (active) => holder.supervisor?.runActive(active),
    crashReport: (envelope) => deps.crashReports?.forward(envelope),
    knownPartition: (partition) => partition === LOCAL_PARTITION || deps.store.accounts().some((account) => account.id === partition),
    log: deps.log,
  });
  // A source tree is sandboxed as a package is: what the profile refuses shows before a release (UA-829).
  const sandboxOff = !deps.isPackaged && deps.env.GENFLOWLY_TEST_ENGINE_SANDBOX === '0';
  const supervisor = new EngineSupervisor({
    version: pin.version,
    userData: deps.userData,
    dataDir,
    modelsDir,
    downloadedModelsDir: downloadedModels,
    prepare: async (progress) => {
      snapshotBuildStoreOnce(deps.store, dataDir, deps.log);
      if (source) return { root: source.root, packaged: false, python: source.python };
      if (testDir) return { root: testDir, packaged: false };
      const prepared = await packages.prepare(pin, progress);
      const others = packages.prune([pin.version, ...newerThan(pin.version, packages)]);
      if (others.length) deps.log('engine versions pruned', { count: others.length });
      return prepared;
    },
    host,
    ...(!sandboxOff && {
      sandbox: (spec, sockets, engine) => sandboxed(spec, { home: deps.home, engineRoot: engine.root, dataDir, modelsDirs: [downloadedModels, deps.bundledModels], socketDir: sockets.dir }),
    }),
    powerSave: deps.powerSave,
    log: deps.log,
    output: (stream, line) => engineLog.write('engine output', engineOutput(stream, line)),
    online: deps.online,
    crashReports: () => deps.crashReports?.on() ?? false,
    onCrash: (code, signal) => deps.crashReports?.engineExited(code, signal),
  });
  holder.supervisor = supervisor;
  const link: EngineLink = {
    gate: () => gateFor(supervisor.state, supervisor.retryAfterMs()),
    ready: (ms) => supervisor.whenReady(ms),
    open: (request, onResponse) => supervisor.open(request, onResponse),
  };
  const partitions = enginePartitions({ link, request: (request) => supervisor.request(request), log: deps.log, dataDir });
  return {
    pin,
    supervisor,
    packages,
    gateway,
    gate: () => gateFor(supervisor.state, supervisor.retryAfterMs()),
    link,
    items,
    connectorsNow: async (partition) => (buildStoreImported(dataDir) ? items.connectorsNow(partition) : null),
    partitions,
    vendorKeysInCloud: vendorKeysInCloud({ link, request: (request) => supervisor.request(request), log: deps.log }),
    secrets,
    connectorCall: async (partition, connectorId, tool, args, ticket, signal) => {
      const ended = supervisor.callStarted();
      try {
        const reply = await supervisor.request({ ...connectorCallRequest(partition, connectorId, tool, args, ticket), signal });
        const body = JSON.parse(reply.body.toString('utf8') || 'null') as Partial<EngineConnectorAnswer> & { code?: unknown } | null;
        if (reply.status !== 200 || !body || typeof body.text !== 'string') return { text: '', isError: true, code: typeof body?.code === 'string' ? body.code : 'MCP_UNREACHABLE' };
        return { text: body.text, isError: body.isError === true, code: typeof body.code === 'string' ? body.code : null };
      } finally {
        ended();
      }
    },
    exportDiagnostics: async (file) => exportDiagnostics({
      file,
      logsDir: deps.logsDir,
      facts: {
        app: deps.appVersion, engine: pin.version, engineState: supervisor.state.kind,
        engineFailure: supervisor.state.kind === 'failed' ? supervisor.state.code : null,
        macOS: deps.macOS, arch: deps.arch,
      },
      secrets: [...deps.otherSecrets(), ...secrets()],
      counters: await searchCounters(supervisor),
    }),
    stop: async () => {
      await supervisor.stop();
      gateway.close();
    },
  };
}

/** The engine versions on this Mac above the pinned one: a download ahead of an app update, kept for it. */
function newerThan(version: string, packages: EnginePackages): string[] {
  const parts = (v: string) => v.split('.').map(Number);
  const above = (a: string, b: string) => {
    const [x, y] = [parts(a), parts(b)];
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
    return false;
  };
  return packages.versions().filter((v) => above(v, version));
}
