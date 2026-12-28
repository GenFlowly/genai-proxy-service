import fs from 'fs';
import path from 'path';
import { ADDRESS_DENIED, ADDRESS_REFUSED, checkServer, ConnectorCallError, KEY_DENIED, MCP_TIMEOUT_MS, type Permit, type RemoteOptions, renderHeaders } from '../connectors/mcpRemote';
import type { HeldConnectors } from '../connectors/held';
import { operationOrigins } from '../connectors/origins';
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
import { ConnectorTarget, VendorGateway, vendorBases } from './gateway';
import { VendorKeyUploader } from '../sync/vendorKeyUpload';
import { wrappedKeysPort } from './deviceKeys';
import { AccountSession, EngineHost } from './hostServer';
import { EnginePartitions, enginePartitions, vendorKeyNames, type VendorKeysOf } from './partitions';
import { ENGINE_EMBEDDING_MODEL } from './search';
import { EnginePackages, EnginePin, readPin } from './package';
import { AfterLoad, EngineItems, ItemSource, type ListedConnector } from './items';
import { localCodingPort, localMcpPort, vaultKeysPort } from './ports';
import { sandboxed } from './sandbox';
import { EngineState, EngineSupervisor, PowerSave } from './supervisor';

/** Where the app keeps the pin it was built with: resources/engine/engine.json, inside app.asar once packaged. */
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
  /** The account's session for the sidecar's own calls to our API (UA-630): a fresh token while signed in to that partition, else null. */
  account?(partition: string): Promise<AccountSession | null>;
  /** Our API refused the partition's bearer (the sync client's 401): the identity drops it. */
  tokenRejected?(partition: string): Promise<void> | void;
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
  /** Whether a "Sync this Mac" runs, while which no key comes down. */
  syncing(): boolean;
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
  /** Whether an MCP connector may reach a server at a private address: the person's approval on this Mac (UA-801). */
  addressGate: Pick<ConnectorAddressGate, 'allow'>;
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
  /** The partition's vendor keys the cloud has a copy of, and those the sidecar has a row of. */
  vendorKeysInCloud: VendorKeysOf;
  vendorKeysNamed: VendorKeysOf;
  /** Every secret the engine side holds now: the launch's token and the keys the gateway has read. */
  secrets(): string[];
  /** Writes the diagnostics zip to the file given (the save panel's); returns it. */
  exportDiagnostics(file: string): Promise<string>;
  stop(): Promise<void>;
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

/**
 * A connector the partition holds, as the gateway calls it: an MCP server at its address with its
 * headers, or an OpenAPI connector's origins. The connectors are the engine's (`items`, loaded first).
 * An MCP server may be on a private network the person allowed here; an API connector's never is, as
 * in a coding run (httpTool.ts). Neither gets its key sent anywhere the person didn't allow it to go,
 * nor a key that changed since the call began (UA-663).
 */
