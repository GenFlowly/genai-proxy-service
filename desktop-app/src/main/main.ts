import { app, BrowserWindow, Menu, nativeImage, safeStorage, session, shell, Tray } from 'electron';
import os from 'os';
import path from 'path';
import { createClaudeCodeAdapter } from '../adapters/claude-code';
import { createCodexAdapter } from '../adapters/codex';
import { createOpenCodeAdapter } from '../adapters/opencode';
import { AdapterRegistry } from '../adapters/registry';
import { RunnerApi } from '../runner/api';
import { JobLoop } from '../runner/jobLoop';
import { JsonFile } from '../runner/jsonFile';
import { McpHost, sweepRunFolders } from '../runner/mcp-bridge/host';
import { testLocalServer } from '../runner/mcp-bridge/localServer';
import { localServers, serverOptions } from '../runner/mcpServers';
import { after, EncryptedSecrets, keychainOnly, LegacyKeychainSecrets, MemorySecrets, moveLegacySecrets, SecretStore } from '../runner/secrets';
import { cliEnv } from '../adapters/cliProcess';
import { loginShellPath } from '../adapters/shellPath';
import { RunnerLog } from '../runner/log';
import { Runner, RunnerState, stateLabel } from '../runner/runner';
import { TokenCapture } from '../runner/tokenCapture';
import { Workspaces } from '../runner/workspaces';
import { readBuildTarget } from './buildTarget';
import { BrowserSignIn, parseSignInRequest, signInFailedPage, signInWaitingPage } from './browserSignIn';
import { AppConfig, resolveConfig } from './config';
import { ElectronJobDialogs, PreferencesSource } from './electronDialogs';
import { parsePreferences } from '../runner/preferences';
import { loadErrorPage } from './loadError';
import { TrayActions, trayIconName, trayMenuTemplate } from './tray';
import { buildMenuTemplate } from './menu';
import { navigateTo, pageUrl } from './navigation';
import { fileRunnerIdStore, getOrCreateRunnerId } from './runnerId';
import { ExternalOpener, guardNavigation, permissionHandler, WEB_PREFERENCES } from './security';
import { buildUserAgent } from './userAgent';

// Looked up on every call, so end-to-end tests can replace shell.openExternal in this process.
const opener: ExternalOpener = { openExternal: (url) => shell.openExternal(url) };

const ASSETS = path.join(__dirname, '..', '..', 'assets');

// Tests give each run its own profile, logs included. A packaged app always uses the standard one.
if (!app.isPackaged && process.env.GENFLOWLY_USER_DATA_DIR) {
  app.setPath('userData', process.env.GENFLOWLY_USER_DATA_DIR);
  app.setAppLogsPath(path.join(process.env.GENFLOWLY_USER_DATA_DIR, 'logs'));
}

// Held for the app's life: a tray the garbage collector takes leaves the menu bar.
let tray: Tray | null = null;
// The web app's window; the run dialog and the Preferences window are others.
let mainWindow: BrowserWindow | null = null;

function showWindow(): void {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/**
 * Opens one of the web app's pages, from the Go menu or the menu bar. The menus are made before the
 * window, and the window may have been closed since, so it is looked up here and made again if gone.
 */
function openPage(config: AppConfig, pagePath: string): void {
  const window = mainWindow;
  if (!window || window.isDestroyed()) {
    createMainWindow(config, pageUrl(pagePath, config.startUrl));
    return;
  }
  showWindow();
  void navigateTo(window.webContents, pagePath, config);
}

function showRunnerState(state: RunnerState, actions: TrayActions): void {
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(path.join(ASSETS, `${trayIconName(state)}.png`)));
  }
  tray.setImage(nativeImage.createFromPath(path.join(ASSETS, `${trayIconName(state)}.png`)));
  tray.setToolTip(`${app.getName()}: ${stateLabel(state)}`);
  tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate(state, actions)));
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
 * Local MCP servers' secrets, locked with the app's own key in its profile (UA-232). The Keychain
 * items earlier versions kept are moved in first; a profile made for tests leaves them where they
 * are, unless GENFLOWLY_TEST_MOVE_SECRETS asks (a live check).
 */
