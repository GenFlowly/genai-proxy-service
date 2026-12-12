import type { MenuItemConstructorOptions } from 'electron';
import { ExternalOpener, openOutside } from './security';

export const SUPPORT_URL = 'https://genflowly.com/support';

/** The standard Mac menus, with Help opening support in the default browser. */
export function buildMenuTemplate(appName: string, opener: ExternalOpener): MenuItemConstructorOptions[] {
  return [
    { label: appName, role: 'appMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [{ label: `${appName} Support`, click: () => openOutside(SUPPORT_URL, opener) }],
    },
  ];
}
