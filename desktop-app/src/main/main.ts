import { app, autoUpdater, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, powerMonitor, powerSaveBlocker, protocol, safeStorage, session, shell, Tray, utilityProcess } from 'electron';
import { promises as dns } from 'dns';
import fs from 'fs';
import type { SQLInputValue } from 'node:sqlite';
import os from 'os';
import path from 'path';
import { buildRankedContextPack, describeContextPack } from '../agent-data/contextPack';
import { checkLearnedNotes, describeLearned, learnedNotesInstruction, snapshotLearned } from '../agent-data/learnedNotes';
import { RunRecorder } from '../agent-data/runRecord';
import { titleFrom } from '../agent-data/importers/types';
import { ImportJob, WorkerHandle } from '../agent-data/importJob';
import { importers } from '../agent-data/importers/registry';
import type { Vendor } from '../agent-data/model';
import { FACADE_CODES, hostToken, LOCAL_PARTITION, partitionOf, type HostUser } from '../facade/types';
import { thisDevice } from '../connectors/device';
import { HeldConnectors } from '../connectors/held';
import { CONNECTOR_KEY_ADDRESSES_FILE, ConnectorKeys, keyUser } from '../connectors/keys';
import { OLD_CONNECTOR_KEYS_FILE, OldConnectorKeys, oldKeyNames, OldKeysList, UnusedKeys } from '../connectors/oldKeys';
import type { RemoteOptions } from '../connectors/mcpRemote';
import { AgentDataPaths } from '../agent-data/paths';
import { AgentDataService, ExistingServer } from '../agent-data/service';
import { AgentDataStore } from '../agent-data/store';
import { TerminalSwitch } from '../agent-data/terminalSwitch';
import { AgentDataWatcher } from '../agent-data/watcher';
import type { FromWorker, ToWorker } from '../agent-data/workerProtocol';
import { createClaudeCodeAdapter } from '../adapters/claude-code';
import { createFacade } from '../facade/facade';
import { EngineApp, engineApp } from '../engine/app';
import { ConnectorDrafts, ConnectorTickets } from '../engine/connectorGateway';
import { EngineSync } from '../engine/sync';
import { diagnosticsFileName, exportDiagnostics } from '../engine/diagnostics';
import { cleanEarlierLogs } from '../engine/engineLog';
import { IDENTITY_HEADER } from '../engine/auth';
import { identityHeader } from '../engine/contract';
import { serverEnv } from '../runner/mcp-bridge/localServer';
import { accountGone, accountSignedOut, afterPull, afterSidecarSync, attachableAddresses, forgetPartition, type KeptHere } from './forgetting';
import { NetCache, uncached } from './netCache';
import { endPageSessions } from './pageSessions';
import { AskedSignOut, keysLeaving } from './signOut';
import { CONNECTOR_ADDRESS_APPROVALS_FILE, ConnectorAddressApprovals, ConnectorAddressGate } from '../runner/mcp-bridge/addressApproval';
import { LOCAL_SERVER_APPROVALS_FILE, LocalServerApprovals, LocalServerGate } from '../runner/mcp-bridge/localApproval';
import { LOCAL_LEVELS_FILE, LocalLevels } from '../runner/localLevels';
import { serverCall, serverGet } from '../facade/forward';
import type { ConnectorHandlerDeps } from '../facade/handlers/connectors';
import { AgentCatalog, loadBundledAgents } from '../facade/handlers/agents';
import { LocalOrchestrator } from '../facade/orchestrator/orchestrator';
import { HandlerRegistry } from '../facade/registry';
import { relayHandler } from '../facade/relay';
import { buildRoutes } from '../facade/routes';
import { vaultHalf } from '../facade/vaultHalf';
import { knownIdsFrom, wireBuildHandlers } from '../facade/wiring';
import { BuildStore } from '../store/buildStore';
import { type AfterLoad, type ItemSource, storeItems, SwitchedItems } from '../engine/items';
import { BuildStoreTooNewError } from '../store/migrations';
import { createCodexAdapter } from '../adapters/codex';
import { createOpenCodeAdapter } from '../adapters/opencode';
import { AdapterRegistry } from '../adapters/registry';
import { LocalCall, onThisMac, RunnerApi, ServerLists } from '../runner/api';
import { JobLoop } from '../runner/jobLoop';
import { JobSource } from '../runner/jobSource';
import { JsonFile } from '../runner/jsonFile';
import { LocalJobApi } from '../runner/localJobApi';
import { McpHost, sweepRunFolders } from '../runner/mcp-bridge/host';
import { engineSearcher, memoryRecall } from '../runner/mcp-bridge/recallSearcher';
import { testLocalServer } from '../runner/mcp-bridge/localServer';
import { localServers, serverOptions } from '../runner/mcpServers';
import { after, keychainOnly, LegacyKeychainSecrets, mcpSecretNames, mcpSecrets, MemorySecrets, moveLegacySecrets, SecretNames, Secrets, SECRETS_FILE, SecretStore, SecretVault, vendorKeysOf } from '../runner/secrets';
import { cliEnv } from '../adapters/cliProcess';
import { loginShellPath, resolveCli } from '../adapters/shellPath';
import { AGENT_TOOLS_FILE, AgentConnections, claudeCodeReader, codexReader, isHarness, type LearnedTools, openCodeReader } from '../agentConnections';
import { agentHomes } from '../agentHomes';
import { describeError, LogFields, RunnerLog } from '../runner/log';
import { Runner, RunnerState, stateLabel } from '../runner/runner';
import { TokenCapture } from '../runner/tokenCapture';
import { folderExists, Workspaces } from '../runner/workspaces';
import { ModelDownloader } from '../models/modelDownloader';
import { installedModels } from '../models/registry';
import { accountEmbedding, ENGINE_EMBEDDING_MODEL, EngineCaller, EngineSearch, PauseReason } from '../engine/search';
import { AgentDataFeed } from '../agent-data/searchFeed';
import type { Attachable, LocalAttach } from '../sync/attach';
import { attachableConnectorKeys, attachableVendorKeys, type ConnectorsNow } from '../sync/attachKeys';
import { SyncClient } from '../sync/syncClient';
import { afterEachRun, KeyUploader } from '../sync/keyUpload';
import { AttachOffer, SyncEngine, ThisMac } from '../sync/syncEngine';
import { AppearanceSetting } from './appearance';
import { APP_SECRET_NAMES, AppSecrets, AppSecretStore, MemoryAppSecrets } from './appSecrets';
import { accountDeleted, type AccountKeys, DEVICE_REVOKED_CODE, DeviceRegistrar } from './devices';
import { attachmentContentId, openAttachment } from './attachmentOpen';
import { createAppSchemeHandler, registerAppScheme } from './appScheme';
import { Auth0Client } from './auth0';
import { type CallRecord, recorded } from './callRecord';
import { Connectivity } from './connectivity';
import { announcedIdentity, bridgeCallAllowed, fromSettingsPage, mainWindowPreferences, NoticeListening, registerNoticeListening, registerSettingsBridge, sendAttachOffer, sendConnectivity, sendEngineState, sendIdentity, sendModelDownload, sendNotice, sendSearchStatus, sendSyncStatus, sendUpdate, settingsBridge, type SyncBridge } from './bridge';
import { readAttachmentOrigins, readBuildTarget, readCommandDomains, readSentryDsn, targetAppName } from './buildTarget';
import { CrashReporter, CrashReportsSetting } from './crashReports';
import { sentrySdk, startSentry } from './sentry';
import { BrowserSignIn, parseSignInRequest, signInFailedPage, signInWaitingPage, SignInRequest } from './browserSignIn';
import { APP_SCHEME, APP_SCHEME_ORIGIN, AppConfig, BuildTarget, resolveConfig, SIGN_IN_CALLBACK_PORT, SIGN_IN_REDIRECT_URI, WEB_BUILD_RESOURCE } from './config';
import { dockIcon } from './dockIcon';
import { ElectronJobDialogs, UpdateRequiredDialog } from './electronDialogs';
import { FakeAutoUpdater } from './fakeAutoUpdater';
import { holdSize, Presence, readHidden, windowOptions } from './hidden';
import { EMPTY_IDENTITY_RECORD, IdentityRecord, IdentityService, SignOutEffects } from './identity';
import { loadErrorPage } from './loadError';
import { TrayActions, trayIconName, trayMenuTemplate, trayToolTip } from './tray';
import { AppearanceMenu, buildMenuTemplate, IdentityMenu, PageMenu, SyncMenu } from './menu';
import { navigateTo, OpenOptions, pageUrl } from './navigation';
import { fileRunnerIdStore, getOrCreateRunnerId } from './runnerId';
import { ExternalOpener, guardAppScheme, guardNavigation, originOf, permissionHandler } from './security';
import { AutoUpdaterLike, Updater, UpdateState } from './updater';
import { LocalUpdateFiles } from './updateFiles';
import { buildUserAgent, desktopMarker } from './userAgent';

// Looked up on every call, so end-to-end tests can replace shell.openExternal in this process.
const opener: ExternalOpener = { openExternal: (url) => shell.openExternal(url) };

const ASSETS = path.join(__dirname, '..', '..', 'assets');
/** The embedding model bundled with the app: Resources/models in the bundle, resources/models in a checkout (UA-469). */
const BUNDLED_MODELS = app.isPackaged ? path.join(process.resourcesPath, 'models') : path.join(__dirname, '..', '..', 'resources', 'models');

const BUILD_TARGET = readBuildTarget(path.join(__dirname, '..'), app.isPackaged);
/** How long without a key press or a click before nobody counts as at this Mac to answer a run's dialog. */
const ATTENDED_IDLE_SEC = 5 * 60;

/** The fake home an unpackaged app under test reads the coding agents' files from (GENFLOWLY_AGENT_SOURCES_HOME). */
const testAgentHome = (): string | undefined => (!app.isPackaged ? process.env.GENFLOWLY_AGENT_SOURCES_HOME : undefined);

/** Where the coding agents keep their files on this Mac, for the import, the Terminal switch, the connection lists and the run start alike. */
function realAgentHomes(): ReturnType<typeof agentHomes> {
  const fake = testAgentHome();
  return agentHomes(process.env, fake ?? os.homedir(), !!fake);
}
/** Hidden test mode (UA-466): nothing on screen, packaged or not. Every window, the Dock and the menu bar item go through it. */
const presence = new Presence(readHidden(process.env, process.argv), app);

/**
 * Runs the app under its target's name, before anything reads a path: Electron names the profile
 * and the logs folder after the app, and the Keychain item for its secrets when it first needs it.
 * A profile given with --user-data-dir keeps its logs too.
 */
function useTargetName(target: BuildTarget): void {
  const name = targetAppName(app.getName(), target);
  const givenProfile = app.commandLine.hasSwitch('user-data-dir');
  if (name !== app.getName()) {
    app.setName(name);
    if (!givenProfile) app.setPath('userData', path.join(app.getPath('appData'), name));
  }
  if (givenProfile) app.setAppLogsPath(path.join(app.getPath('userData'), 'logs'));
  else app.setAppLogsPath();
}

useTargetName(BUILD_TARGET);
// The page's own scheme must be privileged before the app is ready (UA-443).
registerAppScheme(protocol);

// Tests give each run its own profile, logs included. A packaged app always uses the standard one.
if (!app.isPackaged && process.env.GENFLOWLY_USER_DATA_DIR) {
  app.setPath('userData', process.env.GENFLOWLY_USER_DATA_DIR);
  app.setAppLogsPath(path.join(process.env.GENFLOWLY_USER_DATA_DIR, 'logs'));
}

