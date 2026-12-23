import type { MenuItemConstructorOptions } from 'electron';
import { RunnerState, stateLabel } from '../runner/runner';
import { IdentityMenu, identityMenuItems, SETTINGS_PATH, updateLine, updateMenuItem } from './menu';
import type { UpdateAction, UpdateState } from './updater';

export interface TrayActions {
  showWindow(): void;
  openPage(path: string): void;
  openLogs(): void;
  update(action: UpdateAction): void;
  showUpdateRequired(): void;
}

/** The menu bar icon: the logo when the runner can take jobs, dimmed when it can't. */
export function trayIconName(state: RunnerState): 'trayTemplate' | 'trayOffTemplate' {
  return state.kind === 'connected' || state.kind === 'running' ? 'trayTemplate' : 'trayOffTemplate';
}

/** The menu bar item's tooltip: the runner's state, and the update's on a second line when there is one. */
export function trayToolTip(appName: string, state: RunnerState, update?: UpdateState): string {
  const line = update && updateLine(update);
  return `${appName}: ${stateLabel(state)}${line ? `\n${line}` : ''}`;
}

/**
 * The menu bar item's menu: who the app is with Sign In… or Sign Out, the runner's state and the
 * update's, the update item when there is one, then the window, the Build page, the web app's
 * Settings, the log folder, and Quit, the way out once the window is closed.
 */
export function trayMenuTemplate(state: RunnerState, actions: TrayActions, update?: UpdateState, identity?: IdentityMenu): MenuItemConstructorOptions[] {
  const line = update && updateLine(update);
  const item = update && updateMenuItem({ state: update, act: (action) => actions.update(action), showRequired: () => actions.showUpdateRequired() });
  return [
    ...(identity ? [...identityMenuItems(identity), { type: 'separator' as const }] : []),
    { id: 'state', label: stateLabel(state), enabled: false },
    ...(line ? [{ id: 'update-state', label: line, enabled: false }] : []),
    { type: 'separator' },
    ...(item ? [item, { type: 'separator' as const }] : []),
    { label: 'Show Unbiase Code', click: () => actions.showWindow() },
    { label: 'Open Build', click: () => actions.openPage('/build') },
    { label: 'Settings…', click: () => actions.openPage(SETTINGS_PATH) },
    { label: 'Open Logs Folder', click: () => actions.openLogs() },
    { type: 'separator' },
    { label: 'Quit Unbiase Code', role: 'quit' },
  ];
}
