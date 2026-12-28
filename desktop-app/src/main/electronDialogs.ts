import { app, BrowserWindow, dialog, OpenDialogOptions, SaveDialogOptions } from 'electron';
import path from 'path';
import { JobDialogs, PathRequest } from '../runner/jobLoop';
import type { AddressApprovalRequest } from '../runner/mcp-bridge/addressApproval';
import type { LocalServerAnswer, LocalServerApprovalRequest } from '../runner/mcp-bridge/localApproval';
import { type AskedBy, TooLongToShow, untilAborted } from '../runner/mcp-bridge/questions';
import { DialogLine } from './dialogLine';
import {
  APPROVE_URL, approvalPage, CONFIRM_URL, connectorAddressPage, connectorAddressTitle, confirmPage, ConfirmRequest, DIALOG_SIZES, GUARD_SCRIPT, HOLD_MS, HOLD_SCRIPT, LOCAL_SERVER_TITLE,
  localServerPage, PAINTED_SCRIPT, parseApproval, parseConfirm, parseConnectorAddressAnswer, parseLocalServerAnswer, parsePathAnswer, PATH_URL, pathPage, pathTitle, READ_CHANGE_SCRIPT, READ_SCRIPT, RELEASE_SCRIPT,
  SECRET_TITLE, SECRET_URL, secretPage,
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

/** The most a dialog may hold the line for, whatever asks: longer than anyone's own wait (ASK_MS, APPROVAL_ASK_MS), enough to fetch a secret. */
const MOST_OPEN_MS = 15 * 60_000;

/** The most characters of a page's data URL that Chromium opens (kMaxURLChars, 2 MiB): past it loadURL fails with ERR_INVALID_URL. */
export const MAX_PAGE_CHARS = 2 * 1024 * 1024;

/** The answers that allow nothing. */
const refuses = (answer: unknown) => answer === null || answer === false || answer === 'deny';

/**
 * Keeps the page's `data-hold` buttons disabled until all it asks about was seen (READ_SCRIPT) and
 * the window was in front, painted, for HOLD_MS; losing the front starts that again. `free` is
 * whether they may be pressed now: a yes that comes sooner is not the person's. `seen` is whether
 * the dialog was ever in front for that long: a no that comes sooner is a press meant for something
 * else. A window that is never shown (hidden mode) counts as in front.
 */
function heldButtons(window: BrowserWindow, presence: Presence): { free(): boolean; seen(): boolean } {
  const run = (script: string): Promise<unknown> => (window.isDestroyed() ? Promise.resolve(null) : window.webContents.executeJavaScript(script).catch(() => null));
  let front = presence.hidden || window.isFocused();
  let painted = false;
  let read = false;
  let waited = false;
  let seen = false;
  let timer: NodeJS.Timeout | undefined;
  const hold = () => {
    clearTimeout(timer);
    if (waited) void run(HOLD_SCRIPT);
    waited = false;
  };
  const begin = () => {
    hold();
    if (!front || !painted) return;
    timer = setTimeout(() => {
      waited = true;
      seen = true;
      void run(RELEASE_SCRIPT);
    }, HOLD_MS);
  };
  const hearRead = async () => {
    for (let now = await run(READ_CHANGE_SCRIPT); typeof now === 'boolean'; now = await run(READ_CHANGE_SCRIPT)) read = now;
    read = false;
  };
  window.on('focus', () => {
    front = true;
    begin();
  });
  window.on('blur', () => {
    front = false;
    hold();
  });
  window.once('closed', () => clearTimeout(timer));
  window.once('ready-to-show', () => void run(PAINTED_SCRIPT).then((done) => {
    if (done !== true || window.isDestroyed()) return;
    painted = true;
    front ||= window.isFocused();
    begin();
  }));
  window.webContents.once('did-finish-load', () => {
    void run(GUARD_SCRIPT);
    void run(READ_SCRIPT);
    void hearRead();
  });
  return { free: () => read && waited, seen: () => seen };
}

/** One dialog of ours: its page, and what a navigation of it answers. */
interface Asked<T> {
  title: string;
  size: { width: number; height: number };
  page: string;
  /** The answer a navigation gave, null for none; undefined leaves the dialog open. */
  answer(url: string, window: BrowserWindow): T | null | undefined | Promise<T | null | undefined>;
  /** Aborted when whoever asks is gone: the dialog closes, or never opens. */
  signal?: AbortSignal;
  /** Hears that the dialog is up. */
  shown?: () => void;
}

/**
 * The app's dialogs, one at a time (DialogLine): the native folder and save panels, the run dialog,
 * and our own windows for a local server's command line and secret, a private address, a path and a
 * destructive call. An answer that allows something counts only from buttons that are free
 * (heldButtons), and a no only once the dialog could be seen; a press before that leaves it open.
 * A closed window, an aborted signal and an app that is quitting (`leave`) are no answer: null.
 * What is too long for a page is refused with TooLongToShow. `testFolder` answers the folder picker
 * in end-to-end tests, which can't drive a native panel; in hidden mode (UA-466) a native panel never
 * opens, so the picker answers null instead.
 */
export class ElectronJobDialogs implements JobDialogs {
  private readonly line = new DialogLine();
  /** Aborted while the app is quitting. */
  private leaving = new AbortController();

  constructor(private readonly presence: Presence, private readonly testFolder?: string) {}

  /**
   * The app is about to quit, or to close its windows for an update: every question that is open or
   * in the line ends without an answer, and none opens, until `stay`. A window that opened then would
   * keep the app from quitting.
   */
  leave(): void {
    this.leaving.abort();
  }

  /** The quit was called off. */
  stay(): void {
    if (this.leaving.signal.aborted) this.leaving = new AbortController();
  }

  /** Whoever asks is gone, or the app is going. */
  private ending(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.leaving.signal]) : this.leaving.signal;
  }

  async chooseFolder(request: { workspace: string; stepName: string | null; agentName?: string | null }, signal?: AbortSignal): Promise<string | null> {
    if (this.testFolder) return this.testFolder;
    if (this.presence.hidden) return null;
    const step = request.stepName ? ` for the step "${named(request.stepName)}"${request.agentName ? ` of "${named(request.agentName)}"` : ''}` : '';
    return this.panel(async () => {
      this.presence.bringForward();
      const chosen = await dialog.showOpenDialog({
        title: 'Choose a folder',
        message: `Which folder on this Mac is the workspace "${named(request.workspace)}"${step}? Unbiase Code remembers it.`,
        buttonLabel: 'Use This Folder',
        properties: ['openDirectory', 'createDirectory'],
      });
      return chosen.canceled ? null : chosen.filePaths[0] ?? null;
    }, signal);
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
    return this.panel(async () => {
      const chosen = window && !window.isDestroyed() ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      return chosen.canceled ? null : chosen.filePaths[0] ?? null;
    });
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
    return this.panel(async () => {
      const chosen = window && !window.isDestroyed() ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
      return chosen.canceled || !chosen.filePath ? null : chosen.filePath;
    });
  }

  /** A local MCP server's missing secret, typed once; null when the person leaves the server out. */
  askSecret(request: { server: string; name: string; by?: AskedBy }, cancelLabel?: string, signal?: AbortSignal): Promise<string | null> {
    return this.ask({
      title: SECRET_TITLE, size: DIALOG_SIZES.secret, page: secretPage(request, cancelLabel), signal,
      answer: async (url, window) => {
        if (!url.startsWith(`${SECRET_URL}save`)) return null;
        const value: unknown = await window.webContents.executeJavaScript("document.getElementById('secret').value").catch(() => null);
        if (typeof value !== 'string') return null;
        return value.trim() || undefined;
      },
    });
  }

  /** Whether the coding agent may use one path outside the job's folder (UA-681); null when the window closes or `signal` aborts first. */
  allowPath(request: PathRequest, signal: AbortSignal, shown?: () => void): Promise<'allow' | 'deny' | null> {
    return this.ask({ title: pathTitle(request), size: DIALOG_SIZES.path, page: pathPage(request), signal, shown, answer: (url) => (url.startsWith(PATH_URL) ? parsePathAnswer(url) : null) });
  }

  /** Whether a destructive call from the page may go ahead (UA-719): yes only for its button; closing the window is no. */
  async confirm(request: ConfirmRequest): Promise<boolean> {
    return await this.ask({ title: request.title, size: DIALOG_SIZES.confirm, page: confirmPage(request), answer: (url) => url.startsWith(CONFIRM_URL) && parseConfirm(url, request) }) ?? false;
  }

  /** Whether a local MCP server's command line may run (UA-681); null when the window closes or `signal` aborts first. */
  approveLocalServer(request: LocalServerApprovalRequest, signal?: AbortSignal, shown?: () => void): Promise<LocalServerAnswer | null> {
    return this.ask({ title: LOCAL_SERVER_TITLE, size: DIALOG_SIZES.localServer, page: localServerPage(request), signal, shown, answer: parseLocalServerAnswer });
  }

  /** Whether a connector may reach a server at a private address (UA-801) and have its key sent to the server it leads to (UA-663); null when the window closes or `signal` aborts first. */
  approveConnectorAddress(request: AddressApprovalRequest, signal?: AbortSignal, shown?: () => void): Promise<LocalServerAnswer | null> {
    return this.ask({ title: connectorAddressTitle(request), size: DIALOG_SIZES.connectorAddress, page: connectorAddressPage(request), signal, shown, answer: parseConnectorAddressAnswer });
  }

  approve(request: Parameters<JobDialogs['approve']>[0], signal?: AbortSignal, shown?: () => void): ReturnType<JobDialogs['approve']> {
    return this.ask({
      title: `Run ${request.cli}?`, size: DIALOG_SIZES.run, page: approvalPage(request), signal, shown,
      answer: (url) => (url.startsWith(APPROVE_URL) ? parseApproval(url, request) : null),
    });
  }

  /** Opens a dialog of ours in its turn. */
  private async ask<T>(asked: Asked<T>): Promise<T | null> {
    if (asked.page.length > MAX_PAGE_CHARS) throw new TooLongToShow();
    const signal = this.ending(asked.signal);
    const leave = await this.line.enter(signal);
    try {
      return signal.aborted ? null : await this.open({ ...asked, signal });
    } finally {
      leave();
    }
  }

  private open<T>({ title, size, page, answer, signal, shown }: Asked<T> & { signal: AbortSignal }): Promise<T | null> {
    const window = localWindow({ title, ...size }, this.presence);
    const buttons = heldButtons(window, this.presence);
    return new Promise((resolve) => {
      const close = (value: T | null) => {
        resolve(value);
        if (!window.isDestroyed()) window.destroy();
      };
      const stop = () => close(null);
      const timer = setTimeout(stop, MOST_OPEN_MS);
      signal.addEventListener('abort', stop, { once: true });
      window.once('closed', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        resolve(null);
      });
      window.once('ready-to-show', () => shown?.());
      window.webContents.on('will-navigate', (event, url) => {
        event.preventDefault();
        const free = buttons.free();
        const seen = buttons.seen();
        void Promise.resolve(answer(url, window)).then((given) => {
          if (given === undefined) return;
          if (refuses(given) ? seen : free) close(given);
        }, stop);
      });
      window.webContents.once('render-process-gone', stop);
      window.loadURL(page).catch(stop);
    });
  }

  /**
   * A panel of macOS's, in its turn. The hold can't reach one, so it opens only once HOLD_MS passed
   * since the last dialog closed. Nor can it be closed from here: when `signal` aborts, or it was
   * open for as long as any dialog may be, the next one no longer waits for it.
   */
  private async panel<T>(open: () => Promise<T | null>, asker?: AbortSignal): Promise<T | null> {
    const signal = this.ending(asker);
    const leave = await this.line.enter(signal);
    const timers: NodeJS.Timeout[] = [];
    try {
      await untilAborted(new Promise((resolve) => timers.push(setTimeout(resolve, HOLD_MS - this.line.sinceLast()))), signal);
      if (signal.aborted) return null;
      const chosen = open();
      timers.push(setTimeout(leave, MOST_OPEN_MS));
      await untilAborted(chosen, signal);
      return signal.aborted ? null : await chosen;
    } finally {
      for (const timer of timers) clearTimeout(timer);
      leave();
    }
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