function localSecrets(log: RunnerLog): SecretStore {
  const test = testSecrets();
  if (test) return test;
  const mockKeychain = app.isPackaged && app.commandLine.hasSwitch('use-mock-keychain');
  const store = new EncryptedSecrets(path.join(app.getPath('userData'), 'mcp-secrets.json'), keychainOnly(safeStorage, mockKeychain));
  const testProfile = !app.isPackaged && !!process.env.GENFLOWLY_USER_DATA_DIR && process.env.GENFLOWLY_TEST_MOVE_SECRETS !== '1';
  if (testProfile) return store;
  const moving = moveLegacySecrets(new LegacyKeychainSecrets(), store).then(({ moved, remaining }) => {
    if (moved || remaining) log.write('mcp secrets moved out of the shared Keychain items', { moved, remaining });
  });
  return after(moving, store);
}

/**
 * The runner, signed in with the window's session: the token capture watches the page's calls to
 * our API, and the runner connects while it holds one. Its state shows in the menu bar.
 */
function startRunner(config: AppConfig, runnerId: string, adapters: AdapterRegistry): { runner: Runner; openPreferences: () => void } {
  // An open Preferences window follows the sign-in: it lists the preferences once there is one.
  const capture = new TokenCapture([config.apiOrigin], {
    signedIn: () => {
      runner.signIn();
      dialogs.refreshPreferences();
    },
    signedOut: () => {
      runner.signOut();
      dialogs.refreshPreferences();
    },
  });
  const log = new RunnerLog(path.join(app.getPath('logs'), 'runner.log'), () => [capture.current()]);
  const heartbeatMs = !app.isPackaged && process.env.GENFLOWLY_TEST_HEARTBEAT_MS ? Number(process.env.GENFLOWLY_TEST_HEARTBEAT_MS) : undefined;
  const api = new RunnerApi(config.apiOrigin, () => capture.current());
  const workspaces = new Workspaces(path.join(app.getPath('userData'), 'workspaces.json'));
  const dialogs = new ElectronJobDialogs(!app.isPackaged ? process.env.GENFLOWLY_TEST_FOLDER : undefined);
  // A crash leaves its run's MCP setup and sockets behind; they go before the next job.
  const swept = sweepRunFolders(runnerId);
  if (swept) log.write('mcp leftovers deleted', { folders: swept });
  const reported = new JsonFile<string[]>(path.join(app.getPath('userData'), 'mcp-reported.json'), () => []);
  const secrets = localSecrets(log);
  const jobs = new JobLoop({
    api,
    runnerId,
    adapters,
    workspaces,
    dialogs,
    currentJobPath: path.join(app.getPath('userData'), 'current-job.json'),
    log: (event, fields) => log.write(event, fields),
    onJob: (running) => runner.setJob(running && { step: running.job.settings.stepName ?? 'Coding agent', agent: running.cli }),
    onPreferenceSaved: () => dialogs.refreshPreferences(),
    serverOptions: async () => serverOptions(...(await Promise.all([api.listConnectors(), api.listLocalServers()]))),
    mcp: async (job) => McpHost.start({
      runnerId,
      jobId: job.jobId,
      servers: job.preferences?.mcpServers ?? [],
      api: {
        mcpTools: (jobId) => api.mcpTools(runnerId, jobId),
        mcpCall: (jobId, call) => api.mcpCall(runnerId, jobId, call),
        reportLocalTools: (serverId, tools) => api.reportLocalTools(serverId, tools),
      },
      secrets,
      askSecret: (request) => dialogs.askSecret(request),
      reported: { has: (key) => reported.read().includes(key), add: (key) => reported.write([...reported.read(), key]) },
      env: cliEnv(await loginShellPath(), []),
      log: (event, fields) => log.write(event, fields),
    }),
  });
  const runner = new Runner({
    api,
    runnerId,
    deviceName: os.hostname(),
    appVersion: app.getVersion(),
    adapters: () => adapters.infos(),
    log: (event, fields) => log.write(event, fields),
    heartbeatMs,
    onStopJobs: (jobIds) => jobs.stopJobs(jobIds),
    holding: () => jobs.running?.jobId ?? null,
  });
  // Preferences live in our app: the window reads and changes them through our API.
  const preferences: PreferencesSource = {
    load: async () => {
      if (!capture.current()) return { kind: 'signed-out' };
      const [reply, connectors, locals] = await Promise.all([api.listPreferences(), api.listConnectors(), api.listLocalServers()]);
      if (reply.status === 401) return { kind: 'signed-out' };
      if (reply.status !== 200) return { kind: 'failed' };
      const servers = localServers(locals);
      return {
        kind: 'loaded',
        preferences: parsePreferences(reply.body),
        servers: serverOptions(connectors, locals),
        locals: await Promise.all(servers.map(async (server) => ({
          server,
          secrets: await Promise.all(server.secretNames.map(async (name) => ({ name, set: (await secrets.get(server.id, name)) !== null }))),
        }))),
      };
    },
    save: async (scope, id, level, servers) => {
      const reply = await api.savePreference(scope, id, level, servers);
      log.write('preference changed', { scope, status: reply.status, ...(servers && { servers: servers.length }) });
    },
    storeSecret: async (serverId, name, value) => {
      await secrets.set(serverId, name, value);
      log.write('mcp secret kept', { server: serverId, name });
    },
    forgetSecret: async (serverId, name) => {
      await secrets.delete(serverId, name);
      log.write('mcp secret removed', { server: serverId, name });
    },
    test: async (serverId) => {
      const server = localServers(await api.listLocalServers()).find((s) => s.id === serverId);
      if (!server) return { error: 'This server is no longer in Unbiase AI.' };
      const outcome = await testLocalServer(server, { secrets, env: cliEnv(await loginShellPath(), []), report: (id, tools) => api.reportLocalTools(id, tools) });
      log.write('mcp server tested', { server: serverId, ok: !('error' in outcome) });
      return outcome;
    },
    clear: async (scope, id) => {
      const reply = await api.clearPreference(scope, id);
      log.write('preference cleared', { scope, status: reply.status });
    },
  };
  const openPreferences = () => dialogs.openPreferences(workspaces, preferences);
  const trayActions: TrayActions = {
    showWindow,
    openPage: (pagePath) => openPage(config, pagePath),
    openPreferences,
    openLogs: () => void shell.openPath(log.folder),
  };
  const apiUrls = [`${config.apiOrigin}/api/*`];
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: apiUrls }, (details, callback) => {
    capture.observeRequest(details.url, details.requestHeaders);
    callback({ requestHeaders: details.requestHeaders });
  });
  session.defaultSession.webRequest.onCompleted({ urls: apiUrls }, (details) => capture.observeResponse(details.url, details.statusCode));
  // The web app signs out through Auth0's logout page.
  session.defaultSession.webRequest.onBeforeRequest({ urls: [`${config.signInOrigin}/v2/logout*`] }, (_details, callback) => {
    capture.signOut();
    callback({});
  });
  runner.onState((state) => {
    showRunnerState(state, trayActions);
    log.write('state', { state: state.kind });
    if (state.kind === 'connected' || state.kind === 'running') jobs.start();
    if (state.kind === 'signed-out') jobs.pause();
  });
  showRunnerState(runner.state, trayActions);
  log.write('started', { runnerId, version: app.getVersion() });
  let quitting = false;
  app.on('before-quit', (event) => {
    if (quitting) return;
    quitting = true;
    if (!jobs.running) {
      runner.stop();
      return;
    }
    // The coding agent is ended and its job reported as stopped before the app goes.
    event.preventDefault();
    void jobs.quit().finally(() => {
      runner.stop();
      // Nothing of the run's MCP setup stays behind, even if the run's own cleanup didn't finish.
      sweepRunFolders(runnerId);
      app.quit();
    });
  });
  if (!app.isPackaged) {
    // End-to-end tests read the runner's state from the main process.
    (globalThis as { __unbiaseRunner?: unknown }).__unbiaseRunner = {
      state: () => runner.state,
      label: () => stateLabel(runner.state),
      logs: log.folder,
      job: () => jobs.running?.jobId ?? null,
      workspaces: () => workspaces.list(),
      openPreferences,
      openPage: trayActions.openPage,
      // Tests run with GENFLOWLY_TEST_SECRETS: in-memory secrets, never on the Mac.
      secret: (serverId: string, name: string) => secrets.get(serverId, name),
    };
  }
  return { runner, openPreferences };
}

