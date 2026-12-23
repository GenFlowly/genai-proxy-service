import { loadErrorPage } from './loadError';
import { appearanceMenuItems, buildMenuTemplate, GO_PAGES, isGoPageOpen, SETTINGS_PATH, SUPPORT_URL, viewMenu } from './menu';
import type { UpdateState } from './updater';

const V = { currentVersion: '0.1.0' };

type Item = { id?: string; label?: string; role?: string; type?: string; enabled?: boolean; click?: () => void };

function appSubmenu(state: UpdateState, act = jest.fn(), showRequired = jest.fn()): Item[] {
  return buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), { state, act, showRequired })[0].submenu as Item[];
}

describe('buildMenuTemplate', () => {
  it('has the standard Mac menus', () => {
    const menu = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() });
    expect(menu.map((item) => item.role ?? item.label)).toEqual(['Unbiase Code', 'editMenu', 'viewMenu', 'windowMenu', 'help']);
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

  it('puts Go between View and Window, with Settings… in the app submenu', () => {
    const menu = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn());
    expect(menu.map((item) => item.role ?? item.label)).toEqual(['Unbiase Code', 'editMenu', 'viewMenu', 'Go', 'windowMenu', 'help']);
    const app = (menu[0].submenu as { role?: string; type?: string }[]).map((i) => i.role ?? i.type);
    expect(app).toEqual(['about', 'separator', undefined, 'separator', 'services', 'separator', 'hide', 'hideOthers', 'unhide', 'separator', 'quit']);
  });

  it("opens the web app's pages from Go, ⌘1 to ⌘5", () => {
    const openPage = jest.fn();
    const go = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, openPage)[3];
    const items = go.submenu as { id: string; label: string; accelerator: string; click: () => void }[];
    expect(items.map(({ id, label, accelerator }) => [id, label, accelerator])).toEqual([
      ['go-chat', 'Chat', 'CommandOrControl+1'],
      ['go-build', 'Build', 'CommandOrControl+2'],
      ['go-memory', 'Memory', 'CommandOrControl+3'],
      ['go-agents', 'Agents', 'CommandOrControl+4'],
      ['go-instructions', 'Instructions', 'CommandOrControl+5'],
    ]);
    for (const item of items) item.click();
    expect(openPage.mock.calls).toEqual([['/chat'], ['/build'], ['/memory'], ['/agents'], ['/instructions']]);
    expect(GO_PAGES.map((page) => page.path)).toEqual(['/chat', '/build', '/memory', '/agents', '/instructions']);
  });

  it('ticks the Go page that is open, and a page under it (UA-521)', () => {
    const go = (path: string | null) => buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, undefined, { path })[3].submenu as (Item & { checked?: boolean })[];
    expect(go('/build/abc').map((i) => [i.id, i.type, i.checked])).toEqual([
      ['go-chat', 'checkbox', false], ['go-build', 'checkbox', true], ['go-memory', 'checkbox', false], ['go-agents', 'checkbox', false], ['go-instructions', 'checkbox', false],
    ]);
    expect(go('/settings').every((i) => i.checked === false)).toBe(true);
    expect(go(null).every((i) => i.checked === false)).toBe(true);
    // Without the page, as the tray and the tests before this one build it, the items carry no tick.
    const plain = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn())[3].submenu as (Item & { checked?: boolean })[];
    expect(plain.every((i) => i.type === undefined && i.checked === undefined)).toBe(true);
    expect(isGoPageOpen('/chat', '/chat')).toBe(true);
    expect(isGoPageOpen('/chat/C1', '/chat')).toBe(true);
    expect(isGoPageOpen('/chatter', '/chat')).toBe(false);
    expect(isGoPageOpen(undefined, '/chat')).toBe(false);
  });

  it('offers Appearance first in View, the choice in effect ticked, and the standard View without it (UA-521)', () => {
    expect(viewMenu()).toEqual({ role: 'viewMenu' });
    const set = jest.fn();
    const menu = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, undefined, { path: '/chat', appearance: { current: 'dark', set } });
    expect(menu.map((item) => item.role ?? item.label)).toEqual(['Unbiase Code', 'editMenu', 'View', 'Go', 'windowMenu', 'help']);
    const view = menu[2].submenu as Item[];
    expect(view.map((i) => i.role ?? i.label ?? i.type)).toEqual(['Appearance', 'separator', 'reload', 'forceReload', 'toggleDevTools', 'separator', 'resetZoom', 'zoomIn', 'zoomOut', 'separator', 'togglefullscreen']);
    const choices = (view[0] as { submenu: (Item & { checked?: boolean })[] }).submenu;
    expect(choices.map((i) => [i.id, i.label, i.type, i.checked])).toEqual([
      ['appearance-light', 'Light', 'radio', false], ['appearance-dark', 'Dark', 'radio', true], ['appearance-system', 'System', 'radio', false],
    ]);
    choices[0].click!();
    choices[2].click!();
    expect(set.mock.calls).toEqual([['light'], ['system']]);
    expect(appearanceMenuItems({ current: 'system', set }).map((i) => i.checked)).toEqual([false, false, true]);
  });

  it('puts Check for Updates… right after About, and nothing more while there is no update', () => {
    const act = jest.fn();
    const app = appSubmenu({ kind: 'idle', ...V }, act);
    expect(app.map((i) => i.role ?? i.label ?? i.type).slice(0, 3)).toEqual(['about', 'Check for Updates…', 'separator']);
    const check = app.find((i) => i.id === 'check-for-updates')!;
    check.click!();
    expect(act.mock.calls).toEqual([['check']]);
    expect(appSubmenu({ kind: 'up-to-date', ...V }).some((i) => i.id === 'update')).toBe(false);
  });

  it.each<[UpdateState, string, boolean, string | null]>([
    [{ kind: 'available', ...V, version: '0.10.0', notes: '', dismissed: true }, 'Update to 0.10.0…', true, 'update'],
    [{ kind: 'downloading', ...V, version: '0.10.0', progress: { received: 0, total: null, verifying: false } }, 'Downloading 0.10.0…', false, null],
    [{ kind: 'downloading', ...V, version: '0.10.0', progress: { received: 4_300, total: 10_000, verifying: false } }, 'Downloading 0.10.0… 43%', false, null],
    [{ kind: 'downloading', ...V, version: '0.10.0', progress: { received: 10_000, total: 10_000, verifying: true } }, 'Preparing 0.10.0…', false, null],
    [{ kind: 'ready', ...V, version: '0.10.0', afterJob: true, afterImport: false, onQuit: false }, 'Restart to Update', true, 'restart'],
    [{ kind: 'failed', ...V, version: '0.10.0', dismissed: true }, 'Retry the update to 0.10.0…', true, 'retry'],
  ])('%j: the app menu offers "%s" after Check for Updates…', (state, label, enabled, action) => {
    const act = jest.fn();
    const app = appSubmenu(state, act);
    expect(app.map((i) => i.role ?? i.label ?? i.type).slice(0, 4)).toEqual(['about', 'Check for Updates…', label, 'separator']);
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

  it('shows who the app is before Settings…, with Sign In… or Sign Out (UA-446)', () => {
    const signIn = jest.fn();
    const local = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, { identity: { mode: 'local', user: { id: 'local', name: 'This Mac' } }, signIn, signOut: jest.fn() })[0].submenu as Item[];
    const labels = local.map((item) => item.label ?? item.role ?? item.type);
    expect(labels.indexOf('This Mac')).toBeLessThan(labels.indexOf('Settings…'));
    expect(labels).toContain('Sign In…');
    expect(labels).not.toContain('Sign Out');
    (local.find((item) => item.id === 'sign-in')!.click as () => void)();
    expect(signIn).toHaveBeenCalledTimes(1);
    const signedIn = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, { identity: { mode: 'signedIn', user: { id: 'c', name: 'Neel' } }, signIn, signOut: jest.fn() })[0].submenu as Item[];
    expect(signedIn.map((item) => item.label)).toEqual(expect.arrayContaining(['Signed in as Neel', 'Sign Out']));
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
