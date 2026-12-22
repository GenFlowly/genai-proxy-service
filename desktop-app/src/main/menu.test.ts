import { loadErrorPage } from './loadError';
import { buildMenuTemplate, GO_PAGES, SETTINGS_PATH, SUPPORT_URL } from './menu';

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