// Crash reports (UA-627), started before anything else can fail; the secrets to scrub and the engine's version join once known.
let crashSecrets = (): readonly (string | null | undefined)[] => [];
let crashEngineVersion = '';
const crashReports = new CrashReportsSetting(new JsonFile(path.join(app.getPath('userData'), 'crash-reports.json'), () => ({})));
const crashReporter = new CrashReporter({
  sdk: sentrySdk,
  setting: crashReports,
  context: () => ({
    roots: [app.getAppPath(), process.resourcesPath, path.join(app.getPath('userData'), 'engine')],
    home: os.homedir(),
    secrets: crashSecrets(),
    tags: { app: app.getVersion(), engine: crashEngineVersion, target: BUILD_TARGET },
  }),
});
startSentry({ dsn: readSentryDsn(path.join(__dirname, '..'), app.isPackaged), release: `unbiase-code@${app.getVersion()}`, environment: BUILD_TARGET, reporter: crashReporter });
app.on('render-process-gone', (_event, _contents, details) => crashReporter.processGone({ kind: 'renderer', reason: details.reason, exitCode: details.exitCode }));
app.on('child-process-gone', (_event, details) => crashReporter.processGone({ kind: 'child', reason: details.reason, exitCode: details.exitCode, type: details.type }));

// Held for the app's life: a tray the garbage collector takes leaves the menu bar.
let tray: Tray | null = null;
// The web app's window; the run dialog and the secret window are others.
let mainWindow: BrowserWindow | null = null;
/** Set once a quit is under way: a page's beforeunload no longer holds a window open. */
let quitRequested = false;
// Read by the main window, whose page mustn't keep it open while a restart installs an update.
let updater: Updater | null = null;
// Who the app is; the window's sign-in goes through it (UA-446). Left null on the live site, where the page signs in itself and the menus show the runner alone.
let identity: IdentityService | null = null;
// The person's own sign-out, the menus' and the page's: it asks before keys go.
let askedSignOut: AskedSignOut | null = null;
// The window's browser sign-in, when a window is open: the identity service collects the code through it.
let browserSignIn: BrowserSignIn | null = null;
// The Build store's mirror to the account (UA-458); its status shows in the menu bar.
let syncEngine: SyncEngine | null = null;
// The sync client in the sidecar (UA-630), while this build runs an engine: the TypeScript engine above then stays stopped.
let engineSync: EngineSync | null = null;
// The Build store, one handle for the facade's handlers, the local runs and the sync engine, so every local write is heard.
let buildStore: BuildStore | null = null;
// View › Appearance (UA-521): kept across launches, applied through nativeTheme.
let appearance: AppearanceSetting | null = null;
// Makes the app menu again once Appearance changes.
let refreshAppMenu: (() => void) | null = null;
// Help › Export Diagnostics…, once the runner has started.
let exportDiagnosticsFromMenu: (() => void) | null = null;
// Whether the window's page hears the notices; another page in it hasn't said so yet.
let noticeListening: NoticeListening | null = null;
// The facade, once made: the main process's own calls as This Mac go through it, as the page's do (P-UA-41).
let pageApi: ((raw: Request) => Promise<Response>) | null = null;
// runner.log's writer, once the runner has started: for what the window does with the page's requests.
let pageLog: ((event: string, fields: LogFields) => void) | null = null;
// The page's calls under a host identity (UA-610), `METHOD pattern` without ids: answered by the sidecar, by the route table for what
// the sidecar leaves to the app (not relayed), or by the table after the sidecar didn't serve it (a fallback). `calls` counts the relays.
const relayRoutes = { engine: new Set<string>(), app: new Set<string>(), table: new Set<string>(), calls: 0 };
// What each call was answered, query and code included, in an unpackaged app: for the end-to-end suites, never logged.
const pageCalls: CallRecord[] = [];
// The attachments the page opened this run, as files handed to the Mac (UA-622).
const openedAttachments: string[] = [];

/** The headers of an API call the app makes itself, as the page's own are: for the account in use, This Mac without one. */
const callHeaders = () => ({ authorization: `Bearer ${hostToken((identity && partitionOf(identity.state)) ?? LOCAL_PARTITION)}`, 'content-type': 'application/json' });

/** One of the page's API calls, answered in-process by the facade. */
const localCall: LocalCall = async (method, apiPath, body) => {
  const api = pageApi;
  if (!api) return { status: 503, body: null };
  const response = await api(new Request(`${APP_SCHEME}://app${apiPath}`, {
    method,
    headers: callHeaders(),
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }));
  const text = await response.text().catch(() => '');
  return { status: response.status, body: parseJson(text) };
};

/** The sync's lines for the menu bar: offline while the account is cached or our API can't be reached, with what waits. */
function syncMenu(): SyncMenu | undefined {
  const status = engineSync?.status() ?? syncEngine?.status();
  if (!status || !status.account) return undefined;
  return { offline: !status.online, pending: status.pendingCount };
}

function showWindow(): void {
  if (mainWindow) presence.show(mainWindow);
}

/**
 * Opens one of the web app's pages, from File, Settings… or the menu bar. The menus are made before the
 * window, and the window may have been closed since, so it is looked up here and made again if gone.
 */
function openPage(config: AppConfig, pagePath: string, options: OpenOptions = {}): void {
  const window = mainWindow;
  if (!window || window.isDestroyed()) {
    createMainWindow(config, pageUrl(pagePath, config.startUrl));
    return;
  }
  showWindow();
  void navigateTo(window.webContents, pagePath, config, options);
}

/** The appearance View offers (UA-521). */
function pageMenu(): PageMenu {
  const setting = appearance;
  const appearanceMenu: AppearanceMenu | undefined = setting ? { current: setting.current, set: (value) => { setting.set(value); refreshAppMenu?.(); } } : undefined;
  return { appearance: appearanceMenu };
}

/** The identity's menu lines and actions; a sign-in asked from a menu shows the window, where the waiting page is. */
function identityMenu(): IdentityMenu | undefined {
  const service = identity;
  if (!service) return undefined;
  return {
    identity: service.state,
    signIn: () => {
      showWindow();
      void service.signIn().catch(() => undefined);
    },
    signOut: () => void askedSignOut?.run().catch(() => undefined),
  };
}

function showRunnerState(state: RunnerState, update: UpdateState, actions: TrayActions): void {
  if (!tray) tray = presence.tray(() => new Tray(nativeImage.createFromPath(path.join(ASSETS, `${trayIconName(state)}.png`))));
  if (!tray) return;
  tray.setImage(nativeImage.createFromPath(path.join(ASSETS, `${trayIconName(state)}.png`)));
  tray.setToolTip(trayToolTip(app.getName(), state, update, syncMenu()));
  tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate(state, actions, update, identityMenu(), syncMenu())));
}

function showAppMenu(config: AppConfig, updates: Updater, showUpdateRequired: () => void): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate(app.getName(), opener, (pagePath, options) => openPage(config, pagePath, options), {
    state: updates.state,
    act: (action) => void updates.action(action),
    showRequired: showUpdateRequired,
  }, identityMenu(), pageMenu(), { devTools: !app.isPackaged, ...(exportDiagnosticsFromMenu && { exportDiagnostics: exportDiagnosticsFromMenu }) })));
}

/**
 * Squirrel.Mac, Electron's updater. An unpackaged app under test gets the fake instead with
 * GENFLOWLY_TEST_UPDATER=fake, or fake-fail for a download that fails.
 */
function updateBackend(): AutoUpdaterLike {
  const test = app.isPackaged ? undefined : process.env.GENFLOWLY_TEST_UPDATER;
  return test === 'fake' || test === 'fake-fail' ? new FakeAutoUpdater(test === 'fake-fail') : autoUpdater;
}

/**
 * An unpackaged app under test keeps local MCP servers' secrets in memory, from
 * GENFLOWLY_TEST_SECRETS ({"<server id>/<NAME>": "<value>"}), never on the Mac.
 */
function testSecrets(): SecretStore | null {
  if (app.isPackaged || process.env.GENFLOWLY_TEST_SECRETS === undefined) return null;
  const secrets = new MemorySecrets();
  for (const [key, value] of Object.entries(JSON.parse(process.env.GENFLOWLY_TEST_SECRETS) as Record<string, string>)) secrets.values.set(key, value);
  return secrets;
}

/**
 * Every secret the app keeps (UA-463): one vault, `secrets.json` in the profile, each value locked
 * with the app's own safeStorage key. The files earlier versions kept are moved in as it opens;
 * a Keychain key that isn't the Mac's (--use-mock-keychain) locks nothing.
 */
function openVault(log: RunnerLog): SecretVault {
  const mockKeychain = app.isPackaged && app.commandLine.hasSwitch('use-mock-keychain');
  const vault = new SecretVault(path.join(app.getPath('userData'), SECRETS_FILE), keychainOnly(safeStorage, mockKeychain));
  if (vault.migrated.mcp || vault.migrated.app) log.write('secrets moved into the vault', { ...vault.migrated });
  return vault;
}

/**
 * Local MCP servers' secrets: the vault's `mcp` namespace, read by the MCP host and the local server
 * test, and names only for the Settings bridge (UA-232, UA-463). The Keychain items earlier versions
 * kept are moved in first; a profile made for tests leaves them where they are, unless
 * GENFLOWLY_TEST_MOVE_SECRETS asks (a live check). Under GENFLOWLY_TEST_SECRETS both are in memory.
 */
function localSecrets(log: RunnerLog, vault: Secrets): { secrets: SecretStore; names: SecretNames } {
  const test = testSecrets();
  if (test) return { secrets: test, names: test };
  const store = mcpSecrets(vault);
  const names = mcpSecretNames(vault);
  const testProfile = !app.isPackaged && !!process.env.GENFLOWLY_USER_DATA_DIR && process.env.GENFLOWLY_TEST_MOVE_SECRETS !== '1';
  if (testProfile) return { secrets: store, names };
  const moving = moveLegacySecrets(new LegacyKeychainSecrets(), store).then(({ moved, remaining }) => {
    if (moved || remaining) log.write('mcp secrets moved out of the shared Keychain items', { moved, remaining });
  });
  return { secrets: after(moving, store), names };
}

/** The MCP secrets with every keep and removal heard, once done. */
function noticed({ secrets, names }: { secrets: SecretStore; names: SecretNames }, changed: () => void): { secrets: SecretStore; names: SecretNames } {
  const set = (store: SecretNames) => async (serverId: string, name: string, value: string) => {
    await store.set(serverId, name, value);
    changed();
  };
  const remove = (store: SecretNames) => async (serverId: string, name: string) => {
    await store.delete(serverId, name);
    changed();
  };
  return {
    secrets: { get: (serverId, name) => secrets.get(serverId, name), has: (serverId, name) => secrets.has(serverId, name), set: set(secrets), delete: remove(secrets) },
    names: { has: (serverId, name) => names.has(serverId, name), set: set(names), delete: remove(names) },
  };
}

/**
 * An import worker: a utility process running importWorker.js for one vendor. An unpackaged app
 * under test can hold each worker's start back with GENFLOWLY_TEST_IMPORT_DELAY_MS, for an import
 * that is still running when the test acts.
 */
