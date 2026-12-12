import { app, BrowserWindow, Menu, nativeImage, session, shell, Tray } from 'electron';
import os from 'os';
import path from 'path';
import { createClaudeCodeAdapter } from '../adapters/claude-code';
import { AdapterRegistry } from '../adapters/registry';
import { RunnerApi } from '../runner/api';
import { RunnerLog } from '../runner/log';
import { Runner, RunnerState, stateLabel } from '../runner/runner';
import { TokenCapture } from '../runner/tokenCapture';
import { readBuildTarget } from './buildTarget';
import { BrowserSignIn, parseSignInRequest, signInFailedPage, signInWaitingPage } from './browserSignIn';
import { AppConfig, resolveConfig } from './config';
import { loadErrorPage } from './loadError';
import { trayIconName, trayMenuTemplate } from './tray';
import { buildMenuTemplate } from './menu';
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

function showWindow(): void {
  const [window] = BrowserWindow.getAllWindows();
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function showRunnerState(state: RunnerState, logsFolder: string): void {
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(path.join(ASSETS, `${trayIconName(state)}.png`)));
  }
  tray.setImage(nativeImage.createFromPath(path.join(ASSETS, `${trayIconName(state)}.png`)));
  tray.setToolTip(`${app.getName()}: ${stateLabel(state)}`);
  tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate(state, {
    showWindow,
    openLogs: () => void shell.openPath(logsFolder),
  })));
}

/**
 * The runner, signed in with the window's session: the token capture watches the page's calls to
 * our API, and the runner connects while it holds one. Its state shows in the menu bar.
 */
function startRunner(config: AppConfig, runnerId: string, adapters: AdapterRegistry): Runner {
  const capture = new TokenCapture([config.apiOrigin], { signedIn: () => runner.signIn(), signedOut: () => runner.signOut() });
  const log = new RunnerLog(path.join(app.getPath('logs'), 'runner.log'), () => [capture.current()]);
  const heartbeatMs = !app.isPackaged && process.env.GENFLOWLY_TEST_HEARTBEAT_MS ? Number(process.env.GENFLOWLY_TEST_HEARTBEAT_MS) : undefined;
  const runner = new Runner({
    api: new RunnerApi(config.apiOrigin, () => capture.current()),
    runnerId,
    deviceName: os.hostname(),
    appVersion: app.getVersion(),
    adapters: () => adapters.infos(),
    log: (event, fields) => log.write(event, fields),
    heartbeatMs,
  });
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
    showRunnerState(state, log.folder);
    log.write('state', { state: state.kind });
  });
  showRunnerState(runner.state, log.folder);
  log.write('started', { runnerId, version: app.getVersion() });
  app.on('before-quit', () => runner.stop());
  if (!app.isPackaged) {
    // End-to-end tests read the runner's state from the main process.
    (globalThis as { __unbiaseRunner?: unknown }).__unbiaseRunner = { state: () => runner.state, label: () => stateLabel(runner.state), logs: log.folder };
  }
  return runner;
}

function createMainWindow(config: AppConfig): BrowserWindow {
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
  void window.loadURL(config.startUrl);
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
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate(app.getName(), opener)));
  if (!app.isPackaged) app.dock?.setIcon(path.join(ASSETS, 'icon.png'));

  const adapters = new AdapterRegistry([createClaudeCodeAdapter({ isPackaged: app.isPackaged })]);
  startRunner(config, runnerId, adapters);
  createMainWindow(config);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow(config);
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });
  void app.whenReady().then(start);
}
