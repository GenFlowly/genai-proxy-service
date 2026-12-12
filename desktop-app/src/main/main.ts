import { app, BrowserWindow, Menu, session, shell } from 'electron';
import path from 'path';
import { readBuildTarget } from './buildTarget';
import { BrowserSignIn, parseSignInRequest, signInFailedPage, signInWaitingPage } from './browserSignIn';
import { AppConfig, resolveConfig } from './config';
import { loadErrorPage } from './loadError';
import { buildMenuTemplate } from './menu';
import { fileRunnerIdStore, getOrCreateRunnerId } from './runnerId';
import { ExternalOpener, guardNavigation, permissionHandler, WEB_PREFERENCES } from './security';
import { buildUserAgent } from './userAgent';

// Looked up on every call, so end-to-end tests can replace shell.openExternal in this process.
const opener: ExternalOpener = { openExternal: (url) => shell.openExternal(url) };

// Tests give each run its own profile. A packaged app always uses the standard one.
if (!app.isPackaged && process.env.GENFLOWLY_USER_DATA_DIR) {
  app.setPath('userData', process.env.GENFLOWLY_USER_DATA_DIR);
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
  if (!app.isPackaged) app.dock?.setIcon(path.join(__dirname, '..', '..', 'assets', 'icon.png'));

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