function spawnImportWorker(vendor: Vendor): WorkerHandle {
  const child = utilityProcess.fork(path.join(__dirname, '..', 'agent-data', 'importWorker.js'), [], { serviceName: `Unbiase Code import: ${vendor}` });
  const delayMs = !app.isPackaged ? Number(process.env.GENFLOWLY_TEST_IMPORT_DELAY_MS ?? 0) : 0;
  return {
    send: (message: ToWorker) => {
      if (message.type === 'start' && delayMs > 0) setTimeout(() => child.postMessage(message), delayMs);
      else child.postMessage(message);
    },
    onMessage: (listener) => child.on('message', (message: unknown) => listener(message as FromWorker)),
    onExit: (listener) => child.on('exit', (code) => listener(code)),
    kill: () => void child.kill(),
  };
}

/** The embedding models on this Mac: the bundled ones, then the downloaded ones. */
function modelsOnThisMac() {
  return installedModels({ bundledDir: BUNDLED_MODELS, downloadedDir: path.join(app.getPath('userData'), 'models') });
}

/**
 * The local search (UA-620): the engine sidecar holds the index; this side feeds it the agent data
 * folder and asks it. The engine is wired in later, once the sidecar exists.
 */
function startSearch(log: RunnerLog, agentData: AgentDataStore): { search: EngineSearch; feed: AgentDataFeed; useEngine(engine: () => EngineCaller | null): void } {
  let engine: () => EngineCaller | null = () => null;
  const search = new EngineSearch({ engine: () => engine(), models: modelsOnThisMac, log: (event, fields) => log.write(event, fields ?? {}) });
  const feed = new AgentDataFeed(agentData, search, (event, fields) => log.write(event, fields as LogFields));
  return { search, feed, useEngine: (next) => { engine = next; } };
}

/**
 * The agent data folder's service: the store under the app's user data, the import job with its
 * utility processes, the sources on this Mac (an unpackaged app can point them at a fixture home
 * with GENFLOWLY_AGENT_SOURCES_HOME), and the local search over the folder, which the Imported
 * conversations page's query goes through. An import a quit cut off is recorded as cancelled.
 */
function startAgentData(log: RunnerLog, existingServers: () => Promise<ExistingServer[]>, secrets: SecretStore, openPage: (path: string) => void): { service: AgentDataService; store: AgentDataStore; job: ImportJob; search: EngineSearch; feed: AgentDataFeed; useEngine(engine: () => EngineCaller | null): void } {
  const store = new AgentDataStore(AgentDataPaths.under(app.getPath('userData')).root);
  const { search, feed, useEngine } = startSearch(log, store);
  const realHomes = realAgentHomes;
  const write = (event: string, fields?: LogFields) => log.write(event, fields);
  // With the Terminal switch on, the vendor copies in the folder are the sources, and the watcher keeps them indexed.
  const terminalSwitch: TerminalSwitch = new TerminalSwitch({ store, homes: realHomes, importRunning: () => job.active, log: write });
  const job = new ImportJob({ store, homes: () => terminalSwitch.homes(), spawn: spawnImportWorker, log: write });
  const watcher = new AgentDataWatcher({
    folders: () => (terminalSwitch.state().on ? [{ vendor: 'claude-code', dir: terminalSwitch.homes().claudeCode }, { vendor: 'codex', dir: terminalSwitch.homes().codex }] : []),
    importVendor: (vendor) => job.start([vendor]),
    log: write,
  });
  if (terminalSwitch.state().on) watcher.start();
  const service = new AgentDataService({
    store,
    job,
    importers: importers(),
    homes: () => terminalSwitch.homes(),
    reveal: (folder) => shell.showItemInFolder(folder),
    trash: (target) => shell.trashItem(target),
    existingServers,
    setSecret: (serverId, name, value) => secrets.set(serverId, name, value),
    terminalSwitch,
    watcher,
    openPage,
    search,
    log: write,
  });
  return { service, store, job, search, feed, useEngine };
}

/** The account's connectors and local servers, as the proposals are matched against them. */
async function existingServersFrom(api: Pick<ServerLists, 'listConnectors' | 'listLocalServers'>): Promise<ExistingServer[]> {
  const [connectors, locals] = await Promise.all([api.listConnectors(), api.listLocalServers()]);
  const fromConnectors = connectors.status === 200
    ? ((connectors.body as { connectors?: { id?: unknown; kind?: unknown; label?: unknown; url?: unknown }[] } | null)?.connectors ?? [])
      .filter((c) => c.kind === 'mcp' && typeof c.id === 'string')
      .map((c): ExistingServer => ({ kind: 'connector', id: c.id as string, name: typeof c.label === 'string' ? c.label : (c.id as string), ...(typeof c.url === 'string' && { url: c.url }) }))
    : [];
  return [...fromConnectors, ...localServers(locals).map((s): ExistingServer => ({ kind: 'local', id: s.id, name: s.name, command: s.command, args: s.args }))];
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** Every call the app itself makes over Chromium's network stack (the system's proxies). */
const appFetch = uncached<RequestInit>((url, init) => net.fetch(url, init));

/** What follows a sign-in, a sign-out and a deleted account on this Mac (UA-633, UA-636): the device registration, the account's keys leaving. */
interface AccountHooks {
  signedIn(user: HostUser): void;
  signedOut(user: HostUser): Promise<SignOutEffects>;
  accountGone(user: HostUser): Promise<SignOutEffects>;
  finishRemoval(user: HostUser): Promise<void>;
}

/**
 * The identity service (UA-446): our Auth0 application with PKCE, the refresh token locked in the
 * vault's `app` namespace, the display fields in identity.json, and the sign-in collected through
 * the window's browser sign-in. An unpackaged app under test keeps its secrets in memory.
 */
