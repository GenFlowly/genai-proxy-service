import { app, BrowserWindow, dialog, OpenDialogOptions, SaveDialogOptions } from 'electron';
import path from 'path';
import { JobDialogs, PathRequest } from '../runner/jobLoop';
import type { AddressApprovalRequest } from '../runner/mcp-bridge/addressApproval';
import type { LocalServerAnswer, LocalServerApprovalRequest } from '../runner/mcp-bridge/localApproval';
import {
  APPROVE_URL, approvalPage, CONFIRM_URL, connectorAddressPage, connectorAddressTitle, confirmPage, ConfirmRequest, DIALOG_SIZES, LOCAL_SERVER_TITLE, localServerPage, parseApproval,
  parseConfirm, parseConnectorAddressAnswer, parseLocalServerAnswer, parsePathAnswer, PATH_URL, pathPage, pathTitle, READ_SCRIPT, RELEASE_SCRIPT, RUN_HOLD_MS, SECRET_TITLE, SECRET_URL, secretPage,
} from './jobDialogs';
import { holdSize, Presence, windowOptions } from './hidden';
import { named } from './page';
import { WEB_PREFERENCES } from './security';
import { parseUpdateAnswer, progressScript, sameDownload, UPDATE_REQUIRED_TITLE, UpdateRequiredAnswer, updateRequiredPage, UpdateRequiredView } from './updateDialog';
import type { UpdateState } from './updater';

/**
 * A small window of our own: sandboxed like the main one, no new windows, its answers caught as
 * navigations. In hidden mode (UA-466) it is made and loaded, but never shown.
 */
function localWindow(options: { title: string; width: number; height: number }, presence: Presence): BrowserWindow {
  const made = windowOptions({
    ...options,
    useContentSize: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    webPreferences: { ...WEB_PREFERENCES },
  }, presence.hidden);
  const window = new BrowserWindow(made);
  holdSize(window, made, presence.hidden);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // A question for the person goes above the main window, so it isn't missed behind it (UA-478).
  presence.float(window);
  window.once('ready-to-show', () => presence.show(window, { float: true, steal: true }));
  return window;
}

/** Closes the window when the job it asks for ends (a Stop, or the app quitting), answering null. */
function closeOnAbort(window: BrowserWindow, signal: AbortSignal | undefined, answer: (value: null) => void): void {
  if (!signal) return;
  const onAbort = () => answer(null);
  signal.addEventListener('abort', onAbort, { once: true });
  window.once('closed', () => signal.removeEventListener('abort', onAbort));
}

/**
 * Keeps the page's `data-hold` buttons disabled until all it asks about was seen (READ_SCRIPT) and
 * `holdMs` passed. Answers whether that is so now: a yes that comes sooner is not the person's.
 */
function heldUntilRead(window: BrowserWindow, holdMs = 0): () => boolean {
  let released = false;
  window.webContents.once('did-finish-load', () => {
    const held = holdMs > 0 && new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, holdMs);
      window.once('closed', () => clearTimeout(timer));
    });
    void Promise.all([window.webContents.executeJavaScript(READ_SCRIPT), held]).then(async () => {
      if (window.isDestroyed()) return;
      released = true;
      await window.webContents.executeJavaScript(RELEASE_SCRIPT);
    }).catch(() => undefined);
  });
  return () => released;
}

/**
 * The job's dialogs: the native folder picker, the run dialog, and the window for a local server's
 * secret. `testFolder` answers the folder picker in end-to-end tests, which can't drive a native
 * panel; in hidden mode (UA-466) a native panel never opens, so the picker answers null instead.
 */
export class ElectronJobDialogs implements JobDialogs {
  constructor(private readonly presence: Presence, private readonly testFolder?: string) {}

