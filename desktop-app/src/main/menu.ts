import type { MenuItemConstructorOptions } from 'electron';
import type { HostIdentity } from '../facade/types';
import { Appearance, APPEARANCES } from './appearance';
import { identityLabel } from './identity';
import type { OpenOptions } from './navigation';
import { ExternalOpener, openOutside } from './security';
import { DownloadProgress, percentDownloaded, UpdateAction, UpdateState } from './updater';

export const SUPPORT_URL = 'https://genflowly.com/support';

/**
 * File: start a new Build or Chat session, or open one of the web app's lists. A New item always
 * starts afresh; a list item opens the list itself.
 */
export const FILE_MENU_ITEMS: readonly { id: string; label: string; path: string; accelerator: string; fresh?: true }[] = [
  { id: 'new-build', label: 'New Build Session', path: '/build', accelerator: 'Shift+CommandOrControl+N', fresh: true },
  { id: 'new-chat', label: 'New Chat Session', path: '/chat', accelerator: 'CommandOrControl+N', fresh: true },
  { id: 'open-memory', label: 'My Memory', path: '/memory', accelerator: 'CommandOrControl+1' },
  { id: 'open-agents', label: 'My Agents', path: '/agents', accelerator: 'CommandOrControl+2' },
  { id: 'open-instructions', label: 'My System Prompts', path: '/instructions', accelerator: 'CommandOrControl+3' },
];

/** Opens one of the web app's pages; a fresh open of Chat or Build starts a new chat. */
export type OpenPage = (path: string, options?: OpenOptions) => void;

/** The web app's Settings page, which Settings… (⌘,) and the menu bar's Settings… open. */
export const SETTINGS_PATH = '/settings';

/** The appearance the app has and how to change it, for View › Appearance (UA-521). */
export interface AppearanceMenu {
  current: Appearance;
  set(value: Appearance): void;
}

/** The appearance View offers; without it View is the standard menu. */
export interface PageMenu {
  appearance?: AppearanceMenu;
}

/** View › Appearance: Light, Dark and System, the one in effect ticked. */
export function appearanceMenuItems(menu: AppearanceMenu): MenuItemConstructorOptions[] {
  return APPEARANCES.map(({ id, label, value }) => ({ id, label, type: 'radio' as const, checked: menu.current === value, click: () => menu.set(value) }));
}

/**
 * The standard View menu, with Appearance first when the app offers it. Developer Tools only with
 * `devTools` (an unpackaged app): a packaged one has none (UA-711).
 */
