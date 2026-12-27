import { app, BrowserWindow, dialog, OpenDialogOptions, SaveDialogOptions } from 'electron';
import path from 'path';
import { JobDialogs, PathRequest } from '../runner/jobLoop';
import type { AddressApprovalRequest } from '../runner/mcp-bridge/addressApproval';
import type { LocalServerAnswer, LocalServerApprovalRequest } from '../runner/mcp-bridge/localApproval';
import { APPROVE_URL, approvalPage, CONFIRM_URL, connectorAddressPage, connectorAddressTitle, parseConnectorAddressAnswer, RUN_BUTTON, RUN_HOLD_MS, confirmPage, ConfirmRequest, PATH_URL, pathPage, pathTitle, parsePathAnswer, localServerPage, localServerTitle, parseApproval, parseConfirm, parseLocalServerAnswer, SECRET_URL, secretPage } from './jobDialogs';
import { holdSize, Presence, windowOptions } from './hidden';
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
    const step = request.stepName ? ` for the step "${request.stepName}"` : '';
    const chosen = await dialog.showOpenDialog({
      title: `Choose the folder for "${request.workspace}"`,
      message: `Which folder on this Mac is the workspace "${request.workspace}"${step}? Unbiase Code remembers it.`,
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
    const window = localWindow({ title: `${request.name} for ${request.server}`, width: 480, height: 300 }, this.presence);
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
    const window = localWindow({ title: pathTitle(request), width: 540, height: 380 }, this.presence);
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
        answer(url.startsWith(PATH_URL) ? parsePathAnswer(url) : null);
      });
      window.on('closed', () => answer(null));
      void window.loadURL(pathPage(request));
    });
  }

  /** Whether a destructive call from the page may go ahead (UA-719): yes only for its button; closing the window is no. */
  confirm(request: ConfirmRequest): Promise<boolean> {
    const window = localWindow({ title: request.title, width: 520, height: 360 }, this.presence);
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
        answer(url.startsWith(CONFIRM_URL) && parseConfirm(url));
      });
      window.on('closed', () => answer(false));
      void window.loadURL(confirmPage(request));
    });
  }

  /** Whether a local MCP server's command line may run (UA-681); null when the window closes or `signal` aborts first. */
  approveLocalServer(request: LocalServerApprovalRequest, signal?: AbortSignal): Promise<LocalServerAnswer | null> {
    return this.askAllow(localServerTitle(request), localServerPage(request), parseLocalServerAnswer, signal);
  }

  /** Whether a connector may reach a server at a private address (UA-801); null when the window closes or `signal` aborts first. */
  approveConnectorAddress(request: AddressApprovalRequest, signal?: AbortSignal): Promise<LocalServerAnswer | null> {
    return this.askAllow(connectorAddressTitle(request), connectorAddressPage(request), parseConnectorAddressAnswer, signal);
  }

  /** A page that offers Deny, Allow once and Always allow, in a window of its own. */
  private askAllow(title: string, page: string, parse: (url: string) => LocalServerAnswer | null, signal?: AbortSignal): Promise<LocalServerAnswer | null> {
    if (signal?.aborted) return Promise.resolve(null);
    const window = localWindow({ title, width: 560, height: 470 }, this.presence);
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
        answer(parse(url));
      });
      window.on('closed', () => answer(null));
      void window.loadURL(page);
    });
  }

  approve(request: Parameters<JobDialogs['approve']>[0], signal?: AbortSignal): ReturnType<JobDialogs['approve']> {
    if (signal?.aborted) return Promise.resolve(null);
    const window = localWindow({ title: `Run ${request.cli}?`, width: 520, height: 600 }, this.presence);
    return new Promise((resolve) => {
      let answered = false;
      const answer = (value: Awaited<ReturnType<JobDialogs['approve']>>) => {
        if (answered) return;
        answered = true;
        resolve(value);
        if (!window.isDestroyed()) window.close();
      };
      closeOnAbort(window, signal, answer);
      // Run is enabled RUN_HOLD_MS after the page loads; a Run before that is ignored.
      let released = false;
      window.webContents.once('did-finish-load', () => {
        const timer = setTimeout(() => {
          if (window.isDestroyed()) return;
          released = true;
          void window.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(RUN_BUTTON)}).disabled = false`).catch(() => undefined);
        }, RUN_HOLD_MS);
        window.once('closed', () => clearTimeout(timer));
      });
      window.webContents.on('will-navigate', (event, url) => {
        event.preventDefault();
        if (url.startsWith(`${APPROVE_URL}run`) && !released) return;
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