function startIdentity(config: AppConfig, log: RunnerLog, runnerId: string, secrets: AppSecretStore, account: AccountHooks): IdentityService {
  const auth0 = new Auth0Client(config.auth0, { fetch: appFetch, ...(config.testMode && { origin: config.signInOrigin }) });
  const record = new JsonFile<IdentityRecord>(path.join(app.getPath('userData'), 'identity.json'), () => EMPTY_IDENTITY_RECORD);
  const userAgent = desktopMarker(app.getVersion(), runnerId);
  return new IdentityService({
    auth0,
    secrets,
    record,
    redirectUri: SIGN_IN_REDIRECT_URI,
    browser: async (authorizeUrl, state) => {
      const signIn = browserSignIn;
      if (!signIn) throw new Error('Open the app window to sign in.');
      const request: SignInRequest = { authorizeUrl, port: SIGN_IN_CALLBACK_PORT, state };
      return signIn.collect(request);
    },
    onboard: async (accessToken, claims) => {
      const response = await appFetch(`${config.apiOrigin}/api/v1/onboard`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', 'user-agent': userAgent },
        body: JSON.stringify({ ...(claims ?? {}), client: 'REACT_APP' }),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await response.text().catch(() => '');
      return { status: response.status, body: parseJson(text) };
    },
    log: (event, fields) => log.write(event, fields),
    signedIn: (user) => account.signedIn(user),
    signedOut: (user) => account.signedOut(user),
    accountGone: (user) => account.accountGone(user),
    finishRemoval: (user) => account.finishRemoval(user),
  });
}

/**
 * The sync engine (UA-458): the Build store mirrored to the signed-in account over our API with
 * the identity's token. Its status goes to the menu bar and the page; an attach offer after a
 * sign-in opens the Account page when the window shows anything else.
 */
/** The page hears that there is Build data of this Mac's own to attach; the Account page shows the question when the page isn't on it. */
function offerRaised(config: AppConfig, offer: AttachOffer): void {
  const sent = sendAttachOffer(mainWindow?.webContents ?? null, offer, config.appOrigins);
  const onSettings = !!mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.getURL().includes('/settings/');
  if (!sent || !onSettings) openPage(config, '/settings/mac-app/account');
}

function startSync(config: AppConfig, identityService: IdentityService, client: SyncClient, log: RunnerLog, store: BuildStore, mac: ThisMac): SyncEngine {
  const engine = new SyncEngine({
    store,
    client,
    mac,
    identity: {
      state: () => identityService.state,
      onChange: (listener) => identityService.onChange(listener),
      reconnect: async () => void (await identityService.accessToken()),
      tokenRejected: (account) => identityService.accountTokenRejected(account),
      detached: () => identityService.detached,
      signOut: async () => void (await identityService.signOut()),
    },
    isOnline: () => net.isOnline(),
    windowOpen: () => !!mainWindow && !mainWindow.isDestroyed(),
    log: (event, fields) => log.write(event, fields),
  });
  engine.onStatus((status) => sendSyncStatus(mainWindow?.webContents ?? null, status, config.appOrigins));
  engine.onAttachOffer((offer) => offerRaised(config, offer));
  syncEngine = engine;
  return engine;
}

interface Started {
  updates: Updater;
  showUpdateRequired: () => void;
  identity: IdentityService;
  facadeLog: (event: string, fields: LogFields) => void;
  /** What the facade's connector routes need: this Mac, the vault's keys and our API. */
  connectors: ConnectorHandlerDeps;
  /** The discoveries and previews the page starts, which the connector gateway sends on (UA-962). */
  connectorDrafts: ConnectorDrafts;
  /** The partitions' connectors and Mac-run servers, wherever they are kept now. */
  items: ItemSource;
  buildStore: BuildStore;
  catalog: AgentCatalog;
  orchestrator: LocalOrchestrator;
  /** The engine sidecar (P-UA-43); null in a build without one. */
  engine: EngineApp | null;
  online: () => boolean;
  reachesCloud: () => Promise<boolean>;
}

/**
 * The runner, signed in as the app is: it takes its token from the identity service and connects
 * while there is one. Its state and the updater's show in the menu bar. Our site's Settings page
 * reaches what lives on this Mac through the bridge. The job loop runs whoever the app is: it takes
 * the Mac's own jobs from the local orchestrator and, while signed in and connected, the server's
 * (UA-452). Null when the Build store can't be opened; the app is quitting then.
 */
function startRunner(config: AppConfig, runnerId: string, adapters: AdapterRegistry): Started | null {
  // The engine's token and the vendor keys its gateway has read are scrubbed from every line too.
  let engineSecrets = (): string[] => [];
  cleanEarlierLogs(app.getPath('logs'));
  const log = new RunnerLog(path.join(app.getPath('logs'), 'runner.log'), () => [identityService.token(), ...engineSecrets()]);
  // The one vault (UA-463), opened before anything keeps or reads a secret: the identity's refresh token, the MCP servers' secrets.
  const vault = openVault(log);
  const appSecrets: AppSecretStore = config.testMode ? new MemoryAppSecrets() : new AppSecrets(vault);
  // This Mac on the account (UA-633): registered at every interactive sign-in; its keys for the account leave at sign-out (UA-636).
  let devices: DeviceRegistrar | null = null;
  // "Sync this Mac" of the sync that runs, the sidecar's or the app's own.
  let localAttach = (): LocalAttach | null => null;
  const identityService = startIdentity(config, log, runnerId, appSecrets, {
    signedIn: (user) => void devices?.register(user).catch((error: Error) => log.write('device registration failed', { error: describeError(error) })),
    signedOut: (user) => accountSignedOut(user.id, accountKeys(), localAttach()),
    // The account was deleted on the server: its keys go the same way, its data stays, and the page hears one sentence.
    accountGone: (user) => accountGone(localAttach(), () => accountDeleted({ ...accountKeys(), notice: (code, params) => void sendNotice(mainWindow?.webContents ?? null, { code, params }, config.appOrigins), log: (event, fields) => log.write(event, fields) }, user)),
    finishRemoval: async (user) => {
      store?.removePartition(user.id);
      await forgetPartition(user.id, accountKeys(), addressGate, netCache);
    },
  });
  if (!config.liveSite) identity = identityService;
  // The Build store: the page's conversations, projects, preferences, local MCP servers, Code agents and coding jobs on this Mac.
  const store = openBuildStore((event, fields) => log.write(event, fields));
  if (!store) {
    identityService.stop();
    return null;
  }
  // The private addresses the person always allows a connector to reach here (UA-801).
  const addressApprovals = new ConnectorAddressApprovals(path.join(app.getPath('userData'), CONNECTOR_ADDRESS_APPROVALS_FILE));
  // Remote connectors this Mac holds (P-UA-41): the store's, their keys in the vault, each partition's its own (UA-663); runs call them from the app.
  // The keys an earlier version kept for every account at once are listed for the partitions there are now, before anyone can sign in.
  const partitions = [LOCAL_PARTITION, ...store.accounts().map((account) => account.id).filter((id) => id !== LOCAL_PARTITION)];
  const oldKeysList = new OldKeysList(path.join(app.getPath('userData'), OLD_CONNECTOR_KEYS_FILE), oldKeyNames(vault), partitions);
  // The connector keys' way to the cloud, of the sync that runs, the sidecar's or the app's own.
  let keyUploader = (): KeyUploader | null => null;
  const listening = new NoticeListening(() => keyUploader()?.tell());
  noticeListening = listening;
  const keys = new ConnectorKeys({
    vault, addresses: path.join(app.getPath('userData'), CONNECTOR_KEY_ADDRESSES_FILE), old: oldKeysList,
    inCloud: (partition, ref) => keyUploader()?.known(partition, ref) ?? null,
  });
  const accountKeys = (): AccountKeys => ({ vault, connectorKeys: keys });
  const oldKeys = new OldConnectorKeys({
    vault, keys, list: oldKeysList, local: LOCAL_PARTITION,
    allowed: (partition, ref) => addressApprovals.originsFor(partition, ref),
    log: (event, fields) => log.write(event, fields ?? {}),
  });
  void oldKeys.start().catch((error: Error) => log.write('old connector keys wait', { error: describeError(error) }));
  const connectorsLoaded: AfterLoad = (partition, connectors) => oldKeys.take(partition, connectors);
  // The Mac-run servers, connectors and saved levels the runs read (UA-613, UA-614): the Build store's, the engine's once it runs.
  const items = new SwitchedItems(storeItems(store, connectorsLoaded));
  /** Until the partition's connectors were read once, a key it has from an earlier version may not be its own yet. */
  const keysReady = async (partition: string): Promise<void> => {
    if (oldKeysList.waitingFor(partition).length) await items.load(partition);
  };
  const readOldKeys = (): void => void Promise.all(oldKeysList.partitions().map(keysReady)).catch(() => undefined);
  const heldConnectors = new HeldConnectors(items, keys);
  const uploadKeys = async (partition: string) => keyUploader()?.upload(partition).catch((error: Error) => log.write('connector keys not uploaded', { error: describeError(error) }));
  const device = thisDevice(runnerId, os.hostname());
  devices = new DeviceRegistrar({
    apiOrigin: config.apiOrigin,
    token: async (account) => {
      // An account that is only remembered may be signed in to by this.
      await identityService.accessToken();
      return identityService.accountToken(account);
    },
    userAgent: desktopMarker(app.getVersion(), runnerId),
    secrets: appSecrets,
    keys: accountKeys(),
    device,
    appVersion: app.getVersion(),
    fetch: appFetch,
    revoked: (user) => void sendNotice(mainWindow?.webContents ?? null, { code: DEVICE_REVOKED_CODE, params: { account: user.name } }, config.appOrigins),
    // A key that changed, too many Macs or too many registrations: the page says what to do, in its catalog's words.
    refused: (user, code) => void sendNotice(mainWindow?.webContents ?? null, { code, params: { account: user.name } }, config.appOrigins),
    log: (event, fields) => log.write(event, fields),
  });
  // What a connector's server reads in its log: the app and its version, nothing of the person or this Mac.
  const userAgent = `UnbiaseCode/${app.getVersion()}`;
  // An unpackaged app under test may reach a fake MCP server over http on this Mac's loopback; anything else is https only.
  // An unpackaged app under test may also trust its fake servers' certificate authority (a file), in place of the system's.
  const testCa = !app.isPackaged ? process.env.GENFLOWLY_TEST_CONNECTOR_CA : undefined;
  const remote: RemoteOptions = { userAgent, allowLoopbackHttp: !app.isPackaged && process.env.GENFLOWLY_TEST_MCP_HTTP === '1', ...(testCa && { ca: fs.readFileSync(testCa, 'utf8') }) };
  // The discoveries and previews the page starts, and the connector calls coding runs make, as the connector gateway knows them (UA-962, UA-964).
  const connectorDrafts = new ConnectorDrafts();
  const connectorTickets = new ConnectorTickets();
  // The Mac's own jobs (UA-452): the orchestrator queues them here, the loop takes them from here; a job a crash cut off is closed first.
  const localJobs = new LocalJobApi(store, { log: (event, fields) => log.write(event, fields ?? {}), connectors: heldConnectors, items });
  localJobs.recover();
  const heartbeatMs = !app.isPackaged && process.env.GENFLOWLY_TEST_HEARTBEAT_MS ? Number(process.env.GENFLOWLY_TEST_HEARTBEAT_MS) : undefined;
  const updateRecheckMs = !app.isPackaged && process.env.GENFLOWLY_TEST_UPDATE_RECHECK_MS ? Number(process.env.GENFLOWLY_TEST_UPDATE_RECHECK_MS) : undefined;
  const api = new RunnerApi(config.apiOrigin, () => identityService.token(), { userAgent: desktopMarker(app.getVersion(), runnerId) });
  // The connectors and Mac-run servers as the page has them, through the facade in every mode: sync carries the store's to the account.
  const lists = onThisMac(localCall, {
    api,
    signedIn: () => identityService.state.mode === 'signedIn',
    knows: (serverId) => {
      const partition = partitionOf(identityService.state);
      return !!partition && store.knowsLocalServer(partition, serverId);
    },
  });
  /** The connectors a job's MCP host calls, the partition's read afresh (the engine's while it runs). */
  const heldFor = async (partition: string) => {
    await items.load(partition);
    // A held connector is called by the engine on this Mac, through its gateway; while it isn't running, the connector is left out.
    const running = engine;
    return {
      held: heldConnectors, partition, remote, addressGate,
      engine: running ? { ready: (ms: number) => running.supervisor.whenReady(ms), tickets: connectorTickets, call: running.connectorCall } : null,
    };
  };
  const workspaces = new Workspaces(path.join(app.getPath('userData'), 'workspaces.json'));
  // The coding agents' own connections (P-UA-57). An unpackaged app under test reads a fake home (GENFLOWLY_AGENT_SOURCES_HOME) and gives the fake CLI its fixture.
  const agentHome = testAgentHome();
  const statusPassEnv = !app.isPackaged ? (process.env.GENFLOWLY_CLI_PASS_ENV ?? '').split(',').filter(Boolean) : [];
  const homes = realAgentHomes();
  const agentConnections = new AgentConnections({
    readers: [claudeCodeReader(homes, agentHome && path.join(agentHome, 'managed')), codexReader(homes), openCodeReader(homes)],
    locate: (reader) => resolveCli(reader.harness, reader.binary, app.isPackaged),
    env: (reader, searchPath) => ({ ...cliEnv(searchPath, [...reader.ownEnv, ...statusPassEnv]), ...(agentHome && { HOME: agentHome }) }),
    folders: () => workspaces.list().map((w) => w.folder),
    changes: store,
    learned: new JsonFile<LearnedTools>(path.join(app.getPath('userData'), AGENT_TOOLS_FILE), () => ({})),
  });
  const partitionNow = () => partitionOf(identityService.state) ?? LOCAL_PARTITION;
  const dialogs = new ElectronJobDialogs(presence, !app.isPackaged ? process.env.GENFLOWLY_TEST_FOLDER : undefined);
  // Whether someone is at this Mac to answer a dialog: not idle for the last minutes, not locked. Tests say it outright.
  const attendedTest = !app.isPackaged ? process.env.GENFLOWLY_TEST_ATTENDED : undefined;
  const attended = (): boolean => (attendedTest !== undefined ? attendedTest === '1' : powerMonitor.getSystemIdleState(ATTENDED_IDLE_SEC) === 'active');
  const dialogMs = !app.isPackaged && process.env.GENFLOWLY_TEST_DIALOG_MS ? Number(process.env.GENFLOWLY_TEST_DIALOG_MS) : undefined;
  // A Mac-run server's definition comes from the account; its command line starts only once the person allowed it here (UA-681).
  const serverApprovals = new LocalServerApprovals(path.join(app.getPath('userData'), LOCAL_SERVER_APPROVALS_FILE));
  const localServerGate = new LocalServerGate({
    approvals: serverApprovals,
    ask: (request, signal, shown) => dialogs.approveLocalServer(request, signal, shown),
    log: (event, fields) => log.write(event, fields ?? {}),
    attended,
    ...(dialogMs && { askMs: dialogMs }),
  });
  // A connector's address may come from the account too; one that leads to a private address is reached only once the person allowed it here (UA-801),
  // and a key goes to an address only once they allowed that (UA-663).
  const netCache = new NetCache({
    clear: () => session.defaultSession.clearCache(),
    done: new JsonFile(path.join(app.getPath('userData'), 'net-cache.json'), () => ({})),
    log: (event, fields) => log.write(event, fields),
  });
  void netCache.clearOwed();
  const addressGate = new ConnectorAddressGate({
    approvals: addressApprovals,
    keys,
    ask: (request, signal, shown) => dialogs.approveConnectorAddress(request, signal, shown),
    goesUp: (partition, credentialRef, origin) => keyUploader()?.followsLeave(partition, credentialRef, origin) ?? false,
    log: (event, fields) => log.write(event, fields ?? {}),
    attended,
    ...(dialogMs && { askMs: dialogMs }),
  });
  // What was answered about a key was for the key as it was.
  keys.onChange(({ partition, credentialRef, what }) => {
    if (what === 'changed') addressGate.forgetKey(partition, credentialRef);
  });
  // A crash leaves its run's MCP setup and sockets behind; they go before the next job.
  const swept = sweepRunFolders(runnerId);
  if (swept) log.write('mcp leftovers deleted', { folders: swept });
  const reported = new JsonFile<string[]>(path.join(app.getPath('userData'), 'mcp-tools-reported.json'), () => []);
  // A Mac-run server's secret kept or removed here changes which servers this Mac holds every secret of, which sync tells the account.
  let secretsChanged = (): void => undefined;
  const { secrets, names: secretNames } = noticed(localSecrets(log, vault), () => secretsChanged());
  // Our API as the sync reaches it: the account's token, refreshed, and the desktop marker; the connector keys' upload uses it too.
  const syncClient = new SyncClient({
    apiOrigin: config.apiOrigin,
    token: (account) => identityService.accountToken(account),
    userAgent: desktopMarker(app.getVersion(), runnerId),
    fetch: appFetch,
  });
  const kept: KeptHere = { keys, secrets, servers: localServerGate, addresses: addressGate };
  /** Whose connectors use which keys now: the engine's lists while it runs, else the Build store's. */
  const connectorsNow: ConnectorsNow = async (partition) => {
    if (engine) return engine.connectorsNow(partition);
    await items.load(partition);
    return store.connectors(partition);
  };
  const connectorKind = attachableConnectorKeys(keys, connectorsNow, (account, ref) => keyUploader()?.cloudHasOne(account, ref) ?? false);
  const unusedKeys = new UnusedKeys({
    old: oldKeys, keys, local: LOCAL_PARTITION,
    // Halfway through a "Sync this Mac" the keys are here still and the connectors are not.
    inUse: async () => {
      await localAttach()?.idle();
      return connectorKind.inUse(LOCAL_PARTITION);
    },
  });
  const attachable: Attachable = {
    keys: [connectorKind, attachableVendorKeys(vault, {
      inCloud: async (partition) => (engine ? engine.vendorKeysInCloud(partition, true) : { keys: [], answered: true }),
      quiet: async (partition) => engine?.partitions.keysQuiet(partition),
      setHere: async (partition, key) => engine?.partitions.keySet(partition, key),
    })],
    addresses: attachableAddresses(addressApprovals, addressGate, connectorsNow, items),
  };
  const sync = startSync(config, identityService, syncClient, log, store, {
    device: () => device,
    holdsSecrets: async (server) => (await Promise.all(server.secretNames.map((name) => secrets.has(server.id, name)))).every(Boolean),
    ...afterPull(kept, store),
    keys,
    attachable,
  });
  secretsChanged = () => (engineSync ? engineSync.localChanged() : sync.secretsChanged());
  const { service: agentData, store: agentDataStore, job: importJob, search, feed: searchFeed, useEngine: searchUsesEngine } = startAgentData(log, () => existingServersFrom(lists), secrets, (pagePath) => openPage(config, pagePath));
  // The embedding models the feed offers, downloaded into the user data folder (UA-475); the one in use can't be removed.
  const downloader = new ModelDownloader({
    dir: path.join(app.getPath('userData'), 'models'),
    feedUrl: `${config.apiOrigin}/api/v1/desktop/releases`,
    log: (event, fields) => log.write(event, fields ?? {}),
    removable: (id) => id !== ENGINE_EMBEDDING_MODEL && id !== search.activeModel,
  });
  // The recall tools' searcher (UA-477, UA-620, UA-619): the sidecar's hybrid search over the agent data folder, and the partition's learned memories from the item layer.
  const recallSearcher = (partition: string) => engineSearcher(agentDataStore, search, undefined, memoryRecall(items, partition));
  const jobPartition = (jobId: string): string => localJobs.partitionFor(jobId) ?? partitionOf(identityService.state) ?? LOCAL_PARTITION;
  // One source over both queues: the server's is polled only with a token and a connected runner; a local job never waits on it.
  const source: JobSource = new JobSource({
    server: api,
    hasServer: (): boolean => identityService.token() !== null && (runner.state.kind === 'connected' || runner.state.kind === 'running'),
    local: localJobs,
    log: (event, fields) => log.write(event, fields ?? {}),
  });
  const jobs = new JobLoop({
    api: source,
    runnerId,
    adapters,
    workspaces,
    dialogs,
    localLevels: new LocalLevels(path.join(app.getPath('userData'), LOCAL_LEVELS_FILE)),
    appDirs: [app.getPath('userData'), app.getPath('logs')],
    attended,
    ...(dialogMs && { approvalAskMs: dialogMs, pathAskMs: dialogMs }),
    currentJobPath: path.join(app.getPath('userData'), 'current-job.json'),
    log: (event, fields) => log.write(event, fields),
    onJob: (running) => {
      runner.setJob(running && { step: running.job.settings.stepName ?? 'Coding agent', agent: running.cli });
      // The indexer stands still while a coding agent has the Mac.
      if (running) search.pause('job');
      else search.resume('job');
      if (!running) updates.workEnded();
    },
    serverOptions: async () => serverOptions(...(await Promise.all([lists.listConnectors(), lists.listLocalServers()]))),
    agentConnections: (agent, folder, jobId) => (isHarness(agent) ? agentConnections.forRun(jobPartition(jobId), agent, folder) : undefined),
    agentTools: (agent, tools) => {
      if (isHarness(agent)) agentConnections.learnTools(agent, tools);
    },
    recall: (folder) => agentDataStore.recallOn(folder),
    contextPack: async (folder, budget, prompt, recallOn) => {
      const pack = await buildRankedContextPack(agentDataStore, agentDataStore.workspace(folder), budget, prompt, (p, workspaceIds) => search.rankNotes(p, workspaceIds), { recallOn });
      return pack && { text: pack.text, description: describeContextPack(pack) };
    },
    learned: {
      dir: (folder) => agentDataStore.notesDir(agentDataStore.workspace(folder), 'learned'),
      instruction: learnedNotesInstruction,
      snapshot: snapshotLearned,
      check: (dir, before, jobId) => describeLearned(checkLearnedNotes(agentDataStore, dir, before as ReturnType<typeof snapshotLearned>, jobId)),
    },
    skillsFor: (folder) => {
      const record = agentDataStore.workspace(folder);
      return [
        ...agentDataStore.listSkills(path.join(record.dir, 'skills')).map((name) => ({ name, source: path.join(record.dir, 'skills', name) })),
        ...agentDataStore.listSkills(path.join(agentDataStore.global.dir, 'skills')).map((name) => ({ name, source: path.join(agentDataStore.global.dir, 'skills', name) })),
      ];
    },
    recordRun: (job, folder, agent, review) => new RunRecorder(agentDataStore, agentDataStore.workspace(folder, job.settings.workspace), {
      jobId: review ? `${job.jobId}-review` : job.jobId, agent, prompt: review?.prompt ?? job.prompt, startedAt: new Date(),
      ...(review && { reviewOf: job.jobId, title: `Review: ${titleFrom(job.prompt, 'Coding run')}` }),
    }),
    reviewRuns: () => agentDataStore.reviewRuns(),
    mcp: async (job, ended, ask, run) => McpHost.start({
      runnerId,
      jobId: job.jobId,
      servers: job.preferences?.mcpServers ?? [],
      ask,
      ...(run.recallOn && { recall: { searcher: recallSearcher(jobPartition(job.jobId)), workspaceId: agentDataStore.workspace(run.folder, job.settings.workspace).id } }),
      api: {
        mcpTools: (jobId) => api.mcpTools(runnerId, jobId),
        mcpCall: (jobId, call) => api.mcpCall(runnerId, jobId, call),
        reportLocalTools: (serverId, tools) => lists.reportLocalTools(serverId, tools),
      },
      level: run.level,
      secretsReadableAt: run.secretsReadableAt,
      connectors: await heldFor(jobPartition(job.jobId)),
      recordCall: (record) => void localJobs.recordMcpCall(job.jobId, record),
      secrets,
      askSecret: (request) => dialogs.askSecret(request, undefined, ended),
      reported: { has: (key) => reported.read().includes(key), add: (key) => reported.write([...reported.read(), key]) },
      env: cliEnv(await loginShellPath(), []),
      gate: localServerGate,
      signal: ended,
      by: { agentName: job.settings.agentName ?? null, stepName: job.settings.stepName ?? null, folder: run.folder },
      log: (event, fields) => log.write(event, fields),
    }),
  });
  // The engine sidecar (P-UA-43), when this build is paired with one: started at launch, supervised, its vendor calls through the gateway here.
  const engine = engineApp({
    isPackaged: app.isPackaged,
    env: process.env,
    home: os.homedir(),
    userData: app.getPath('userData'),
    logsDir: log.folder,
    appDir: path.join(__dirname, '..', '..'),
    bundledModels: BUNDLED_MODELS,
    feedUrl: `${config.apiOrigin}/api/v1/desktop/releases`,
    appVersion: app.getVersion(),
    macOS: process.getSystemVersion(),
    arch: process.arch,
    vault,
    store,
    agents: { get: (partition, graphId) => catalog.get(partition, graphId) },
    // The sidecar's sync reaches our API and our bucket through here (UA-829), as the signed-in account only.
    cloud: {
      apiOrigin: config.apiOrigin,
      userAgent: desktopMarker(app.getVersion(), runnerId),
      token: (partition) => identityService.accountToken(partition),
      signedIn: (partition) => identityService.signedInTo(partition),
      tokenRejected: (token) => identityService.tokenRejected(token),
      reachable: () => { if (identityService.state.mode === 'cached') void identityService.accessToken(); },
      fetch: appFetch,
      fileOrigins: readAttachmentOrigins(path.join(__dirname, '..'), app.isPackaged),
    },
    vendorUnreachable: () => connectivity.suspect(),
    syncStatus: (status) => engineSync?.statusPosted(status),
    runnerId,
    deviceKey: () => appSecrets.get(APP_SECRET_NAMES.deviceKey),
    notice: (code, params) => void sendNotice(mainWindow?.webContents ?? null, { code, params }, config.appOrigins),
    keysNotTaken: (partition, names) => {
      for (const name of names) keys.tellOf(partition, name, true);
      keyUploader()?.tell();
    },
    syncKeys: (body) => engineSync?.keysPosted(body),
    // Keys set on this Mac go up sealed, as the sidecar names them; the sidecar never sees a value.
    vendorKeyUpload: {
      client: syncClient,
      held: async (partition, vendorKey) => (await localAttach()?.holds(partition, { vendorKey })) ?? false,
      tokenRejected: (account) => identityService.accountTokenRejected(account),
    },
    syncing: () => localAttach()?.syncing ?? false,
    inUse: (partition) => partition === LOCAL_PARTITION || identityService.inUse(partition),
    // Which Mac-run servers this Mac holds every secret of (the sync's macKeys); the sidecar never sees a value.
    macKeys: async (_partition, servers) => {
      const held: string[] = [];
      for (const server of servers) if ((await Promise.all(server.secretNames.map((name) => secrets.has(server.id, name)))).every(Boolean)) held.push(server.id);
      return held;
    },
    localJobs,
    stopJob: (jobId) => jobs.stopJobs([jobId]),
    mcpSecrets: secrets,
    connectors: heldConnectors,
    connectorsLoaded,
    connectorRemote: remote,
    connectorKeys: keys,
    connectorDrafts,
    connectorTickets,
    serverEnv: async () => serverEnv(cliEnv(await loginShellPath(), [])),
    localServerGate,
    addressGate,
    powerSave: { start: () => powerSaveBlocker.start('prevent-app-suspension'), stop: (id) => powerSaveBlocker.stop(id) },
    online: () => net.isOnline(),
    log: (event, fields) => log.write(event, fields),
    otherSecrets: () => [identityService.token()],
    crashReports: {
      on: () => crashReports.on,
      forward: (envelope) => void crashReporter.forward(envelope, 'sidecar'),
      engineExited: (code, signal) => crashReporter.engineExited(code, signal),
    },
  });
  engineSecrets = () => engine?.secrets() ?? [];
  // While the sidecar runs, it is the sync client (UA-630): the identity goes to it, Sync now and the status are its.
  const sidecarSync = engine && new EngineSync({
    request: (request) => engine.supervisor.request(request),
    identity: () => identityService.state,
    detached: () => identityService.detached,
    runnerId,
    deviceName: device.name,
    log: (event, fields) => log.write(event, fields),
    partitions: engine.partitions,
    store,
    signOut: () => identityService.signOut(),
    leave: (account) => identityService.leave(account),
    leaving: () => identityService.leaving,
    attachable,
    attachEnded: (account) => void uploadKeys(account),
    vendorKeysHere: () => vendorKeysOf(vault, LOCAL_PARTITION).length,
    registerAgain: async () => {
      const identity = identityService.state;
      return identity.mode === 'signedIn' && (await devices?.again(identity.user)) === true;
    },
  });
  engineSync = sidecarSync;
  const syncBridge: SyncBridge = sidecarSync ?? sync;
  localAttach = () => (sidecarSync ?? sync).attach;
  keyUploader = () => sync.keyUploader;
  if (engine && sidecarSync) {
    items.use(engine.items);
    sync.useEngine(engine.partitions);
    sidecarSync.onAttachOffer((offer) => offerRaised(config, offer));
    // The connector keys' way to the cloud with the engine on (I-9 rule 9): sealed here, after a run that moved the settings and whenever the vault changes.
    const uploader = new KeyUploader({
      client: syncClient,
      keys,
      account: () => {
        const who = identityService.state;
        return !identityService.detached && (who.mode === 'signedIn' || who.mode === 'cached') ? who.user.id : null;
      },
      load: (partition) => engine.items.load(partition),
      connectors: (partition) => engine.items.connectors(partition).map((c) => ({ ...keyUser(c), synced: true, inCloud: c.inCloud })),
      cloudKeys: (partition) => engine.items.cloudKeys(partition),
      held: async (partition, ref) => (await localAttach()?.holds(partition, { connectorKey: ref })) ?? false,
      notice: (code, params) => listening.now && sendNotice(mainWindow?.webContents ?? null, { code, params }, config.appOrigins),
      tokenRejected: (account) => identityService.accountTokenRejected(account),
      log: (event, fields) => log.write(event, fields),
    });
    keyUploader = () => uploader;
    sidecarSync.onKeys((posted) => {
      void afterSidecarSync(posted, kept, engine.items, (account) => {
        uploader.forget(account);
        return uploadKeys(account);
      }).catch((error: Error) => log.write('sync cleanup failed', { error: describeError(error) }));
    });
    sidecarSync.onStatus(afterEachRun((account) => void uploadKeys(account)));
    keys.onChange(({ partition }) => {
      const identity = identityService.state;
      if (identity.mode === 'signedIn' && identity.user.id === partition) void uploadKeys(partition);
    });
  }
  const accountKeysLeaving = (account: string) => keysLeaving({
    keys: accountKeys(),
    oldKeys: oldKeysList,
    connectorKeysInCloud: async (partition) => {
      await items.load(partition);
      const uploader = keyUploader();
      return !uploader || (engine && !engine.items.loaded(partition)) ? null : (credentialRef) => uploader.cloudHasThis(partition, credentialRef);
    },
    vendorKeysInCloud: async (partition) => engine?.vendorKeysInCloud(partition) ?? null,
  }, account);
  const apart = <T>(step: () => Promise<T>): Promise<T> => localAttach()?.apart(step) ?? step();
  const signOut = new AskedSignOut({
    identity: () => identityService.state,
    apart,
    waits: () => { if (localAttach()?.syncing) void sendNotice(mainWindow?.webContents ?? null, { code: FACADE_CODES.SIGN_OUT_AFTER_SYNC, params: {} }, config.appOrigins); },
    keysLeaving: accountKeysLeaving,
    confirm: (request) => dialogs.confirm(request),
    signOut: () => identityService.signOut(),
    log: (event, fields) => log.write(event, fields),
  });
  askedSignOut = signOut;
  // Whether this Mac reaches the internet and our cloud (UA-625): the release feed, asked with a HEAD.
  const connectivity = new Connectivity({
    probeUrl: (!app.isPackaged && process.env.GENFLOWLY_CONNECTIVITY_PROBE_URL) || `${config.apiOrigin}/api/v1/desktop/releases`,
    isOnline: () => net.isOnline(),
    head: (url, timeoutMs) => appFetch(url, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) }),
    resolve: (host, timeoutMs) => Promise.race([
      dns.resolve4(host),
      new Promise((_, reject) => setTimeout(() => reject(new Error('dns timed out')), timeoutMs).unref()),
    ]),
    log: (event, fields) => log.write(event, fields),
    ...(!app.isPackaged && process.env.GENFLOWLY_CONNECTIVITY_ONLINE_MS && { onlineProbeMs: Number(process.env.GENFLOWLY_CONNECTIVITY_ONLINE_MS) }),
  });
  // Whether a change can go out to our API at all: one that surely can't isn't tried, so it is no answer that was lost.
  const online = () => net.isOnline() && connectivity.state.internet;
  crashSecrets = () => [identityService.token(), ...engineSecrets()];
  crashEngineVersion = engine?.pin.version ?? '';
  const runner: Runner = new Runner({
    api,
    runnerId,
    deviceName: os.hostname(),
    appVersion: app.getVersion(),
    adapters: () => adapters.infos(),
    log: (event, fields) => log.write(event, fields),
    heartbeatMs,
    updateRecheckMs,
    onStopJobs: (jobIds) => jobs.stopJobs(jobIds),
    // The heartbeat names a server job only: the server never heard of a local one.
    holding: (): string | null => source.holding(jobs.running?.jobId ?? null),
  });
  // The server's part of a coding-only turn, done here (UA-453): it feeds the local job queue and ends a job's CLI through the loop.
  const catalog = new AgentCatalog(store, loadBundledAgents());
  const orchestrator = new LocalOrchestrator({
    store,
    agents: catalog,
    jobs: localJobs,
    stopJob: (jobId) => jobs.stopJobs([jobId]),
    pullBeforeTurn: (conversationId) => sync.pullBeforeTurn(conversationId),
    server: serverGet({ apiOrigin: config.apiOrigin, fetch: appFetch, userAgent: desktopMarker(app.getVersion(), runnerId), token: (account) => identityService.accountToken(account) }),
    connectors: heldConnectors,
    log: (event, fields) => log.write(event, fields ?? {}),
  });
  const backend = updateBackend();
  const firstCheckMs = !app.isPackaged && process.env.GENFLOWLY_TEST_UPDATE_DELAY_MS ? Number(process.env.GENFLOWLY_TEST_UPDATE_DELAY_MS) : undefined;
  // The zip downloads to the app's own folder, through Chromium's network stack (the system's proxies), and Squirrel gets it from there.
  const updateFiles = new LocalUpdateFiles({
    dir: path.join(app.getPath('userData'), 'updates'),
    fetch: appFetch,
    log: (event, fields) => log.write(event, fields),
  });
  const updates = new Updater({
    feedUrl: `${config.apiOrigin}/api/v1/desktop/releases`,
    currentVersion: app.getVersion(),
    // A universal 0.2.x opened under Rosetta on Apple silicon reports x64; the Mac still takes the arm64 release.
    arch: app.runningUnderARM64Translation ? 'arm64' : process.arch,
    macOS: process.getSystemVersion(),
    // A release paired with an engine has it downloaded and checked first, so the new version finds it in place (UA-601).
    ...(engine && { engine: { download: async (version: string, progress: (received: number, total: number | null) => void) => { await engine.packages.download(version, null, progress); } } }),
    autoUpdater: backend,
    files: updateFiles,
    host: {
      jobRunning: () => jobs.running !== null,
      holdJobs: () => jobs.pause(),
      resumeJobs: () => takeJobs(),
      endJob: () => jobs.quit(),
      importRunning: () => importJob.active,
      cancelImport: () => importJob.cancel(),
      leaving: (is) => {
        if (is) dialogs.leave();
        else if (!quitRequested) dialogs.stay();
      },
    },
    log: (event, fields) => log.write(event, fields),
    firstCheckMs,
  });
  updater = updates;
  // An import that ends brings the index up to date with what it brought.
  let importing = importJob.active;
  importJob.onChange((status) => {
    if (!status.running) updates.workEnded();
    if (importing && !status.running) void searchFeed.run();
    importing = status.running;
  });
  // Jobs come whoever the app is, the server's while connected, unless a restart for an update is waiting for the running one.
  const takeJobs = () => {
    if (!updates.holdsJobs) jobs.start();
  };
  // Any runner call the server refuses for this version stops the runner, signed in, and tells the updater.
  api.onUpdateRequired((required) => {
    runner.updateRequired(required.minimumVersion);
    updates.required(required.minimumVersion, required.currentRelease);
  });
  // The dialog comes up once a launch; after Not now, the menus' Update and Restart… opens it again.
  const requiredDialog = new UpdateRequiredDialog(presence, () => void updates.action('update-and-restart'));
  let requiredShown = false;
  const showUpdateRequired = () => {
    const state = updates.state;
    if (state.kind === 'update-required' || state.kind === 'ready') requiredDialog.show(state);
  };
  registerNoticeListening(ipcMain, listening, (event) => fromSettingsPage(event, mainWindow?.webContents ?? null, config.appOrigins));
  /** Export diagnostics (UA-627), from the page or Help › Export Diagnostics…: the zip where the person picks it; false when they cancel. */
  const exportDiagnosticsFile = async (): Promise<boolean> => {
    const file = await dialogs.saveDiagnostics(mainWindow, diagnosticsFileName());
    if (!file) return false;
    if (engine) await engine.exportDiagnostics(file);
    else await exportDiagnostics({ file, logsDir: log.folder, facts: { app: app.getVersion(), macOS: process.getSystemVersion(), arch: process.arch }, secrets: crashSecrets() });
    log.write('diagnostics written', {});
    if (!presence.hidden) shell.showItemInFolder(file);
    return true;
  };
  exportDiagnosticsFromMenu = () => void exportDiagnosticsFile().catch((error: unknown) => log.write('diagnostics failed', { error: error instanceof Error ? error.name : 'unknown' }));
  registerSettingsBridge(ipcMain, settingsBridge({
    localServers: async () => localServers(await lists.listLocalServers()),
    secrets: secretNames,
    askSecret: (request) => dialogs.askSecret(request, 'Cancel'),
    confirm: (request) => dialogs.confirm(request),
    test: async (server) => testLocalServer(server, { secrets, env: cliEnv(await loginShellPath(), []), gate: localServerGate, report: (id, tools) => lists.reportLocalTools(id, tools) }),
    approvals: { list: () => serverApprovals.list(), forget: (serverId) => localServerGate.forget(serverId), prune: (existing) => localServerGate.prune(existing) },
    addresses: {
      list: () => addressApprovals.list(partitionOf(identityService.state) ?? LOCAL_PARTITION),
      forget: (connectorId) => addressGate.forget(partitionOf(identityService.state) ?? LOCAL_PARTITION, connectorId),
      forgetPartition: (partition) => forgetPartition(partition, accountKeys(), addressGate, netCache),
    },
    oldKeys: { list: () => unusedKeys.list(), unclear: (name) => oldKeysList.unclear(name), remove: (name) => apart(() => unusedKeys.remove(name)) },
    denials: {
      list: () => [
        ...localServerGate.denials().map(({ serverId, until }) => ({ kind: 'local' as const, id: serverId, until })),
        ...addressGate.denials(partitionOf(identityService.state) ?? LOCAL_PARTITION)
          .map(({ connectorId, until }) => ({ kind: items.connector(partitionOf(identityService.state) ?? LOCAL_PARTITION, connectorId)?.kind ?? 'mcp', id: connectorId, until })),
      ],
      askAgain: (kind, id) => (kind === 'local' ? localServerGate.askAgain(id) : addressGate.askAgain(partitionOf(identityService.state) ?? LOCAL_PARTITION, id)),
    },
    workspaces,
    chooseFolder: (workspace) => dialogs.chooseFolder({ workspace, stepName: null }),
    pickFolder: () => dialogs.pickFolder(mainWindow),
    folderExists,
    agentData,
    updates,
    identity: {
      current: () => announcedIdentity(config.liveSite, identityService.state),
      signIn: () => identityService.signIn(),
      signOut,
    },
    keysLeaving: accountKeysLeaving,
    apart,
    sync: syncBridge,
    search: {
      status: () => search.status(),
      indexNow: async () => {
        await searchFeed.run();
        await search.indexNow();
      },
      pause: (reason: PauseReason) => search.pause(reason),
      resume: (reason: PauseReason) => search.resume(reason),
      setActiveModel: (id: string) => search.setActiveModel(id),
      ...accountEmbedding(() => identityService.state, search),
    },
    models: {
      installed: () => modelsOnThisMac(),
      activeId: () => search.activeModel,
      available: () => downloader.available(),
      status: () => downloader.status(),
      partialBytes: (id) => downloader.partialBytes(id),
      download: (id) => downloader.download(id),
      cancel: (id) => downloader.cancel(id),
      remove: (id) => downloader.remove(id),
    },
    codingModels: () => adapters.models(),
    device,
    ...(engine && {
      engine: {
        state: () => engine.supervisor.state,
        retry: () => engine.supervisor.retry(),
      },
    }),
    connectivity: { state: () => connectivity.state },
    agentConnections: {
      list: (refresh) => agentConnections.list(partitionNow(), { refresh }),
      unbiase: async () => {
        const answer = await localCall('GET', '/v1/connectors');
        const body = answer.body as { connectors?: unknown; code?: unknown } | null;
        if (answer.status === 200 && Array.isArray(body?.connectors)) return { connectors: body.connectors };
        return { error: typeof body?.code === 'string' ? body.code : 'CONNECTORS_UNAVAILABLE' };
      },
      setOn: (connectionId, on) => agentConnections.setOn(partitionNow(), connectionId, on),
      setPermission: (connectionId, tool, permission) => agentConnections.setPermission(partitionNow(), connectionId, tool, permission),
    },
    diagnostics: { export: exportDiagnosticsFile },
    crashReports: {
      on: () => crashReports.on,
      set: (on) => crashReports.set(on),
      send: (envelope) => crashReporter.forward(envelope, 'page'),
    },
    log: (event, fields) => log.write(event, fields),
  }), (event, call) => bridgeCallAllowed(event, call, mainWindow?.webContents ?? null, config.appOrigins));
  connectivity.onChange((state) => {
    sendConnectivity(mainWindow?.webContents ?? null, state, config.appOrigins);
    search.setOffline(!state.internet);
  });
  connectivity.start();
  engine?.supervisor.onState((state) => sendEngineState(mainWindow?.webContents ?? null, state, config.appOrigins));
  search.onStatus((status) => sendSearchStatus(mainWindow?.webContents ?? null, status, config.appOrigins));
  downloader.onChange((state) => sendModelDownload(mainWindow?.webContents ?? null, state, config.appOrigins));
  const trayActions: TrayActions = {
    showWindow,
    openPage: (pagePath) => openPage(config, pagePath),
    openLogs: () => void shell.openPath(log.folder),
    update: (action) => void updates.action(action),
    showUpdateRequired,
  };
  // The runner follows the identity: it connects with the account's token and leaves with it.
  identityService.onChange((who) => {
    showRunnerState(runner.state, updates.state, trayActions);
    showAppMenu(config, updates, showUpdateRequired);
    if (!config.liveSite) sendIdentity(mainWindow?.webContents ?? null, who, config.appOrigins);
    if (who.mode === 'signedIn') runner.signIn();
    else if (who.mode === 'local') runner.signOut();
    void sidecarSync?.identityChanged();
  });
  // The sync's status changes the menu bar's offline line and its count.
  if (engine && sidecarSync) {
    sidecarSync.onStatus((status) => {
      sendSyncStatus(mainWindow?.webContents ?? null, status, config.appOrigins);
      showRunnerState(runner.state, updates.state, trayActions);
    });
    // The sidecar keeps nothing across a restart: it hears who the app is each time it comes up.
    engine.supervisor.onReady(() => void sidecarSync.engineReady().finally(readOldKeys));
  } else {
    sync.onStatus(() => showRunnerState(runner.state, updates.state, trayActions));
    sync.start();
  }
  // The indexer runs on power, never on battery (UA-472).
  if (powerMonitor.isOnBatteryPower()) search.pause('battery');
  powerMonitor.on('on-battery', () => search.pause('battery'));
  powerMonitor.on('on-ac', () => search.resume('battery'));
  if (!engine) readOldKeys();
  if (engine) {
    searchUsesEngine(() => (engine.supervisor.state.kind === 'ready' ? engine.supervisor : null));
    search.start();
    // Once the sidecar answers, it learns the pause reasons and the agent data folder; again after every restart.
    engine.supervisor.onReady(() => {
      void search.status();
      void searchFeed.run();
    });
    void engine.supervisor.start().catch((error: Error) => log.write('engine start failed', { error: describeError(error) }));
  }
  // A live run is parked while the Mac sleeps and recovered on wake; an engine that couldn't be fetched is
  // tried again, and a Mac back from sleep may be back online.
  powerMonitor.on('suspend', () => void engine?.supervisor.sleep());
  powerMonitor.on('resume', () => {
    void engine?.supervisor.wake();
    void engine?.supervisor.retry();
    connectivity.probeNow();
  });
  takeJobs();
  identityService.onToken(() => {
    if (identityService.state.mode === 'signedIn') runner.signIn();
  });
  if (config.captureToken) {
    // Without the bundled page the runner takes the page's bearer (UA-446): on the live site, where the page signs in
    // itself and the app announces no identity, the token goes to the runner alone; end-to-end tests in CI mode have
    // no Auth0, and the stub page's bearer signs the app in, as before.
    const capture = new TokenCapture([config.apiOrigin], config.liveSite
      ? {
        signedIn: () => {
          identityService.pageSignIn(capture.current());
          runner.signIn();
        },
        signedOut: () => {
          identityService.pageSignIn(null);
          runner.signOut();
        },
      }
      : {
        signedIn: () => identityService.testSignIn(capture.current()!),
        signedOut: () => void identityService.signOut(),
      });
    const apiUrls = [`${config.apiOrigin}/api/*`];
    session.defaultSession.webRequest.onBeforeSendHeaders({ urls: apiUrls }, (details, callback) => {
      capture.observeRequest(details.url, details.requestHeaders);
      callback({ requestHeaders: details.requestHeaders });
    });
    session.defaultSession.webRequest.onCompleted({ urls: apiUrls }, (details) => capture.observeResponse(details.url, details.statusCode));
  }
  runner.onState((state) => {
    showRunnerState(state, updates.state, trayActions);
    log.write('state', { state: state.kind });
    takeJobs();
    if (state.kind === 'connected' || state.kind === 'running') updates.notRequired();
    // Our API refused the token: the identity service asks Auth0 for a new one, and the runner connects again with it.
    if (state.kind === 'signed-out' && identityService.state.mode === 'signedIn') void identityService.tokenRejected(identityService.token());
  });
  updates.onState((state) => {
    showRunnerState(runner.state, updates.state, trayActions);
    sendUpdate(mainWindow?.webContents ?? null, state, config.appOrigins);
    if (state.kind === 'update-required' && !requiredShown) {
      requiredShown = true;
      requiredDialog.show(state);
    } else {
      requiredDialog.update(state);
    }
  });
  showRunnerState(runner.state, updates.state, trayActions);
  log.write('started', { runnerId, version: app.getVersion(), hidden: presence.hidden });
  let quitting = false;
  app.on('before-quit', (event) => {
    quitRequested = true;
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    const hadJob = jobs.running !== null;
    // The coding agent is ended and its job reported as stopped before the app goes; the indexer's pass stops at its batch and the worker closes.
    const ended = jobs.quit();
    // After the job's own end, which is what its open dialog then reports.
    dialogs.leave();
    void ended.finally(async () => {
      runner.stop();
      sync.stop();
      identityService.stop();
      search.stop();
      await searchFeed.stop().catch((error: Error) => log.write('search stop failed', { error: describeError(error) }));
      await engine?.stop().catch((error: Error) => log.write('engine stop failed', { error: describeError(error) }));
      // Nothing of the run's MCP setup stays behind, even if the run's own cleanup didn't finish.
      if (hadJob) sweepRunFolders(runnerId);
      app.quit();
    });
  });
  if (!app.isPackaged) {
    // End-to-end tests read the runner's state from the main process.
    (globalThis as { __unbiaseRunner?: unknown }).__unbiaseRunner = {
      state: () => runner.state,
      label: () => stateLabel(runner.state),
      identity: () => identityService.state,
      // The offline and sync suites (UA-466) sign a web-build run in without Auth0, and read the Build store's rows.
      testSignIn: (token: string, user: HostUser) => identityService.testSignIn(token, user),
      rows: (sql: string, ...params: SQLInputValue[]) => store.raw(sql, ...params),
      sync: () => syncBridge.status(),
      logs: log.folder,
      job: () => jobs.running?.jobId ?? null,
      workspaces: () => workspaces.list(),
      openPage: trayActions.openPage,
      // Tests run with GENFLOWLY_TEST_SECRETS: in-memory secrets, never on the Mac.
      secret: (serverId: string, name: string) => secrets.get(serverId, name),
      agentData: () => agentData.summary(),
      search: () => search.status(),
      // The fake updater's record (GENFLOWLY_TEST_UPDATER), and the menu bar's menu as it reads now.
      updates: () => ({ state: updates.state, calls: backend instanceof FakeAutoUpdater ? backend.calls : null }),
      // The engine sidecar (GENFLOWLY_TEST_ENGINE_DIR): its state and pid, and a signed call to its api as the app makes one.
      engine: () => (engine ? { state: engine.supervisor.state, pid: engine.supervisor.pid, runActive: engine.supervisor.runIsActive } : null),
      // The relay (UA-610): a call through the facade as the page makes it, and the relayed routes the route table answered instead.
      facadeCall: async (method: string, apiPath: string, body?: unknown) => {
        if (!pageApi) throw new Error('The facade is not made yet.');
        const response = await pageApi(new Request(`${APP_SCHEME}://app${apiPath}`, {
          method,
          headers: callHeaders(),
          ...(body !== undefined && method !== 'GET' && method !== 'HEAD' && { body: JSON.stringify(body) }),
        }));
        const headers: Record<string, string> = {};
        response.headers.forEach((value, name) => { headers[name] = value; });
        return { status: response.status, body: await response.text().catch(() => ''), headers };
      },
      relayRoutes: () => ({ engine: [...relayRoutes.engine].sort(), app: [...relayRoutes.app].sort(), table: [...relayRoutes.table].sort(), calls: relayRoutes.calls }),
      pageCalls: () => [...pageCalls],
      openedAttachments: () => [...openedAttachments],
      engineCall: async (method: string, apiPath: string, body?: unknown) => {
        if (!engine) throw new Error('This build runs no engine.');
        const who = identityHeader(identityService.state);
        const reply = await engine.supervisor.request({
          method, path: apiPath, partition: who?.partition ?? null, headers: { 'content-type': 'application/json', ...(who && { [IDENTITY_HEADER]: JSON.stringify(who) }) },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        return { status: reply.status, body: reply.body.toString('utf8') };
      },
      tray: () => ({
        toolTip: trayToolTip(app.getName(), runner.state, updates.state, syncMenu()),
        items: trayMenuTemplate(runner.state, trayActions, updates.state, identityMenu(), syncMenu()).map((item) => ({ id: item.id ?? null, label: item.label ?? item.type ?? null, enabled: item.enabled ?? true })),
      }),
      clickTray: (id: string) => (trayMenuTemplate(runner.state, trayActions, updates.state, identityMenu(), syncMenu()).find((item) => item.id === id)?.click as (() => void) | undefined)?.(),
      // Hidden mode (UA-466): whether the run is hidden, whether the window is on screen, and a picture of its page, hidden or not.
      hidden: presence.hidden,
      windowVisible: (): boolean | null => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.isVisible() : null),
      screenshot: async (file: string): Promise<{ width: number; height: number; visible: boolean; captured: boolean }> => {
        const window = mainWindow;
        if (!window || window.isDestroyed()) throw new Error('The app has no window to picture.');
        try {
          const image = await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
          await fs.promises.writeFile(file, image.toPNG());
          return { ...image.getSize(), visible: window.isVisible(), captured: true };
        } catch (error) {
          // A hidden window on a Mac with no GPU for it (CI's runners) has nothing to capture: UnknownVizError.
          if (!/UnknownVizError/.test(String(error))) throw error;
          return { width: 0, height: 0, visible: window.isVisible(), captured: false };
        }
      },
    };
  }
  const connectors: ConnectorHandlerDeps = {
    device,
    keys,
    keysReady,
    localSecrets: secrets,
    forgetApproval: (serverId) => void localServerGate.forget(serverId),
    addressGate,
    server: serverCall({ apiOrigin: config.apiOrigin, fetch: appFetch, userAgent: desktopMarker(app.getVersion(), runnerId), token: (account) => identityService.accountToken(account), online }),
    log: (event, fields) => log.write(event, fields),
  };
  return { updates, showUpdateRequired, identity: identityService, facadeLog: (event, fields) => log.write(event, fields), connectors, connectorDrafts, items, buildStore: store, catalog, orchestrator, engine, online, reachesCloud: () => connectivity.reachesCloud() };
}

