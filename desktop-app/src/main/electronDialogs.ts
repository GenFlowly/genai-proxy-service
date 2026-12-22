import { app, BrowserWindow, dialog } from 'electron';
import { JobDialogs } from '../runner/jobLoop';
import { APPROVE_URL, approvalPage, parseApproval, SECRET_URL, secretPage } from './jobDialogs';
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
 * The job's dialogs: the native folder picker, the run dialog, and the window for a local server's
 * secret. `testFolder` answers the folder picker in end-to-end tests, which can't drive a native panel.
 */
export class ElectronJobDialogs implements JobDialogs {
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
  askSecret(request: { server: string; name: string }, cancelLabel?: string): Promise<string | null> {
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
      void window.loadURL(secretPage(request, cancelLabel));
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
}
