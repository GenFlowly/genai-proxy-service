import type { MenuItemConstructorOptions } from 'electron';
import { RunnerState, stateLabel } from '../runner/runner';
import { SETTINGS_PATH } from './menu';

export interface TrayActions {
  showWindow(): void;
  openPage(path: string): void;
  openLogs(): void;
}

/** The menu bar icon: the logo when the runner can take jobs, dimmed when it can't. */
export function trayIconName(state: RunnerState): 'trayTemplate' | 'trayOffTemplate' {
  return state.kind === 'connected' || state.kind === 'running' ? 'trayTemplate' : 'trayOffTemplate';
}

/**
 * The menu bar item's menu: the runner's state, then the window, the Build page, the web app's
 * Settings, the log folder, and Quit, the way out once the window is closed.
 */
export function trayMenuTemplate(state: RunnerState, actions: TrayActions): MenuItemConstructorOptions[] {
  return [
    { id: 'state', label: stateLabel(state), enabled: false },
    { type: 'separator' },
    { label: 'Show Unbiase Code', click: () => actions.showWindow() },
    { label: 'Open Build', click: () => actions.openPage('/build') },
    { label: 'Settings…', click: () => actions.openPage(SETTINGS_PATH) },
    { label: 'Open Logs Folder', click: () => actions.openLogs() },
    { type: 'separator' },
    { label: 'Quit Unbiase Code', role: 'quit' },
  ];
}
