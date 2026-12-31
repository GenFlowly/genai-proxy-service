import type { MenuItemConstructorOptions } from 'electron';
import type { HostIdentity } from '../facade/types';
import { Appearance, APPEARANCES } from './appearance';
import { identityLabel } from './identity';
import type { OpenOptions } from './navigation';
import { ExternalOpener, openOutside } from './security';
import { DownloadProgress, percentDownloaded, UpdateAction, UpdateState } from './updater';

export const SUPPORT_URL = 'https://genflowly.com/support';

/**
 * The web app's pages, each its own menu in the menu bar, in its order (UA-562): Open goes to the
 * page with its shortcut, New starts something new there.
 */
export const PAGE_MENUS: readonly {
  id: string;
  label: string;
  path: string;
  accelerator: string;
  create: { label: string; path: string; accelerator?: string };
}[] = [
  { id: 'chat', label: 'Chat', path: '/chat', accelerator: 'CommandOrControl+1', create: { label: 'New Chat', path: '/chat', accelerator: 'CommandOrControl+N' } },
  { id: 'build', label: 'Build', path: '/build', accelerator: 'CommandOrControl+2', create: { label: 'New Chat', path: '/build' } },
  { id: 'memory', label: 'Memory', path: '/memory', accelerator: 'CommandOrControl+3', create: { label: 'New Memory…', path: '/memory/new' } },
  { id: 'agents', label: 'Agents', path: '/agents', accelerator: 'CommandOrControl+4', create: { label: 'New Agent…', path: '/agents/new' } },
  { id: 'instructions', label: 'Instructions', path: '/instructions', accelerator: 'CommandOrControl+5', create: { label: 'New Instruction…', path: '/instructions/new' } },
];

/** Opens one of the web app's pages; a fresh open of Chat or Build starts a new chat. */
export type OpenPage = (path: string, options?: OpenOptions) => void;

/** The web app's Settings page, which Settings… (⌘,) and the menu bar's Settings… open. */
export const SETTINGS_PATH = '/settings';

/** Whether a page is the one open: the path itself or a page under it, such as /chat/<id>. */
export function isPageOpen(currentPath: string | null | undefined, pagePath: string): boolean {
  return currentPath === pagePath || (currentPath ?? '').startsWith(`${pagePath}/`);
}

/** The appearance the app has and how to change it, for View › Appearance (UA-521). */
export interface AppearanceMenu {
  current: Appearance;
  set(value: Appearance): void;
}

/**
 * The web app's page the window shows, for the tick on its menu's Open item, and the appearance.
 * Without it the Open items carry no tick and View is the standard menu.
 */
export interface PageMenu {
  /** The path of the page open in the window; null when the window shows no page of the web app. */
  path: string | null;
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

/** A page's menu: Open, ticked while that page is open, and New, which always starts afresh. */
export function menuForPage(spec: (typeof PAGE_MENUS)[number], openPage: OpenPage, page?: PageMenu): MenuItemConstructorOptions {
  const { create } = spec;
  return {
    label: spec.label,
    submenu: [
      {
        id: `open-${spec.id}`, label: `Open ${spec.label}`, accelerator: spec.accelerator, click: () => openPage(spec.path),
        ...(page ? { type: 'checkbox' as const, checked: isPageOpen(page.path, spec.path) } : {}),
      },
      { id: `new-${spec.id}`, label: create.label, ...(create.accelerator ? { accelerator: create.accelerator } : {}), click: () => openPage(create.path, { fresh: true }) },
    ],
  };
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
 * then Sign In… as This Mac or Sign Out with an account.
 */
export function identityMenuItems(menu: IdentityMenu): MenuItemConstructorOptions[] {
  const { identity } = menu;
  const line = identity.mode === 'signedIn' || identity.mode === 'cached' ? `Signed in as ${identityLabel(identity)}` : identityLabel(identity);
  const action: MenuItemConstructorOptions | null = identity.mode === 'local'
    ? { id: 'sign-in', label: 'Sign In…', click: () => menu.signIn() }
    : identity.mode === 'none' ? null : { id: 'sign-out', label: 'Sign Out', click: () => menu.signOut() };
  return [{ id: 'identity', label: line, enabled: false }, ...(action ? [action] : [])];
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
 * The standard Mac menus, Settings… (⌘,) opening the web app's Settings, a menu for each of the web
 * app's pages between View and Window, and Help opening support in the default browser, then Export
 * Diagnostics… when the app can write the zip. With the
 * updater, Check for Updates… follows About, then the update item when there is one; with the
 * identity, who the app is and Sign In… or Sign Out come before Settings…. With the page, the open
 * page's Open item is ticked and View offers Appearance: the web app's own navbar is gone inside
 * the Mac app (UA-521). A menu bar title can only open a menu, so each page is a menu of its own
 * rather than an item in one (UA-562).
 */
export function buildMenuTemplate(
  appName: string, opener: ExternalOpener, openPage?: OpenPage, update?: UpdateMenu, identity?: IdentityMenu, page?: PageMenu,
  options: { devTools?: boolean; exportDiagnostics?: () => void } = {},
): MenuItemConstructorOptions[] {
  const updateItem = update && updateMenuItem(update);
  return [
    {
      label: appName,
      submenu: [
        { role: 'about' },
        ...(update ? [{ id: 'check-for-updates', label: 'Check for Updates…', click: () => update.act('check') }] : []),
        ...(updateItem ? [updateItem] : []),
        { type: 'separator' },
        ...(identity ? [...identityMenuItems(identity), { type: 'separator' as const }] : []),
        ...(openPage ? [{ id: 'settings', label: 'Settings…', accelerator: 'CommandOrControl+,', click: () => openPage(SETTINGS_PATH) }, { type: 'separator' as const }] : []),
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    viewMenu(page?.appearance, options.devTools ?? false),
    ...(openPage ? PAGE_MENUS.map((spec) => menuForPage(spec, openPage, page)) : []),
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
