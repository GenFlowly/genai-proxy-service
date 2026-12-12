import { app, BrowserWindow, dialog } from 'electron';
import { JobDialogs } from '../runner/jobLoop';
import { Workspaces } from '../runner/workspaces';
import { APPROVE_URL, approvalPage, parseApproval, parseWorkspaceAction, workspacesPage } from './jobDialogs';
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
export class ElectronJobDialogs implements JobDialogs {
  private workspacesWindow: BrowserWindow | null = null;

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

  /** The Workspaces window, from the menu bar: one at a time, it follows every change. */
  openWorkspaces(workspaces: Workspaces): void {
    if (this.workspacesWindow && !this.workspacesWindow.isDestroyed()) {
      this.workspacesWindow.show();
      this.workspacesWindow.focus();
      return;
    }
    const window = localWindow({ title: 'Workspaces', width: 560, height: 380 });
    this.workspacesWindow = window;
    const render = () => {
      if (!window.isDestroyed()) void window.loadURL(workspacesPage(workspaces.list()));
    };
    const stopFollowing = workspaces.onChange(render);
    window.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      const action = parseWorkspaceAction(url);
      if (action?.action === 'forget') workspaces.forget(action.name);
      if (action?.action === 'change') {
        void this.chooseFolder({ workspace: action.name, stepName: null }).then((folder) => folder && workspaces.set(action.name, folder));
      }
    });
    window.on('closed', () => {
      stopFollowing();
      this.workspacesWindow = null;
    });
    render();
  }
}