function createMainWindow(config: AppConfig, url = config.startUrl): BrowserWindow {
  const options = windowOptions({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: app.getName(),
    show: false,
    webPreferences: mainWindowPreferences(path.join(__dirname, 'preload.js'), config.appOrigins, !app.isPackaged),
  }, presence.hidden);
  const window = new BrowserWindow(options);
  holdSize(window, options, presence.hidden);
  const appOrigin = originOf(new URL(config.startUrl));
  const signIn = new BrowserSignIn({
    appOrigin,
    opener,
    view: {
      waiting: (request) => void window.loadURL(signInWaitingPage(request, appOrigin)),
      finish: (appUrl) => {
        void window.loadURL(appUrl);
        presence.show(window, { steal: true });
      },
      failed: (request, reason) => void window.loadURL(signInFailedPage(request, reason, appOrigin)),
    },
  });
  browserSignIn = signIn;
  window.on('closed', () => {
    if (browserSignIn === signIn) browserSignIn = null;
    void signIn.cancel();
  });
  guardNavigation(window.webContents, config.allowedOrigins, opener, (url) => {
    // An attachment the page opens (a reply's PDF, an image) is the Mac's to open, from the engine through the facade (UA-622).
    const attachmentId = attachmentContentId(url, APP_SCHEME_ORIGIN);
    if (attachmentId && pageApi) {
      const api = pageApi;
      void openAttachment(url, attachmentId, {
        api,
        dir: path.join(app.getPath('userData'), 'opened'),
        open: (file) => shell.openPath(file),
        hidden: presence.hidden,
        log: (event, fields) => pageLog?.(event, fields ?? {}),
      }).then((file) => { if (file) openedAttachments.push(file); }).catch((error: Error) => pageLog?.('attachment not opened', { reason: error.name }));
      return true;
    }
    const request = parseSignInRequest(url, config.signInOrigin);
    if (!request) return false;
    void signIn.start(request);
    return true;
  });
  window.webContents.on('did-fail-load', (_event, errorCode, description, _url, isMainFrame) => {
    // -3 is an aborted load, such as a redirect during sign-in.
    if (isMainFrame && errorCode !== -3) void window.loadURL(loadErrorPage(config.startUrl, description));
  });
  // Restarting to install an update, or quitting, closes every window: a page's beforeunload (the
  // agent editor's unsaved-changes guard) mustn't leave the app half-closed with nothing on screen.
  window.webContents.on('will-prevent-unload', (event) => {
    if (updater?.installing || quitRequested) event.preventDefault();
  });
  window.webContents.on('did-navigate', () => {
    noticeListening?.pageLeft();
  });
  window.once('ready-to-show', () => presence.show(window));
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });
  mainWindow = window;
  void window.loadURL(url);
  return window;
}

