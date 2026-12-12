function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

/** The page shown when the web app can't be reached, with a link that tries again. */
export function loadErrorPage(startUrl: string, description: string): string {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Can't reach Unbiase AI</title>
<style>body{font:15px -apple-system,system-ui,sans-serif;margin:0;display:grid;place-items:center;height:100vh;color:#1f2328;background:#fff}
@media (prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}a{color:#58a6ff}}
main{max-width:28rem;padding:1.5rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:.25rem 0 1rem;color:#656d76}</style></head>
<body><main><h1>Can't reach Unbiase AI</h1><p>${escapeHtml(description)}</p>
<a href="${escapeHtml(startUrl)}">Try again</a></main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
