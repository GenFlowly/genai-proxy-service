import type { MenuItemConstructorOptions } from 'electron';
import { ExternalOpener, openOutside } from './security';

export const SUPPORT_URL = 'https://genflowly.com/support';

/** The web app's pages the Go menu opens, in its order, with their shortcuts. */
export const GO_PAGES: readonly { id: string; label: string; path: string; accelerator: string }[] = [
  { id: 'go-chat', label: 'Chat', path: '/chat', accelerator: 'CommandOrControl+1' },
  { id: 'go-build', label: 'Build', path: '/build', accelerator: 'CommandOrControl+2' },
  { id: 'go-memory', label: 'Memory', path: '/memory', accelerator: 'CommandOrControl+3' },
  { id: 'go-agents', label: 'Agents', path: '/agents', accelerator: 'CommandOrControl+4' },
  { id: 'go-instructions', label: 'Instructions', path: '/instructions', accelerator: 'CommandOrControl+5' },
];

/** The web app's Settings page, which Settings… (⌘,) and the menu bar's Settings… open. */
export const SETTINGS_PATH = '/settings';

/**
 * The standard Mac menus, Settings… (⌘,) opening the web app's Settings, Go opening the web app's
 * pages, and Help opening support in the default browser.
 */
export function buildMenuTemplate(appName: string, opener: ExternalOpener, openPage?: (path: string) => void): MenuItemConstructorOptions[] {
  return [
    {
      label: appName,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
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
    { role: 'viewMenu' },
    ...(openPage ? [{
      label: 'Go',
      submenu: GO_PAGES.map(({ id, label, path, accelerator }) => ({ id, label, accelerator, click: () => openPage(path) })),
    }] : []),
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [{ label: `${appName} Support`, click: () => openOutside(SUPPORT_URL, opener) }],
    },
  ];
}
