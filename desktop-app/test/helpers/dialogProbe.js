/*
 * Loads dialog pages in Electron, in windows that are never shown, at their real size, and measures
 * them: `electron dialogProbe.js <spec.json>`, where the spec is {pages: [{id, url, width, height}],
 * guardScript, readScript, readChangeScript, releaseScript, held, out, shots?}. For each page: where the parts are when
 * it opens, whether its buttons wait, whether they stop waiting once every `.read` part was scrolled
 * to its end, what of the page was still not seen at each step, and what it says of its servers at
 * each level.
 */
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const spec = JSON.parse(fs.readFileSync(process.argv[process.argv.length - 1], 'utf8'));
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'dialog-probe-')));
app.setActivationPolicy?.('prohibited');
app.on('window-all-closed', () => undefined);

const MEASURE = `(() => {
  const box = (e) => { const r = e.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) }; };
  const all = (q) => [...document.querySelectorAll(q)];
  // Whether the middle of an element is really it, not something drawn over it.
  const onTop = (e) => { const r = e.getBoundingClientRect(); const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2); return !!hit && (e.contains(hit) || hit.contains(e)); };
  return {
    view: { width: innerWidth, height: innerHeight },
    page: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight, scrolled: scrollY },
    title: document.title,
    heading: { ...box(document.querySelector('h1')), text: document.querySelector('h1').textContent },
    read: all('.read').map((e) => ({ ...box(e), hidden: e.scrollHeight - e.clientHeight, cut: [e, ...e.querySelectorAll('*')].filter((x) => !x.matches('bdi.name') && x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).display !== 'inline').length, onTop: onTop(e) })),
    exact: all('pre.exact').map((e) => { const style = getComputedStyle(e); return style.unicodeBidi === 'bidi-override' && style.direction === 'ltr'; }),
    names: all('bdi.name').map((e) => ({ ...box(e), text: e.textContent })),
    buttons: all('a.button, button').map((e) => ({ ...box(e), label: e.textContent, onTop: onTop(e), disabled: e.disabled === true })),
    checked: all('input:checked').map((e) => box(e)),
  };
})()`;
const REST = "[...document.querySelectorAll('p.rest')].map((e) => (e.hidden ? null : e.textContent))";
/** Every element that cuts or scrolls what is in it and was not seen to its end; a name is cut on purpose, with an ellipsis. */
const UNSEEN = `[...document.querySelectorAll('*')].filter((e) => {
  const style = getComputedStyle(e);
  const root = e === document.documentElement || e === document.body;
  const cuts = (overflow) => root || overflow !== 'visible';
  return !e.matches('bdi.name, input, select') && ((cuts(style.overflowY) && e.scrollHeight - e.clientHeight - e.scrollTop > 1) || (cuts(style.overflowX) && e.scrollWidth - e.clientWidth - e.scrollLeft > 1));
}).map((e) => e.tagName.toLowerCase() + '.' + e.className)`;
/** At each level, whether the line under each server that says it is left out there is shown: the first server ticked, no other. */
const LEFT_OUT = `(() => {
  document.querySelectorAll('input[name=server]').forEach((box, i) => { box.checked = i === 0; });
  return Object.fromEntries([...document.querySelectorAll('input[name=level]')].map((level) => {
    level.checked = true;
    return [level.value, [...document.querySelectorAll('small.exposed')].map((line) => line.getClientRects().length > 0)];
  }));
})()`;
const HELD = `[...document.querySelectorAll(${JSON.stringify(spec.held)})].map((e) => e.disabled)`;

app.whenReady().then(async () => {
  const results = {};
  for (const page of spec.pages) {
    const window = new BrowserWindow({ width: page.width, height: page.height, useContentSize: true, show: false, skipTaskbar: true, paintWhenInitiallyHidden: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    window.setContentSize(page.width, page.height);
    await window.loadURL(page.url);
    const run = (script) => window.webContents.executeJavaScript(script);
    await run(spec.guardScript);
    let read = false;
    await run(spec.readScript);
    await run(spec.releaseScript);
    void (async () => {
      while (!window.isDestroyed()) read = await run(spec.readChangeScript);
    })().catch(() => undefined);
    // A page hears of a scroll or a new size with its next frame, which a busy Mac paints late.
    const pause = async () => {
      await run('new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))); setTimeout(resolve, 5000); })');
      await new Promise((resolve) => setTimeout(resolve, 60));
    };
    await pause();
    const opened = { ...(await run(MEASURE)), rest: await run(REST), readAtOnce: read, held: await run(HELD), unseen: await run(UNSEEN) };
    if (spec.shots) fs.writeFileSync(path.join(spec.shots, `${page.id}.png`), (await window.webContents.capturePage()).toPNG());
    // Halfway is not the end.
    await run("document.querySelectorAll('.read').forEach((e) => { e.scrollTop = (e.scrollHeight - e.clientHeight) / 2; })");
    await pause();
    const halfway = { read, held: await run(HELD), unseen: await run(UNSEEN) };
    await run("document.querySelectorAll('.read').forEach((e) => { e.scrollTop = e.scrollHeight; })");
    await pause();
    if (spec.shots) fs.writeFileSync(path.join(spec.shots, `${page.id}-end.png`), (await window.webContents.capturePage()).toPNG());
    results[page.id] = { opened, halfway, end: { read, held: await run(HELD), rest: await run(REST), unseen: await run(UNSEEN) }, leftOut: await run(LEFT_OUT) };
    window.destroy();
  }
  fs.writeFileSync(spec.out, JSON.stringify(results));
  app.exit(0);
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
