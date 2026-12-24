import path from 'path';
import { MCP_TIMEOUT_MS, renderHeaders } from '../connectors/mcpRemote';
import type { HeldConnectors } from '../connectors/held';
import type { EngineGate } from '../facade/facade';
import { LogFields, RunnerLog } from '../runner/log';
import type { LocalJobApi } from '../runner/localJobApi';
import { connectLocal } from '../runner/mcp-bridge/localServer';
import { MemoryVault, Secrets, SecretStore, vendorKeys } from '../runner/secrets';
import { BuildStore, LOCAL_PARTITION } from '../store/buildStore';
import { exportDiagnostics } from './diagnostics';
import { ConnectorTarget, operationOrigins, VendorGateway, vendorBases } from './gateway';
import { EngineHost } from './hostServer';
import { EnginePackages, EnginePin, readPin } from './package';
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
  localJobs: LocalJobApi;
  /** Ends a job's CLI, as the job loop does on Stop. */
  stopJob(jobId: string): void;
  mcpSecrets: SecretStore;
  connectors: HeldConnectors;
  /** The environment a Mac-run server starts from (the login shell's PATH and the basics). */
  serverEnv(): Promise<Record<string, string>>;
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

/**
 * The pin this build runs: resources/engine/engine.json, or in an unpackaged app under test a tree
 * of its own (GENFLOWLY_TEST_ENGINE_DIR, the fake sidecar), run unchecked. Null when there is
 * neither: this build runs no engine, and nothing of it starts.
 */
export function enginePin(deps: Pick<EngineAppDeps, 'isPackaged' | 'env' | 'appDir'>): { pin: EnginePin; testDir: string | null } | null {
  const testDir = !deps.isPackaged ? deps.env.GENFLOWLY_TEST_ENGINE_DIR : undefined;
  if (testDir) return { pin: { version: deps.env.GENFLOWLY_TEST_ENGINE_VERSION || '0.0.1', manifestSha256: '0'.repeat(64) }, testDir };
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

/** A connector the partition holds, as the gateway calls it: an MCP server at its address with its headers, or an OpenAPI connector's origins. */
async function connectorTarget(connectors: HeldConnectors, partition: string, id: string): Promise<ConnectorTarget | null> {
  const held = connectors.held(partition, id);
  if (!held) return null;
  const credentials = await connectors.credentials(held);
  if (credentials === null) return null;
  try {
    if (held.kind === 'mcp') {
      const base = new URL(held.ref);
      return { base, origins: [base.origin], headers: renderHeaders(held.headers, credentials), credentials };
    }
    const origins = operationOrigins(held.operations);
    return origins.length ? { base: new URL(origins[0]), origins, headers: {}, credentials } : null;
  } catch {
    return null;
  }
}

/**
 * The engine sidecar as the app runs it (P-UA-43): the pinned package, the vendor gateway over the
 * vault's keys, the host socket with the coding and MCP ports, the Seatbelt profile, and the
 * supervisor that starts and keeps it. Null when this build runs no engine.
 */
export function engineApp(deps: EngineAppDeps): EngineApp | null {
  const pinned = enginePin(deps);
  if (!pinned) return null;
  const { pin, testDir } = pinned;
  const dataDir = path.join(deps.userData, 'engine-data');
  const modelsDir = path.join(deps.userData, 'models');
  const holder: { supervisor: EngineSupervisor | null } = { supervisor: null };
  const packages = new EnginePackages({ dir: path.join(deps.userData, 'engine', 'packages'), feedUrl: deps.feedUrl, log: deps.log, inUse: () => holder.supervisor?.runningRoot ?? null });
  const vault = testKeys(deps) ?? deps.vault;
  const keys = vendorKeys(vault);
  const secrets = (): string[] => [holder.supervisor?.token, ...gateway.keysSeen()].filter((s): s is string => !!s);
  const engineLog = new RunnerLog(path.join(deps.logsDir, 'engine.log'), () => [...deps.otherSecrets(), ...secrets()]);
  const testHttp = !deps.isPackaged && deps.env.GENFLOWLY_TEST_GATEWAY_HTTP === '1';
  const gateway = new VendorGateway({
    key: (namespace, partition, vendor) => keys.get(namespace, partition, vendor),
    connector: (partition, id) => connectorTarget(deps.connectors, partition, id),
    log: deps.log,
    bases: vendorBases(deps.env, !deps.isPackaged),
    allowLoopbackHttp: testHttp,
  });
  const host = new EngineHost({
    gateway,
    coding: localCodingPort({ jobs: deps.localJobs, store: deps.store, connectors: deps.connectors, stopJob: deps.stopJob }),
    mcp: localMcpPort({
      store: deps.store,
      secrets: deps.mcpSecrets,
      env: deps.serverEnv,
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
    runActive: (active) => holder.supervisor?.runActive(active),
    crashReport: (envelope) => deps.crashReports?.forward(envelope),
    knownPartition: (partition) => partition === LOCAL_PARTITION || deps.store.accounts().some((account) => account.id === partition),
    log: deps.log,
  });
  const sandboxOff = !deps.isPackaged && deps.env.GENFLOWLY_TEST_ENGINE_SANDBOX === '0';
  const supervisor = new EngineSupervisor({
    version: pin.version,
    userData: deps.userData,
    dataDir,
    modelsDir,
    prepare: async (progress) => {
      if (testDir) return { root: testDir, packaged: false };
      const prepared = await packages.prepare(pin, progress);
      const others = packages.prune([pin.version, ...newerThan(pin.version, packages)]);
      if (others.length) deps.log('engine versions pruned', { count: others.length });
      return prepared;
    },
    host,
    ...(!sandboxOff && {
      sandbox: (spec, sockets, engine) => sandboxed(spec, { home: deps.home, engineRoot: engine.root, dataDir, modelsDirs: [modelsDir, deps.bundledModels], socketDir: sockets.dir }),
    }),
    powerSave: deps.powerSave,
    log: deps.log,
    output: (stream, line) => engineLog.write('engine output', { stream, line }),
    online: deps.online,
    crashReports: () => deps.crashReports?.on() ?? false,
    onCrash: (code, signal) => deps.crashReports?.engineExited(code, signal),
  });
  holder.supervisor = supervisor;
  return {
    pin,
    supervisor,
    packages,
    gateway,
    gate: () => gateFor(supervisor.state, supervisor.retryAfterMs()),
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
