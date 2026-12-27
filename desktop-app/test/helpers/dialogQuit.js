/*
 * Quits an app whose dialogs (ElectronJobDialogs, in windows that are never shown) were asked for by
 * a coding run, agents and Settings at once: `electron dialogQuit.js <spec.json>`, where the spec is
 * {sources, out, by}. `by` is 'quit' (Quit in the menu), 'update' (the real updater, with Squirrel's
 * way of restarting: it closes every window, and quits once all are closed) or 'called off' (an
 * update that Squirrel then can't install). Writes what each question came to, and how long it took.
 */
const { app, BrowserWindow } = require('electron');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const spec = JSON.parse(fs.readFileSync(process.argv[process.argv.length - 1], 'utf8'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dialog-quit-'));
app.setPath('userData', dir);
app.setActivationPolicy?.('prohibited');

const from = (file) => require(path.join(spec.sources, 'src', file));
const { ElectronJobDialogs } = from('main/electronDialogs.js');
const { Presence } = from('main/hidden.js');
const { Updater } = from('main/updater.js');
const { LocalServerApprovals, LocalServerGate } = from('runner/mcp-bridge/localApproval.js');
const { ConnectorAddressApprovals, ConnectorAddressGate } = from('runner/mcp-bridge/addressApproval.js');

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const out = { answers: {}, late: 'open', opened: [], closedBy: null, windowsAtEnd: null, ms: null };
const dialogsOpen = () => BrowserWindow.getAllWindows().filter((window) => window.getTitle() !== 'main').length;

/** Squirrel's restart: every window is closed, and the app quits once the last one is. */
class Squirrel extends EventEmitter {
  setFeedURL() { /* the file is on this Mac */ }
  checkForUpdates() { this.emit('update-downloaded'); }
  quitAndInstall() {
    if (spec.by === 'called off') throw new Error('No update available, can\'t quit and install');
    app.once('window-all-closed', () => app.quit());
    for (const window of BrowserWindow.getAllWindows()) window.close();
  }
}

async function main() {
  const main = new BrowserWindow({ show: false, title: 'main' });
  await main.loadURL('data:text/html,<title>main</title>');
  const dialogs = new ElectronJobDialogs(new Presence(true, { focus: () => undefined }));
  const log = () => undefined;
  const servers = new LocalServerGate({ approvals: new LocalServerApprovals(path.join(dir, 'servers.json')), ask: (request, signal, shown) => dialogs.approveLocalServer(request, signal, shown), log });
  const addresses = new ConnectorAddressGate({ approvals: new ConnectorAddressApprovals(path.join(dir, 'addresses.json')), ask: (request, signal, shown) => dialogs.approveConnectorAddress(request, signal, shown), log });
  const server = (id) => ({ kind: 'local', id, name: id, command: 'npx', args: [id], secretNames: [] });
  const address = { partition: 'local', connectorId: 'nas', name: 'NAS', origin: 'https://nas.local', addresses: ['192.168.1.2'], credentialRef: '', viaProxy: false, internalName: true };
  const job = { agentName: null, stepName: null, cli: 'Codex', folder: '/a', prompt: 'Fix it.', levels: ['read'], suggested: 'read', remember: ['run'], servers: [] };
  const asked = {
    agentServer: servers.allow(server('one'), 'agent'),
    agentOther: servers.allow(server('two'), 'agent'),
    agentAddress: addresses.allow(address, 'agent'),
    runServer: servers.allow(server('three'), 'run'),
    run: dialogs.approve(job),
    path: dialogs.allowPath({ cli: 'Codex', tool: 'Read', access: 'read', path: '/etc/hosts', folder: '/a' }, new AbortController().signal),
    secret: dialogs.askSecret({ server: 'Browser', name: 'TOKEN' }),
    settingsTest: servers.allow(server('four'), 'test'),
    settingsConnect: addresses.allow({ ...address, connectorId: null }, 'connect'),
    settingsRemove: dialogs.confirm({ title: 'Remove it?', message: 'It goes.', action: 'Remove' }),
  };
  for (const [name, promise] of Object.entries(asked)) void promise.then((answer) => { out.answers[name] = answer; });
  while (!dialogsOpen()) await pause(10);
  await pause(300);
  app.on('browser-window-created', (_event, window) => out.opened.push(window.getTitle()));

  // Without asking its windows: an app that doesn't quit ignores a kill's SIGTERM too.
  setTimeout(() => {
    console.error(`Still running, ${dialogsOpen()} dialogs open: ${JSON.stringify(out)}`);
    app.exit(1);
  }, 15_000);

  let started = Date.now();
  let quitting = false;
  app.on('before-quit', (event) => {
    if (quitting) return;
    quitting = true;
    out.closedBy ??= 'quit';
    event.preventDefault();
    dialogs.leave();
    // A question that comes while the app ends its work.
    void servers.allow(server('five'), 'agent').then((answer) => { out.late = answer; });
    setTimeout(() => app.quit(), 200);
  });
  app.on('will-quit', () => {
    out.ms = Date.now() - started;
    out.windowsAtEnd = BrowserWindow.getAllWindows().length;
    fs.writeFileSync(spec.out, JSON.stringify(out));
  });
  if (spec.by === 'quit') {
    app.quit();
    return;
  }

  const feed = { currentRelease: '0.2.0', releases: [{ version: '0.2.0', updateTo: { version: '0.2.0', name: 'Next', notes: '', pub_date: '2026-12-22T10:00:00Z', url: 'https://bucket.invalid/next.zip', sha256: 'ab'.repeat(32) } }] };
  const updater = new Updater({
    feedUrl: 'https://api.invalid/releases', currentVersion: '0.1.0', autoUpdater: new Squirrel(), log,
    fetch: async () => ({ status: 200, text: async () => JSON.stringify(feed) }),
    files: { download: async () => '/nowhere/next.zip', offer: async () => 'http://127.0.0.1:1/feed.json', discard: async () => undefined },
    host: {
      jobRunning: () => false, holdJobs: () => undefined, resumeJobs: () => undefined, endJob: async () => undefined, importRunning: () => false, cancelImport: async () => undefined,
      leaving: (is) => {
        out.closedBy = 'updater';
        if (is) dialogs.leave();
        else dialogs.stay();
      },
    },
  });
  await updater.action('check');
  started = Date.now();
  await updater.action('update-and-restart');
  if (spec.by !== 'called off') return;
  // The questions that were up are over; new ones open again.
  await pause(100);
  const again = dialogsOpen();
  void servers.allow(server('six'), 'agent');
  while (!dialogsOpen()) await pause(10);
  out.again = [again, dialogsOpen()];
  app.quit();
}

app.whenReady().then(main).catch((error) => {
  console.error(error);
  app.exit(1);
});
