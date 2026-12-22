/**
 * Unit tests never load Electron. Code under test takes the Electron pieces it needs as
 * parameters; this stand-in only keeps a stray import from failing.
 */
import { version } from '../../package.json';

export const app = {
  getName: () => 'Unbiase Code',
  getVersion: () => version,
  getPath: () => '/tmp',
  isPackaged: false,
};
export const shell = { openExternal: async () => undefined };
export const session = { defaultSession: {} };
export const BrowserWindow = class {};
export const Menu = { buildFromTemplate: () => ({}), setApplicationMenu: () => undefined };