function createMainWindow(config: AppConfig, url = config.startUrl): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: app.getName(),
    show: false,
    webPreferences: { ...WEB_PREFERENCES },
  });
  const appOrigin = new URL(config.startUrl).origin;
  const signIn = new BrowserSignIn({
    appOrigin,
    opener,
    view: {
      waiting: (request) => void window.loadURL(signInWaitingPage(request, appOrigin)),
      finish: (appUrl) => {
        void window.loadURL(appUrl);
        if (window.isMinimized()) window.restore();
        window.show();
        app.focus({ steal: true });
      },
      failed: (request, reason) => void window.loadURL(signInFailedPage(request, reason, appOrigin)),
    },
  });
  window.on('closed', () => void signIn.cancel());
  guardNavigation(window.webContents, config.allowedOrigins, opener, (url) => {
    const request = parseSignInRequest(url, config.signInOrigin);
    if (!request) return false;
    void signIn.start(request);
    return true;
  });
  window.webContents.on('did-fail-load', (_event, errorCode, description, _url, isMainFrame) => {
    // -3 is an aborted load, such as a redirect during sign-in.
    if (isMainFrame && errorCode !== -3) void window.loadURL(loadErrorPage(config.startUrl, description));
  });
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });
  mainWindow = window;
  void window.loadURL(url);
  return window;
}

