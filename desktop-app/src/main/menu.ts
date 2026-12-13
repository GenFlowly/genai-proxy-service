import type { MenuItemConstructorOptions } from 'electron';
import { ExternalOpener, openOutside } from './security';

export const SUPPORT_URL = 'https://genflowly.com/support';

/** The standard Mac menus, Settings… (⌘,) opening Preferences, and Help opening support in the default browser. */
export function buildMenuTemplate(appName: string, opener: ExternalOpener, openPreferences?: () => void): MenuItemConstructorOptions[] {
  return [
    {
      label: appName,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        ...(openPreferences ? [{ label: 'Settings…', accelerator: 'CommandOrControl+,', click: () => openPreferences() }, { type: 'separator' as const }] : []),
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
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [{ label: `${appName} Support`, click: () => openOutside(SUPPORT_URL, opener) }],
    },
  ];
}