  async chooseFolder(request: { workspace: string; stepName: string | null }, signal?: AbortSignal): Promise<string | null> {
    if (this.testFolder) return this.testFolder;
    if (signal?.aborted || this.presence.hidden) return null;
    this.presence.bringForward();
    const step = request.stepName ? ` for the step "${named(request.stepName)}"` : '';
    const chosen = await dialog.showOpenDialog({
      title: 'Choose a folder',
      message: `Which folder on this Mac is the workspace "${named(request.workspace)}"${step}? Unbiase Code remembers it.`,
      buttonLabel: 'Use This Folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    return chosen.canceled ? null : chosen.filePaths[0] ?? null;
  }

  /** A folder on this Mac for a Code agent's step, picked on the app window (UA-491); null when the person cancels. */
  async pickFolder(window: BrowserWindow | null): Promise<string | null> {
    if (this.testFolder) return this.testFolder;
    if (this.presence.hidden) return null;
    const options: OpenDialogOptions = {
      title: 'Choose a folder',
      message: 'Which folder on this Mac should the step work in? Unbiase Code remembers it by its name.',
      buttonLabel: 'Use This Folder',
      properties: ['openDirectory', 'createDirectory'],
    };
    const chosen = window && !window.isDestroyed() ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return chosen.canceled ? null : chosen.filePaths[0] ?? null;
  }

  /** Where Export diagnostics writes its zip, from the save panel on the app window; null when the person cancels. */
  async saveDiagnostics(window: BrowserWindow | null, defaultName: string): Promise<string | null> {
    if (this.testFolder) return path.join(this.testFolder, defaultName);
    if (this.presence.hidden) return null;
    const options: SaveDialogOptions = {
      title: 'Export diagnostics',
      defaultPath: path.join(app.getPath('downloads'), defaultName),
      buttonLabel: 'Export',
      filters: [{ name: 'Zip archive', extensions: ['zip'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    };
    const chosen = window && !window.isDestroyed() ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    return chosen.canceled || !chosen.filePath ? null : chosen.filePath;
  }

  /** A local MCP server's missing secret, typed once; null when the person leaves the server out. */
  askSecret(request: { server: string; name: string }, cancelLabel?: string, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) return Promise.resolve(null);
    const window = localWindow({ title: SECRET_TITLE, ...DIALOG_SIZES.secret }, this.presence);
    return new Promise((resolve) => {
      let answered = false;
      const answer = (value: string | null) => {
        if (answered) return;
        answered = true;
        resolve(value);
        if (!window.isDestroyed()) window.close();
      };
      closeOnAbort(window, signal, answer);
      window.webContents.on('will-navigate', (event, url) => {
        event.preventDefault();
        if (!url.startsWith(`${SECRET_URL}save`)) return answer(null);
        void window.webContents.executeJavaScript("document.getElementById('secret').value")
          .then((value: unknown) => (typeof value === 'string' && value.trim() ? answer(value.trim()) : undefined))
          .catch(() => answer(null));
      });
      window.on('closed', () => answer(null));
      void window.loadURL(secretPage(request, cancelLabel));
    });
  }

  /** Whether the coding agent may use one path outside the job's folder (UA-681); null when the window closes or `signal` aborts first. */
  allowPath(request: PathRequest, signal: AbortSignal): Promise<'allow' | 'deny' | null> {
    if (signal.aborted) return Promise.resolve(null);
    const window = localWindow({ title: pathTitle(request), ...DIALOG_SIZES.path }, this.presence);
    const read = heldUntilRead(window);
    return new Promise((resolve) => {
      let answered = false;
      const answer = (value: 'allow' | 'deny' | null) => {
        if (answered) return;
        answered = true;
        resolve(value);
        if (!window.isDestroyed()) window.close();
      };
      closeOnAbort(window, signal, answer);
      window.webContents.on('will-navigate', (event, url) => {
        event.preventDefault();
        const given = url.startsWith(PATH_URL) ? parsePathAnswer(url) : null;
        if (given !== 'allow' || read()) answer(given);
      });
      window.on('closed', () => answer(null));
      void window.loadURL(pathPage(request));
    });
  }

  /** Whether a destructive call from the page may go ahead (UA-719): yes only for its button; closing the window is no. */
  confirm(request: ConfirmRequest): Promise<boolean> {
    const window = localWindow({ title: request.title, ...DIALOG_SIZES.confirm }, this.presence);
    const read = heldUntilRead(window);
    return new Promise((resolve) => {
      let answered = false;
      const answer = (value: boolean) => {
        if (answered) return;
        answered = true;
        resolve(value);
        if (!window.isDestroyed()) window.close();
      };
      window.webContents.on('will-navigate', (event, url) => {
        event.preventDefault();
        const yes = url.startsWith(CONFIRM_URL) && parseConfirm(url);
        if (!yes || read()) answer(yes);
      });
      window.on('closed', () => answer(false));
      void window.loadURL(confirmPage(request));
    });
  }

  /** Whether a local MCP server's command line may run (UA-681); null when the window closes or `signal` aborts first. */
  approveLocalServer(request: LocalServerApprovalRequest, signal?: AbortSignal): Promise<LocalServerAnswer | null> {
    return this.askAllow(LOCAL_SERVER_TITLE, DIALOG_SIZES.localServer, localServerPage(request), parseLocalServerAnswer, signal);
  }

  /** Whether a connector may reach a server at a private address (UA-801); null when the window closes or `signal` aborts first. */
  approveConnectorAddress(request: AddressApprovalRequest, signal?: AbortSignal): Promise<LocalServerAnswer | null> {
    return this.askAllow(connectorAddressTitle(request), DIALOG_SIZES.connectorAddress, connectorAddressPage(request), parseConnectorAddressAnswer, signal);
  }

  /** A page that offers Deny, Allow once and Always allow, in a window of its own. */
  private askAllow(title: string, size: { width: number; height: number }, page: string, parse: (url: string) => LocalServerAnswer | null, signal?: AbortSignal): Promise<LocalServerAnswer | null> {
    if (signal?.aborted) return Promise.resolve(null);
    const window = localWindow({ title, ...size }, this.presence);
    const read = heldUntilRead(window);
    return new Promise((resolve) => {
      let answered = false;
      const answer = (value: LocalServerAnswer | null) => {
        if (answered) return;
        answered = true;
        resolve(value);
        if (!window.isDestroyed()) window.close();
      };
      closeOnAbort(window, signal, answer);
      window.webContents.on('will-navigate', (event, url) => {
        event.preventDefault();
        const given = parse(url);
        if ((given !== 'once' && given !== 'always') || read()) answer(given);
      });
      window.on('closed', () => answer(null));
      void window.loadURL(page);
    });
  }

  approve(request: Parameters<JobDialogs['approve']>[0], signal?: AbortSignal): ReturnType<JobDialogs['approve']> {
    if (signal?.aborted) return Promise.resolve(null);
    const window = localWindow({ title: `Run ${request.cli}?`, ...DIALOG_SIZES.run }, this.presence);
    const read = heldUntilRead(window, RUN_HOLD_MS);
    return new Promise((resolve) => {
      let answered = false;
      const answer = (value: Awaited<ReturnType<JobDialogs['approve']>>) => {
        if (answered) return;
        answered = true;
        resolve(value);
        if (!window.isDestroyed()) window.close();
      };
      closeOnAbort(window, signal, answer);
      window.webContents.on('will-navigate', (event, url) => {
        event.preventDefault();
        if (url.startsWith(`${APPROVE_URL}run`) && !read()) return;
        answer(url.startsWith(APPROVE_URL) ? parseApproval(url, request) : null);
      });
      window.on('closed', () => answer(null));
      void window.loadURL(approvalPage(request));
    });
  }
}

/**
 * The Update required dialog, one at a time, kept in step with the updater. Its buttons come back
 * as navigations: Not now closes it, the others go to `answer`.
 */
export class UpdateRequiredDialog {
  private window: BrowserWindow | null = null;
  private minimumVersion = '';
  /** The state the open dialog's page was drawn for. */
  private shown: UpdateRequiredView | null = null;

  constructor(private readonly presence: Presence, private readonly answer: (answer: Exclude<UpdateRequiredAnswer, 'not-now'>) => void) {}

  /** Opens the dialog for this state, or brings it forward. */
  show(state: UpdateRequiredView): void {
    if (state.kind === 'update-required') this.minimumVersion = state.minimumVersion;
    if (this.window && !this.window.isDestroyed()) {
      this.update(state);
      this.presence.show(this.window, { float: true });
      return;
    }
    const window = localWindow({ title: UPDATE_REQUIRED_TITLE, width: 460, height: 206 }, this.presence);
    window.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      const answer = parseUpdateAnswer(url);
      if (answer === 'not-now') window.close();
      else if (answer) this.answer(answer);
    });
    window.on('closed', () => {
      if (this.window === window) {
        this.window = null;
        this.shown = null;
      }
    });
    this.window = window;
    this.shown = state;
    void window.loadURL(updateRequiredPage(state, this.minimumVersion));
  }

  /**
   * Shows the updater's new state in an open dialog; closes it once no update is required. A
   * download moving on redraws the status and the bar in place.
   */
  update(state: UpdateState): void {
    if (state.kind === 'update-required') this.minimumVersion = state.minimumVersion;
    const window = this.window;
    if (!window || window.isDestroyed() || state.kind === 'up-to-date') return;
    if (state.kind !== 'update-required' && state.kind !== 'ready') {
      this.shown = null;
      window.close();
      return;
    }
    const before = this.shown;
    this.shown = state;
    if (before && sameDownload(before, state)) {
      window.webContents.executeJavaScript(progressScript(state, this.minimumVersion)).catch(() => undefined);
      return;
    }
    void window.loadURL(updateRequiredPage(state, this.minimumVersion));
  }
}