export async function connectorTarget(
  deps: { connectors: HeldConnectors; items: Pick<ItemSource, 'load'>; addressGate: Pick<ConnectorAddressGate, 'allow'>; remote?: RemoteOptions },
  partition: string, id: string,
): Promise<ConnectorTarget | null> {
  const { connectors, items, addressGate, remote } = deps;
  await items.load(partition);
  const held = connectors.held(partition, id);
  if (!held) return null;
  const key = await connectors.key(held);
  if (key === null) return null;
  const { credentials } = key;
  const permitFor = (signal?: AbortSignal): Permit => async (server) => {
    if (held.kind !== 'mcp' && !server.isPublic) throw new ConnectorCallError(ADDRESS_REFUSED, { host: new URL(server.origin).hostname });
    let until = '';
    const asked = { ...server, partition, connectorId: held.id, name: held.label, credentialRef: held.credentialRef };
    const allowed = await addressGate.allow(asked, 'agent', { signal, refused: (refused) => { if (refused.why === 'denied') until = refused.until.toISOString(); } });
    if (until) throw new ConnectorCallError(server.isPublic ? KEY_DENIED : ADDRESS_DENIED, { address: server.origin, until });
    return allowed;
  };
  const reach = async (origin: URL, caller?: AbortSignal) => {
    const { addresses } = await checkServer(origin.origin, permitFor(caller), remote);
    if (!key.unchanged()) throw new ConnectorCallError('MCP_NOT_CONNECTED');
    return addresses;
  };
  try {
    if (held.kind === 'mcp') {
      const base = new URL(held.ref);
      return { base, origins: [base.origin], headers: renderHeaders(held.headers, credentials), credentials, reach };
    }
    const origins = operationOrigins(held.operations);
    return origins.length ? { base: new URL(origins[0]), origins, headers: {}, credentials, reach } : null;
  } catch {
    return null;
  }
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
    connector: (partition, id) => connectorTarget({ connectors: deps.connectors, items, addressGate: deps.addressGate, remote: { allowLoopbackHttp: testHttp } }, partition, id),
    log: deps.log,
    bases: vendorBases(deps.env, !deps.isPackaged),
    allowLoopbackHttp: testHttp,
  });
  const host = new EngineHost({
    gateway,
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
        notice: (code, params) => deps.notice?.(code, params),
        kept: (value) => gateway.scrubAlso(value),
        log: deps.log,
      }),
    }),
    ...(deps.vendorKeyUpload && {
      uploadKeys: (partition, items) => new VendorKeyUploader({ ...deps.vendorKeyUpload!, keys, log: deps.log }).upload(partition, items),
    }),
    ...(deps.agents && { agents: { get: (partition, graphId) => agentRecord(deps.agents!, partition, graphId) } }),
    ...(deps.account && { account: deps.account }),
    ...(deps.tokenRejected && { tokenRejected: deps.tokenRejected }),
    ...(deps.syncStatus && { syncStatus: deps.syncStatus }),
    ...(deps.syncKeys && { syncKeys: deps.syncKeys }),
    ...(deps.macKeys && { macKeys: deps.macKeys }),
    runActive: (active) => holder.supervisor?.runActive(active),
    crashReport: (envelope) => deps.crashReports?.forward(envelope),
    knownPartition: (partition) => partition === LOCAL_PARTITION || deps.store.accounts().some((account) => account.id === partition),
    log: deps.log,
  });
  // A source tree runs unsandboxed: its interpreter and packages live in a venv the profile doesn't open.
  const sandboxOff = !deps.isPackaged && (!!source || deps.env.GENFLOWLY_TEST_ENGINE_SANDBOX === '0');
  const supervisor = new EngineSupervisor({
    version: pin.version,
    userData: deps.userData,
    dataDir,
    modelsDir,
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
    output: (stream, line) => engineLog.write('engine output', { stream, line }),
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
  return {
    pin,
    supervisor,
    packages,
    gateway,
    gate: () => gateFor(supervisor.state, supervisor.retryAfterMs()),
    link,
    items,
    connectorsNow: async (partition) => (buildStoreImported(dataDir) ? items.connectorsNow(partition) : null),
    partitions: enginePartitions({ link, request: (request) => supervisor.request(request), log: deps.log }),
    vendorKeysInCloud: vendorKeyNames({ link, request: (request) => supervisor.request(request), log: deps.log }, 'keys-in-cloud'),
    vendorKeysNamed: vendorKeyNames({ link, request: (request) => supervisor.request(request), log: deps.log }, 'vendor-keys'),
    secrets,
    exportDiagnostics: async (file) => exportDiagnostics({
      file,
      logsDir: deps.logsDir,
      facts: {
        app: deps.appVersion, engine: pin.version, engineState: supervisor.state.kind,
        engineFailure: supervisor.state.kind === 'failed' ? supervisor.state.code : null,
        macOS: deps.macOS, arch: deps.arch,
      },
      secrets: [...deps.otherSecrets(), ...secrets()],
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