/** The web build packaged under Resources/web, or null when this bundle carries none. */
function packagedWebBuild(): string | null {
  const dir = path.join(process.resourcesPath, WEB_BUILD_RESOURCE);
  return fs.existsSync(path.join(dir, 'index.html')) ? dir : null;
}

/**
 * Opens the Build store in the agent data folder's index, once: the facade's handlers, the local
 * runs and the sync engine share the one handle, so the sync engine hears every write. A store
 * written by a newer app is refused before anything is touched (design rule 13): the person is
 * told to update, and the app quits rather than run without its Build data.
 */
function openBuildStore(log: (event: string, fields: LogFields) => void): BuildStore | null {
  if (buildStore) return buildStore;
  const file = AgentDataPaths.under(app.getPath('userData')).indexFile;
  try {
    const store = new BuildStore(file);
    log('build store opened', { schemaFrom: store.migrated.from, schemaTo: store.migrated.to });
    buildStore = store;
    return store;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof BuildStoreTooNewError) log('build store refused', { code: error.code, found: error.found, supported: error.supported });
    else log('build store failed', { error: describeError(error) });
    // The one native box the app shows; hidden mode (UA-466) has the log line alone.
    if (!presence.hidden) dialog.showErrorBox(error instanceof BuildStoreTooNewError ? 'Update Unbiase Code' : "Unbiase Code can't open its Build data", message);
    app.quit();
    return null;
  }
}

