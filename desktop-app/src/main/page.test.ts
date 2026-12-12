import { dataPage, escapeAttribute, escapeText, simplePage } from './page';

describe('simplePage', () => {
  it('escapes its title, text and links', () => {
    const html = simplePage('<b>Hi</b>', `"quoted" & 'single'`, [{ href: 'https://x.example/?a=1&b="2"', label: '<Go>' }]);
    expect(html).toContain('<title>&lt;b&gt;Hi&lt;/b&gt;</title>');
    expect(html).toContain(`"quoted" &amp; 'single'`);
    expect(html).toContain('<a href="https://x.example/?a=1&amp;b=&quot;2&quot;">&lt;Go&gt;</a>');
    expect(html).not.toContain('<b>Hi</b>');
  });

  it('makes a data URL the window can load', () => {
    const url = dataPage(simplePage('Title', 'Text'));
    expect(url.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    expect(decodeURIComponent(url.slice('data:text/html;charset=utf-8,'.length))).toContain('<h1>Title</h1>');
  });

  it('escapes what matters: tags and ampersands in text, quotes too in attributes', () => {
    expect(escapeText(`<>&"'`)).toBe(`&lt;&gt;&amp;"'`);
    expect(escapeAttribute(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
  });
});