async function start(): Promise<void> {
  const config = resolveConfig({
    target: readBuildTarget(path.join(__dirname, '..'), app.isPackaged),
    isPackaged: app.isPackaged,
    env: process.env,
  });
  const runnerId = getOrCreateRunnerId(fileRunnerIdStore(path.join(app.getPath('userData'), 'runner.json')));
  const userAgent = buildUserAgent(session.defaultSession.getUserAgent(), {
    name: app.getName(),
    version: app.getVersion(),
    runnerId,
  });
  session.defaultSession.setUserAgent(userAgent);
  app.userAgentFallback = userAgent;
  session.defaultSession.setPermissionRequestHandler(permissionHandler(config.allowedOrigins));
  if (!app.isPackaged) app.dock?.setIcon(path.join(ASSETS, 'icon.png'));

  // Unpackaged runs may pass the fake coding CLI its fixture; a packaged app passes nothing of its own.
  const passEnv = !app.isPackaged ? (process.env.GENFLOWLY_CLI_PASS_ENV ?? '').split(',').filter(Boolean) : [];
  const adapters = new AdapterRegistry([
    createClaudeCodeAdapter({ isPackaged: app.isPackaged, passEnv }),
    createCodexAdapter({ isPackaged: app.isPackaged, passEnv }),
    createOpenCodeAdapter({ isPackaged: app.isPackaged, passEnv }),
  ]);
  const { openPreferences } = startRunner(config, runnerId, adapters);
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate(app.getName(), opener, openPreferences, (pagePath) => openPage(config, pagePath))));
  createMainWindow(config);
  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) createMainWindow(config);
  });
  // A menu bar app: with its windows closed the runner keeps taking jobs. Quit ends it.
  app.on('window-all-closed', () => undefined);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  void app.whenReady().then(start);
}
