import { loadErrorPage } from './loadError';
import type { HostIdentity } from '../facade/types';
import { appearanceMenuItems, buildMenuTemplate, SETTINGS_PATH, SUPPORT_URL, viewMenu } from './menu';
import type { UpdateState } from './updater';

const V = { currentVersion: '0.1.0' };

type Item = { id?: string; label?: string; role?: string; type?: string; accelerator?: string; enabled?: boolean; click?: () => void };

function appSubmenu(state: UpdateState, act = jest.fn(), showRequired = jest.fn()): Item[] {
  return buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), { state, act, showRequired })[0].submenu as Item[];
}

describe('buildMenuTemplate', () => {
  it('has the standard Mac menus', () => {
    const menu = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() });
    expect(menu.map((item) => item.role ?? item.label)).toEqual(['Unbiase Code', 'editMenu', 'View', 'windowMenu', 'help']);
    const app = (menu[0].submenu as { role?: string; type?: string }[]).map((i) => i.role ?? i.type);
    expect(app).toEqual(['about', 'separator', 'services', 'separator', 'hide', 'hideOthers', 'unhide', 'separator', 'quit']);
  });

  it("opens the web app's Settings from Settings… (⌘,) in the app menu", () => {
    const openPage = jest.fn();
    const app = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, openPage)[0].submenu as { id?: string; label?: string; accelerator?: string; click?: () => void }[];
    const settings = app.find((i) => i.label === 'Settings…')!;
    expect(settings.id).toBe('settings');
    expect(settings.accelerator).toBe('CommandOrControl+,');
    settings.click!();
    expect(openPage.mock.calls).toEqual([[SETTINGS_PATH]]);
    expect(SETTINGS_PATH).toBe('/settings');
  });

  it('puts File after the app menu, then Edit, View, Window and Help, and no menu per page', () => {
    const menu = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn());
    expect(menu.map((item) => item.role ?? item.label)).toEqual(['Unbiase Code', 'File', 'editMenu', 'View', 'windowMenu', 'help']);
  });

  it('starts a new Build or Chat session from File, and opens My Memory, My Agents and My System Prompts', () => {
    const openPage = jest.fn();
    const file = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, openPage)[1];
    const items = file.submenu as Item[];
    expect(items.map((i) => [i.id, i.label ?? i.type, i.accelerator])).toEqual([
      ['new-build', 'New Build Session', 'Shift+CommandOrControl+N'],
      ['new-chat', 'New Chat Session', 'CommandOrControl+N'],
      [undefined, 'separator', undefined],
      ['open-memory', 'My Memory', 'CommandOrControl+1'],
      ['open-agents', 'My Agents', 'CommandOrControl+2'],
      ['open-instructions', 'My System Prompts', 'CommandOrControl+3'],
    ]);
    for (const item of items) item.click?.();
    expect(openPage.mock.calls).toEqual([
      ['/build', { fresh: true }], ['/chat', { fresh: true }], ['/memory'], ['/agents'], ['/instructions'],
    ]);
  });

  it('offers Appearance first in View, the choice in effect ticked, and the standard View without it (UA-521)', () => {
    expect(viewMenu(undefined, true)).toEqual({ role: 'viewMenu' });
    const set = jest.fn();
    const menu = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, undefined, { appearance: { current: 'dark', set } }, { devTools: true });
    const view = menu[3].submenu as Item[];
    expect(view.map((i) => i.role ?? i.label ?? i.type)).toEqual(['Appearance', 'separator', 'reload', 'forceReload', 'toggleDevTools', 'separator', 'resetZoom', 'zoomIn', 'zoomOut', 'separator', 'togglefullscreen']);
    const choices = (view[0] as { submenu: (Item & { checked?: boolean })[] }).submenu;
    expect(choices.map((i) => [i.id, i.label, i.type, i.checked])).toEqual([
      ['appearance-light', 'Light', 'radio', false], ['appearance-dark', 'Dark', 'radio', true], ['appearance-system', 'System', 'radio', false],
    ]);
    choices[0].click!();
    choices[2].click!();
    expect(set.mock.calls).toEqual([['light'], ['system']]);
    // A packaged app's View has no Developer Tools, with Appearance or without it (UA-711).
    const packaged = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, undefined, { appearance: { current: 'dark', set } });
    expect((packaged[3].submenu as Item[]).map((i) => i.role ?? i.label ?? i.type)).toEqual(['Appearance', 'separator', 'reload', 'forceReload', 'separator', 'resetZoom', 'zoomIn', 'zoomOut', 'separator', 'togglefullscreen']);
    const plain = viewMenu();
    expect(plain.label).toBe('View');
    expect((plain.submenu as Item[]).map((i) => i.role ?? i.type)).toEqual(['reload', 'forceReload', 'separator', 'resetZoom', 'zoomIn', 'zoomOut', 'separator', 'togglefullscreen']);
    expect(appearanceMenuItems({ current: 'system', set }).map((i) => i.checked)).toEqual([false, false, true]);
  });

  it('offers Check for Updates… right after About while there is no update', () => {
    const act = jest.fn();
    for (const state of [{ kind: 'idle', ...V }, { kind: 'up-to-date', ...V }, { kind: 'unsupported', ...V, version: '0.10.0', arch: 'arm64' }] as UpdateState[]) {
      const app = appSubmenu(state, act);
      expect(app.map((i) => i.role ?? i.label ?? i.type).slice(0, 3)).toEqual(['about', 'Check for Updates…', 'separator']);
      app.find((i) => i.id === 'check-for-updates')!.click!();
    }
    expect(act.mock.calls).toEqual([['check'], ['check'], ['check']]);
  });

  it.each<[UpdateState, string, boolean, string | null]>([
    [{ kind: 'available', ...V, version: '0.10.0', notes: '', dismissed: true }, 'Update Available: 0.10.0…', true, 'update'],
    [{ kind: 'downloading', ...V, version: '0.10.0', progress: { received: 0, total: null, verifying: false } }, 'Downloading 0.10.0…', false, null],
    [{ kind: 'downloading', ...V, version: '0.10.0', progress: { received: 4_300, total: 10_000, verifying: false } }, 'Downloading 0.10.0… 43%', false, null],
    [{ kind: 'downloading', ...V, version: '0.10.0', progress: { received: 10_000, total: 10_000, verifying: true } }, 'Preparing 0.10.0…', false, null],
    [{ kind: 'ready', ...V, version: '0.10.0', afterJob: true, afterImport: false, onQuit: false }, 'Restart to Update', true, 'restart'],
    [{ kind: 'failed', ...V, version: '0.10.0', dismissed: true }, 'Retry the update to 0.10.0…', true, 'retry'],
  ])('%j: the app menu offers "%s" in place of Check for Updates…', (state, label, enabled, action) => {
    const act = jest.fn();
    const app = appSubmenu(state, act);
    expect(app.map((i) => i.role ?? i.label ?? i.type).slice(0, 3)).toEqual(['about', label, 'separator']);
    expect(app.some((i) => i.id === 'check-for-updates')).toBe(false);
    const item = app.find((i) => i.id === 'update')!;
    expect(item.enabled ?? true).toBe(enabled);
    item.click?.();
    expect(act.mock.calls).toEqual(action ? [[action]] : []);
  });

  it('while an update is required, Update and Restart… opens its dialog, which asks first', () => {
    const act = jest.fn();
    const showRequired = jest.fn();
    for (const flags of [{ downloading: false, failed: false }, { downloading: true, failed: false }, { downloading: false, failed: true }]) {
      const app = appSubmenu({ kind: 'update-required', ...V, minimumVersion: '0.2.0', version: '0.2.1', ...flags }, act, showRequired);
      const item = app.find((i) => i.id === 'update')!;
      expect(item.label).toBe('Update and Restart…');
      item.click!();
    }
    expect(showRequired).toHaveBeenCalledTimes(3);
    expect(act).not.toHaveBeenCalled();
  });

  it('offers Log In… after Settings… as This Mac, and the account with Log Out once signed in (UA-446)', () => {
    const signIn = jest.fn();
    const signOut = jest.fn();
    const appMenu = (identity: HostIdentity) => (buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, { identity, signIn, signOut })[0].submenu as Item[])
      .slice(0, 5).map((item) => item.label ?? item.role ?? item.type);
    expect(appMenu({ mode: 'local', user: { id: 'local', name: 'This Mac' } })).toEqual(['about', 'separator', 'Settings…', 'Log In…', 'separator']);
    expect(appMenu({ mode: 'signedIn', user: { id: 'c', name: 'Neel' } }).slice(2, 5)).toEqual(['Settings…', 'Signed in as Neel', 'Log Out']);
    expect(appMenu({ mode: 'cached', user: { id: 'c', name: 'Neel' } }).slice(2, 5)).toEqual(['Settings…', 'Signed in as Neel (offline)', 'Log Out']);
    expect(appMenu({ mode: 'none' }).slice(0, 4)).toEqual(['about', 'separator', 'Settings…', 'separator']);
    const local = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, { identity: { mode: 'local', user: { id: 'local', name: 'This Mac' } }, signIn, signOut })[0].submenu as Item[];
    local.find((item) => item.id === 'sign-in')!.click!();
    expect(signIn).toHaveBeenCalledTimes(1);
    const signedIn = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, { identity: { mode: 'signedIn', user: { id: 'c', name: 'Neel' } }, signIn, signOut })[0].submenu as Item[];
    signedIn.find((item) => item.id === 'sign-out')!.click!();
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn())[0].submenu).not.toContainEqual(expect.objectContaining({ id: 'identity' }));
  });

  it('opens support in the default browser from Help', () => {
    const opener = { openExternal: jest.fn() };
    const help = buildMenuTemplate('Unbiase Code', opener)[4];
    const item = (help.submenu as { label: string; click: () => void }[])[0];
    expect(item.label).toBe('Unbiase Code Support');
    item.click();
    expect(opener.openExternal).toHaveBeenCalledWith(SUPPORT_URL);
  });

  it('exports diagnostics from Help when the app can write them, and offers no item otherwise', () => {
    const exportDiagnostics = jest.fn();
    const help = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, undefined, undefined, undefined, undefined, { exportDiagnostics })[4];
    const items = help.submenu as { id?: string; label?: string; click?: () => void }[];
    const item = items.find((entry) => entry.id === 'export-diagnostics')!;
    expect(item.label).toBe('Export Diagnostics…');
    item.click!();
    expect(exportDiagnostics).toHaveBeenCalledTimes(1);
    const without = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() })[4].submenu as { id?: string }[];
    expect(without.find((entry) => entry.id === 'export-diagnostics')).toBeUndefined();
  });
});

describe('loadErrorPage', () => {
  it('says the app could not be reached and links back to the start page', () => {
    const html = decodeURIComponent(loadErrorPage('http://localhost:3000', 'ERR_CONNECTION_REFUSED').split(',')[1]);
    expect(html).toContain("Can't reach Unbiase Code");
    expect(html).toContain('ERR_CONNECTION_REFUSED');
    expect(html).toContain('href="http://localhost:3000"');
  });

  it('escapes the description', () => {
    const html = decodeURIComponent(loadErrorPage('http://localhost:3000', '<script>x</script>').split(',')[1]);
    expect(html).not.toContain('<script>x');
    expect(html).toContain('&lt;script&gt;');
  });
});