/** @param sessionsLeft why what the last run's pages kept is still in the profile, if it is */
async function start(sessionsLeft: string | null): Promise<void> {
  const config = resolveConfig({
    target: BUILD_TARGET,
    isPackaged: app.isPackaged,
    env: process.env,
    webBuildDir: app.isPackaged ? packagedWebBuild() : null,
  });
  const runnerId = getOrCreateRunnerId(fileRunnerIdStore(path.join(app.getPath('userData'), 'runner.json')));
  const userAgent = buildUserAgent(session.defaultSession.getUserAgent(), {
    name: app.getName(),
    version: app.getVersion(),
    runnerId,
  });
  session.defaultSession.setUserAgent(userAgent);
  app.userAgentFallback = userAgent;
  // Permissions go to the app's own pages only, never to a sign-in page the live site's window shows (UA-711).
  session.defaultSession.setPermissionRequestHandler(permissionHandler(config.appOrigins, presence.deniedPermissions));
  presence.dock(!app.isPackaged ? dockIcon(BUILD_TARGET, path.join(ASSETS, 'icon.png'), nativeImage) : null);

  // Unpackaged runs may pass the fake coding CLI its fixture; a packaged app passes nothing of its own.
  const passEnv = !app.isPackaged ? (process.env.GENFLOWLY_CLI_PASS_ENV ?? '').split(',').filter(Boolean) : [];
  // Where a coding agent's commands may connect: the deployment's list, else the default (UA-689).
  const commandDomains = readCommandDomains(path.join(__dirname, '..'), app.isPackaged);
  // No run reads or changes the app's own data, its trust records among it (UA-681).
  const appDirs = [app.getPath('userData'), app.getPath('logs')];
  const adapters = new AdapterRegistry([
    createClaudeCodeAdapter({ isPackaged: app.isPackaged, passEnv, commandDomains, appDirs }),
    createCodexAdapter({ isPackaged: app.isPackaged, passEnv, commandDomains, appDirs }),
    createOpenCodeAdapter({ isPackaged: app.isPackaged, passEnv, commandDomains, appDirs }),
  ]);
  // The step's Model lists (UA-561), read once now so the first editor open has them at hand.
  void adapters.models();
  const started = startRunner(config, runnerId, adapters);
  if (!started) return;
  const { updates, showUpdateRequired, identity: who, facadeLog, connectors, connectorDrafts, items, buildStore: store, catalog, orchestrator, engine, online, reachesCloud } = started;
  pageLog = facadeLog;
  if (sessionsLeft) facadeLog('page sessions not cleared', { reason: sessionsLeft });
  app.on('will-quit', () => store.close());
  // The page's API calls (UA-449): local handlers plug into the registry by name; the rest goes to our API with the account's token.
  const registry = new HandlerRegistry();
  wireBuildHandlers(registry, store, { catalog, orchestrator, connectors, ...(engine && { engine: relayHandler(engine.link) }) });
  const forTests = (api: (raw: Request) => Promise<Response>) => (app.isPackaged ? api : recorded(api, pageCalls));
  protocol.handle(APP_SCHEME, createAppSchemeHandler({
    webBuildDir: config.webBuildDir,
    attachmentOrigins: readAttachmentOrigins(path.join(__dirname, '..'), app.isPackaged),
    // The same facade answers the main process's own calls as This Mac (localCall).
    api: pageApi = forTests(createFacade({
      routes: buildRoutes(knownIdsFrom(store, orchestrator)),
      registry,
      identity: () => who.state,
      token: (account) => who.accountToken(account),
      onboardClaims: () => who.claims(),
      apiOrigin: config.apiOrigin,
      online,
      reachesCloud,
      fetch: appFetch,
      userAgent: desktopMarker(app.getVersion(), runnerId),
      accountGone: (account) => who.accountGone(account),
      log: facadeLog,
      ...(engine && { engine: () => engine.gate(), relay: engine.link, vault: vaultHalf({ keys: connectors.keys!, items, drafts: connectorDrafts, keysReady: connectors.keysReady, localSecrets: connectors.localSecrets!, device: connectors.device!, forgetApproval: connectors.forgetApproval, addressGate: connectors.addressGate, log: connectors.log }), relayed: (method: string, route: string, by: 'engine' | 'app' | 'table') => { relayRoutes[by].add(`${method} ${route}`); if (by !== 'app') relayRoutes.calls += 1; } }),
    })),
  }));
  // Only the main window's own page may ask the scheme anything (UA-465): a page on another origin gets no answer.
  guardAppScheme(session.defaultSession, () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.id : null), config.appOrigins,
    (details) => facadeLog('app scheme request refused', { resourceType: details.resourceType, webContents: details.webContentsId ?? null }));
  appearance = new AppearanceSetting(new JsonFile<{ appearance?: unknown }>(path.join(app.getPath('userData'), 'appearance.json'), () => ({})), nativeTheme);
  appearance.apply();
  refreshAppMenu = () => showAppMenu(config, updates, showUpdateRequired);
  showAppMenu(config, updates, showUpdateRequired);
  updates.onState(() => showAppMenu(config, updates, showUpdateRequired));
  createMainWindow(config);
  // With the bundled page the remembered account signs in again with its refresh token, and the page hears who the app
  // is as soon as it asks. On the live site the page keeps its own sign-in and the app's stays out of it (UA-446).
  if (!config.liveSite) void who.start();
  app.on('activate', () => {
    if (updates.installing || presence.hidden) return;
    if (!mainWindow || mainWindow.isDestroyed()) createMainWindow(config);
  });
  updates.start();
  // A menu bar app: with its windows closed the runner keeps taking jobs. Quit ends it.
  app.on('window-all-closed', () => undefined);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  // Only the one app that runs on this profile, and before Chromium has a file of it open.
  const sessionsLeft = endPageSessions(app.getPath('userData'));
  void app.whenReady().then(() => start(sessionsLeft));
}
