import { loadErrorPage } from './loadError';
import { appearanceMenuItems, buildMenuTemplate, isPageOpen, PAGE_MENUS, SETTINGS_PATH, SUPPORT_URL, viewMenu } from './menu';
import type { UpdateState } from './updater';

const V = { currentVersion: '0.1.0' };

type Item = { id?: string; label?: string; role?: string; type?: string; enabled?: boolean; click?: () => void };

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

  it('puts a menu for each page between View and Window, with Settings… in the app submenu (UA-562)', () => {
    const menu = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn());
    expect(menu.map((item) => item.role ?? item.label)).toEqual(['Unbiase Code', 'editMenu', 'View', 'Chat', 'Build', 'Memory', 'Agents', 'Instructions', 'windowMenu', 'help']);
    const app = (menu[0].submenu as { role?: string; type?: string }[]).map((i) => i.role ?? i.type);
    expect(app).toEqual(['about', 'separator', undefined, 'separator', 'services', 'separator', 'hide', 'hideOthers', 'unhide', 'separator', 'quit']);
  });

  it("opens each page from its menu with ⌘1 to ⌘5, and starts something new there, a new chat with ⌘N (UA-562)", () => {
    const openPage = jest.fn();
    const pages = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, openPage).slice(3, 8);
    const items = pages.map((menu) => (menu.submenu as { id: string; label: string; accelerator?: string; click: () => void }[]));
    expect(items.map((submenu) => submenu.map(({ id, label, accelerator }) => [id, label, accelerator]))).toEqual([
      [['open-chat', 'Open Chat', 'CommandOrControl+1'], ['new-chat', 'New Chat', 'CommandOrControl+N']],
      [['open-build', 'Open Build', 'CommandOrControl+2'], ['new-build', 'New Chat', undefined]],
      [['open-memory', 'Open Memory', 'CommandOrControl+3'], ['new-memory', 'New Memory…', undefined]],
      [['open-agents', 'Open Agents', 'CommandOrControl+4'], ['new-agents', 'New Agent…', undefined]],
      [['open-instructions', 'Open Instructions', 'CommandOrControl+5'], ['new-instructions', 'New Instruction…', undefined]],
    ]);
    for (const submenu of items) for (const item of submenu) item.click();
    expect(openPage.mock.calls).toEqual([
      ['/chat'], ['/chat', { fresh: true }],
      ['/build'], ['/build', { fresh: true }],
      ['/memory'], ['/memory/new', { fresh: true }],
      ['/agents'], ['/agents/new', { fresh: true }],
      ['/instructions'], ['/instructions/new', { fresh: true }],
    ]);
    expect(PAGE_MENUS.map((page) => page.path)).toEqual(['/chat', '/build', '/memory', '/agents', '/instructions']);
  });

  it("ticks the open page's Open item, for a page under it too, and nothing else (UA-521, UA-562)", () => {
    const pages = (path: string | null) => buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, undefined, { path })
      .slice(3, 8).flatMap((menu) => menu.submenu as (Item & { checked?: boolean })[]);
    expect(pages('/build/abc').map((i) => [i.id, i.type, i.checked])).toEqual([
      ['open-chat', 'checkbox', false], ['new-chat', undefined, undefined],
      ['open-build', 'checkbox', true], ['new-build', undefined, undefined],
      ['open-memory', 'checkbox', false], ['new-memory', undefined, undefined],
      ['open-agents', 'checkbox', false], ['new-agents', undefined, undefined],
      ['open-instructions', 'checkbox', false], ['new-instructions', undefined, undefined],
    ]);
    expect(pages('/settings').some((i) => i.checked)).toBe(false);
    expect(pages(null).some((i) => i.checked)).toBe(false);
    // Without the page, as the tray and the tests before this one build it, the items carry no tick.
    const plain = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn()).slice(3, 8).flatMap((menu) => menu.submenu as (Item & { checked?: boolean })[]);
    expect(plain.every((i) => i.type === undefined && i.checked === undefined)).toBe(true);
    expect(isPageOpen('/chat', '/chat')).toBe(true);
    expect(isPageOpen('/chat/C1', '/chat')).toBe(true);
    expect(isPageOpen('/chatter', '/chat')).toBe(false);
    expect(isPageOpen(undefined, '/chat')).toBe(false);
  });

  it('offers Appearance first in View, the choice in effect ticked, and the standard View without it (UA-521)', () => {
    expect(viewMenu(undefined, true)).toEqual({ role: 'viewMenu' });
    const set = jest.fn();
    const menu = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, undefined, { path: '/chat', appearance: { current: 'dark', set } }, { devTools: true });
    expect(menu.map((item) => item.role ?? item.label)).toEqual(['Unbiase Code', 'editMenu', 'View', 'Chat', 'Build', 'Memory', 'Agents', 'Instructions', 'windowMenu', 'help']);
    const view = menu[2].submenu as Item[];
    expect(view.map((i) => i.role ?? i.label ?? i.type)).toEqual(['Appearance', 'separator', 'reload', 'forceReload', 'toggleDevTools', 'separator', 'resetZoom', 'zoomIn', 'zoomOut', 'separator', 'togglefullscreen']);
    const choices = (view[0] as { submenu: (Item & { checked?: boolean })[] }).submenu;
    expect(choices.map((i) => [i.id, i.label, i.type, i.checked])).toEqual([
      ['appearance-light', 'Light', 'radio', false], ['appearance-dark', 'Dark', 'radio', true], ['appearance-system', 'System', 'radio', false],
    ]);
    choices[0].click!();
    choices[2].click!();
    expect(set.mock.calls).toEqual([['light'], ['system']]);
    // A packaged app's View has no Developer Tools, with Appearance or without it (UA-711).
    const packaged = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, jest.fn(), undefined, undefined, { path: '/chat', appearance: { current: 'dark', set } });
    expect((packaged[2].submenu as Item[]).map((i) => i.role ?? i.label ?? i.type)).toEqual(['Appearance', 'separator', 'reload', 'forceReload', 'separator', 'resetZoom', 'zoomIn', 'zoomOut', 'separator', 'togglefullscreen']);
    const plain = viewMenu();
    expect(plain.label).toBe('View');
    expect((plain.submenu as Item[]).map((i) => i.role ?? i.type)).toEqual(['reload', 'forceReload', 'separator', 'resetZoom', 'zoomIn', 'zoomOut', 'separator', 'togglefullscreen']);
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
