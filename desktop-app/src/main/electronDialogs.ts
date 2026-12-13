import { app, BrowserWindow, dialog } from 'electron';
import { JobDialogs } from '../runner/jobLoop';
import { Workspaces } from '../runner/workspaces';
import { APPROVE_URL, approvalPage, parseApproval, SECRET_URL, secretPage } from './jobDialogs';
import { parsePreferencesAction, PreferencesState, preferencesPage } from './preferencesPage';
import { PermissionLevel } from '../adapters/types';
import { PreferenceScope } from '../runner/preferences';
import { WEB_PREFERENCES } from './security';

/** A small window of our own: sandboxed like the main one, no new windows, its answers caught as navigations. */
function localWindow(options: { title: string; width: number; height: number }): BrowserWindow {
  const window = new BrowserWindow({
    ...options,
    useContentSize: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    webPreferences: { ...WEB_PREFERENCES },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.once('ready-to-show', () => {
    window.show();
    app.focus({ steal: true });
  });
  return window;
}

/**
 * The job's dialogs: the native folder picker, and the run dialog. `testFolder` answers the folder
 * picker in end-to-end tests, which can't drive a native panel.
 */
/** The coding preferences saved in our app, as the Preferences window reads and changes them. */
export interface PreferencesSource {
  load(): Promise<PreferencesState>;
  save(scope: PreferenceScope, id: string, level: PermissionLevel): Promise<void>;
  clear(scope: PreferenceScope, id: string): Promise<void>;
}

export class ElectronJobDialogs implements JobDialogs {
  private preferencesWindow: BrowserWindow | null = null;
  private reloadPreferences: (() => void) | null = null;

  /** Reloads the Preferences window, when it's open: a preference changed elsewhere. */
  refreshPreferences(): void {
    this.reloadPreferences?.();
  }

  constructor(private readonly testFolder?: string) {}

  async chooseFolder(request: { workspace: string; stepName: string | null }): Promise<string | null> {
    if (this.testFolder) return this.testFolder;
    app.focus({ steal: true });
    const step = request.stepName ? ` for the step "${request.stepName}"` : '';
    const chosen = await dialog.showOpenDialog({
      title: `Choose the folder for "${request.workspace}"`,
      message: `Which folder on this Mac is the workspace "${request.workspace}"${step}? Unbiase Code remembers it.`,
      buttonLabel: 'Use This Folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    return chosen.canceled ? null : chosen.filePaths[0] ?? null;
  }

  /** A local MCP server's missing secret, typed once; null when the person leaves the server out. */
  askSecret(request: { server: string; name: string }): Promise<string | null> {
    const window = localWindow({ title: `${request.name} for ${request.server}`, width: 480, height: 300 });
    return new Promise((resolve) => {
      let answered = false;
      const answer = (value: string | null) => {
        if (answered) return;
        answered = true;
        resolve(value);
        if (!window.isDestroyed()) window.close();
      };
      window.webContents.on('will-navigate', (event, url) => {
        event.preventDefault();
        if (!url.startsWith(`${SECRET_URL}save`)) return answer(null);
        void window.webContents.executeJavaScript("document.getElementById('secret').value")
          .then((value: unknown) => (typeof value === 'string' && value.trim() ? answer(value.trim()) : undefined))
          .catch(() => answer(null));
      });
      window.on('closed', () => answer(null));
      void window.loadURL(secretPage(request));
    });
  }

  approve(request: Parameters<JobDialogs['approve']>[0]): ReturnType<JobDialogs['approve']> {
    const window = localWindow({ title: `Run ${request.cli}?`, width: 520, height: 600 });
    return new Promise((resolve) => {
      let answered = false;
      const answer = (value: Awaited<ReturnType<JobDialogs['approve']>>) => {
        if (answered) return;
        answered = true;
        resolve(value);
        if (!window.isDestroyed()) window.close();
      };
      window.webContents.on('will-navigate', (event, url) => {
        event.preventDefault();
        answer(url.startsWith(APPROVE_URL) ? parseApproval(url, request) : null);
      });
      window.on('closed', () => answer(null));
      void window.loadURL(approvalPage(request));
    });
  }

  /**
   * The Preferences window, from the menu bar or ⌘,: the coding preferences saved in our app (each
   * changed or cleared there) and the workspaces on this Mac. One at a time; it reloads after every
   * change.
   */
  openPreferences(workspaces: Workspaces, preferences: PreferencesSource): void {
    if (this.preferencesWindow && !this.preferencesWindow.isDestroyed()) {
      this.preferencesWindow.show();
      this.preferencesWindow.focus();
      return;
    }
    const window = localWindow({ title: 'Preferences', width: 620, height: 560 });
    this.preferencesWindow = window;
    let state: PreferencesState = { kind: 'loaded', preferences: [] };
    const render = () => {
      if (!window.isDestroyed()) void window.loadURL(preferencesPage(state, workspaces.list()));
    };
    const reload = async () => {
      state = await preferences.load().catch((): PreferencesState => ({ kind: 'failed' }));
      render();
    };
    const stopFollowing = workspaces.onChange(render);
    this.reloadPreferences = () => void reload();
    window.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      const action = parsePreferencesAction(url);
      if (!action) return;
      if (action.action === 'forget') workspaces.forget(action.name);
      if (action.action === 'change') {
        void this.chooseFolder({ workspace: action.name, stepName: null }).then((folder) => folder && workspaces.set(action.name, folder));
      }
      if (action.action === 'set') void preferences.save(action.scope, action.id, action.level).catch(() => undefined).then(reload);
      if (action.action === 'clear') void preferences.clear(action.scope, action.id).catch(() => undefined).then(reload);
      if (action.action === 'reload') void reload();
    });
    window.on('focus', () => void reload());
    window.on('closed', () => {
      stopFollowing();
      this.preferencesWindow = null;
      this.reloadPreferences = null;
    });
    void reload();
  }
}
