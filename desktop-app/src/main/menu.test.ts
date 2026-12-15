import { loadErrorPage } from './loadError';
import { buildMenuTemplate, SUPPORT_URL } from './menu';

describe('buildMenuTemplate', () => {
  it('has the standard Mac menus', () => {
    const menu = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() });
    expect(menu.map((item) => item.role ?? item.label)).toEqual(['Unbiase Code', 'editMenu', 'viewMenu', 'windowMenu', 'help']);
    const app = (menu[0].submenu as { role?: string; type?: string }[]).map((i) => i.role ?? i.type);
    expect(app).toEqual(['about', 'separator', 'services', 'separator', 'hide', 'hideOthers', 'unhide', 'separator', 'quit']);
  });

  it('opens Preferences from Settings… (⌘,) in the app menu', () => {
    const openPreferences = jest.fn();
    const app = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }, openPreferences)[0].submenu as { label?: string; accelerator?: string; click?: () => void }[];
    const settings = app.find((i) => i.label === 'Settings…')!;
    expect(settings.accelerator).toBe('CommandOrControl+,');
    settings.click!();
    expect(openPreferences).toHaveBeenCalledTimes(1);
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