export function viewMenu(appearance?: AppearanceMenu, devTools = false): MenuItemConstructorOptions {
  if (!appearance && devTools) return { role: 'viewMenu' };
  return {
    label: 'View',
    submenu: [
      ...(appearance ? [{ id: 'appearance', label: 'Appearance', submenu: appearanceMenuItems(appearance) }, { type: 'separator' as const }] : []),
      { role: 'reload' },
      { role: 'forceReload' },
      ...(devTools ? [{ role: 'toggleDevTools' as const }] : []),
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  };
}

/** File: the New items, then the lists (see FILE_MENU_ITEMS). */
export function fileMenu(openPage: OpenPage): MenuItemConstructorOptions {
  const item = ({ id, label, path, accelerator, fresh }: (typeof FILE_MENU_ITEMS)[number]): MenuItemConstructorOptions => ({
    id, label, accelerator, click: () => (fresh ? openPage(path, { fresh }) : openPage(path)),
  });
  const [newBuild, newChat, ...lists] = FILE_MENU_ITEMS;
  return { label: 'File', submenu: [item(newBuild), item(newChat), { type: 'separator' }, ...lists.map(item)] };
}

/** The updater's state and what its menu items do, for the app menu and the menu bar's menu. */
export interface UpdateMenu {
  state: UpdateState;
  act(action: UpdateAction): void;
  /** Opens the Update required dialog, which asks before it restarts. */
  showRequired(): void;
}

/** Who the app is and what the menus can do about it (UA-446). */
export interface IdentityMenu {
  identity: HostIdentity;
  signIn(): void;
  signOut(): void;
}

/**
 * The identity's lines for both menus: who the app is (This Mac, the account, the account offline),
 * then Log In… as This Mac or Log Out with an account.
 */
export function identityMenuItems(menu: IdentityMenu): MenuItemConstructorOptions[] {
  const { identity } = menu;
  const line = identity.mode === 'signedIn' || identity.mode === 'cached' ? `Signed in as ${identityLabel(identity)}` : identityLabel(identity);
  const action: MenuItemConstructorOptions | null = identity.mode === 'local'
    ? { id: 'sign-in', label: 'Log In…', click: () => menu.signIn() }
    : identity.mode === 'none' ? null : { id: 'sign-out', label: 'Log Out', click: () => menu.signOut() };
  return [{ id: 'identity', label: line, enabled: false }, ...(action ? [action] : [])];
}

/** The app menu's identity items: Log In… as This Mac, the account and Log Out with one, nothing while it starts. */
export function appIdentityItems(menu: IdentityMenu): MenuItemConstructorOptions[] {
  const { mode } = menu.identity;
  return mode === 'signedIn' || mode === 'cached' ? identityMenuItems(menu) : identityMenuItems(menu).filter((item) => item.id !== 'identity');
}

/** Where the account's sync stands, for the menu bar: offline (cached, or our API unreachable) and how much waits (UA-460). */
export interface SyncMenu {
  offline: boolean;
  pending: number;
}

/** The menu bar's line while the account can't reach the server: how much waits to sync. */
export function offlineLine(pending: number): string {
  return pending === 0 ? 'Offline: nothing waiting to sync' : pending === 1 ? 'Offline: 1 change waiting to sync' : `Offline: ${pending} changes waiting to sync`;
}

/** The sync's line for the menu bar's menu and its tooltip; null while online. */
export function syncLine(sync: SyncMenu | undefined): string | null {
  return sync?.offline ? offlineLine(sync.pending) : null;
}

/** The update item's label while downloading: the percentage once the whole is known, Preparing once the bytes are in. */
export function downloadingLabel(version: string, progress: DownloadProgress | undefined): string {
  if (progress?.verifying) return `Preparing ${version}…`;
  const percent = percentDownloaded(progress);
  return percent === null ? `Downloading ${version}…` : `Downloading ${version}… ${percent}%`;
}

/** The update line while downloading, in the same words as the label. */
export function downloadingLine(version: string, progress: DownloadProgress | undefined): string {
  if (progress?.verifying) return `Preparing the update to ${version}…`;
  const percent = percentDownloaded(progress);
  return percent === null ? `Downloading the update to ${version}…` : `Downloading the update to ${version}… ${percent}%`;
}

/** The one update item both menus carry, by the updater's state; none when there's nothing to do. */
export function updateMenuItem(update: UpdateMenu): MenuItemConstructorOptions | null {
  const { state } = update;
  switch (state.kind) {
    case 'available':
      return { id: 'update', label: `Update to ${state.version}…`, click: () => update.act('update') };
    case 'downloading':
      return { id: 'update', label: downloadingLabel(state.version, state.progress), enabled: false };
    case 'ready':
      return { id: 'update', label: 'Restart to Update', click: () => update.act('restart') };
    case 'failed':
      return { id: 'update', label: `Retry the update to ${state.version}…`, click: () => update.act('retry') };
    case 'update-required':
      return { id: 'update', label: 'Update and Restart…', click: () => update.showRequired() };
    default:
      return null;
  }
}

/**
 * The app menu's one update item: Check for Updates… while there is nothing to do, else what the
 * update needs, Update Available while a release waits. The updater checks by itself, so the item
 * changes without a click.
 */
export function appUpdateMenuItem(update: UpdateMenu): MenuItemConstructorOptions {
  const { state } = update;
  if (state.kind === 'available') return { id: 'update', label: `Update Available: ${state.version}…`, click: () => update.act('update') };
  return updateMenuItem(update) ?? { id: 'check-for-updates', label: 'Check for Updates…', click: () => update.act('check') };
}

/** A line saying where the update stands, for the menu bar's menu and its tooltip; null when there's none. */
export function updateLine(state: UpdateState): string | null {
  switch (state.kind) {
    case 'available':
      return `Update available: ${state.version}`;
    case 'downloading':
      return downloadingLine(state.version, state.progress);
    case 'ready':
      if (state.afterJob && state.afterImport) return `Update ${state.version} ready: restarts when the coding job and the import end`;
      if (state.afterJob) return `Update ${state.version} ready: restarts when the coding job ends`;
      if (state.afterImport) return `Update ${state.version} ready: restarts when the import ends`;
      if (state.onQuit) return `Update ${state.version} ready: installs when you quit`;
      return `Update ${state.version} ready: restart to update`;
    case 'failed':
      return `The update to ${state.version} didn't download`;
    case 'update-required':
      if (state.downloading) return downloadingLine(state.version ?? state.minimumVersion, state.progress);
      if (state.failed) return `The update to ${state.version ?? state.minimumVersion} didn't download`;
      return `Version ${state.minimumVersion} or later is needed to run coding agents`;
    default:
      return null;
  }
}

/**
 * The app menu (About, the update item, Settings… ⌘, opening the web app's Settings, then Log In…
 * as This Mac, or the account and Log Out), File with the web app's sessions and lists, the standard Edit,
 * View (with Appearance first when offered) and Window, and Help opening support in the default
 * browser, then Export Diagnostics… when the app can write the zip. A menu bar title can only open a menu, so the web app's pages are File items.
 */
export function buildMenuTemplate(
  appName: string, opener: ExternalOpener, openPage?: OpenPage, update?: UpdateMenu, identity?: IdentityMenu, page?: PageMenu,
  options: { devTools?: boolean; exportDiagnostics?: () => void } = {},
): MenuItemConstructorOptions[] {
  return [
    {
      label: appName,
      submenu: [
        { role: 'about' },
        ...(update ? [appUpdateMenuItem(update)] : []),
        { type: 'separator' },
        ...(openPage ? [{ id: 'settings', label: 'Settings…', accelerator: 'CommandOrControl+,', click: () => openPage(SETTINGS_PATH) }] : []),
        ...(identity ? appIdentityItems(identity) : []),
        ...(openPage || identity ? [{ type: 'separator' as const }] : []),
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    ...(openPage ? [fileMenu(openPage)] : []),
    { role: 'editMenu' },
    viewMenu(page?.appearance, options.devTools ?? false),
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: `${appName} Support`, click: () => openOutside(SUPPORT_URL, opener) },
        ...(options.exportDiagnostics ? [{ type: 'separator' as const }, { id: 'export-diagnostics', label: 'Export Diagnostics…', click: options.exportDiagnostics }] : []),
      ],
    },
  ];
}
