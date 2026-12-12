import { loadErrorPage } from './loadError';
import { buildMenuTemplate, SUPPORT_URL } from './menu';

describe('buildMenuTemplate', () => {
  it('has the standard Mac menus', () => {
    const roles = buildMenuTemplate('Unbiase Code', { openExternal: jest.fn() }).map((item) => item.role);
    expect(roles).toEqual(['appMenu', 'editMenu', 'viewMenu', 'windowMenu', 'help']);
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
