const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** For text between tags. */
export function escapeText(text: string): string {
  return text.replace(/[&<>]/g, (c) => ENTITIES[c]);
}

/** For an attribute's value, which also must not end its quotes. */
export function escapeAttribute(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ENTITIES[c]);
}

/** A small page in the app's own style: a title, a line of text and links. Values are escaped here. */
export function simplePage(title: string, text: string, links: { href: string; label: string }[] = []): string {
  const actions = links.map((link) => `<a href="${escapeAttribute(link.href)}">${escapeText(link.label)}</a>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeText(title)}</title>
<style>body{font:15px -apple-system,system-ui,sans-serif;margin:0;display:grid;place-items:center;height:100vh;color:#1f2328;background:#fff}
@media (prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}a{color:#58a6ff}}
main{max-width:28rem;padding:1.5rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:.25rem 0 1rem;color:#656d76}
nav{display:flex;gap:1.25rem}</style></head>
<body><main><h1>${escapeText(title)}</h1><p>${escapeText(text)}</p><nav>${actions}</nav></main></body></html>`;
}

/** A page for the window, as a data URL. */
export function dataPage(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
