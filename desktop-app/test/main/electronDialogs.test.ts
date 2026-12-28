import { EventEmitter } from 'events';
import type { ElectronJobDialogs as Dialogs } from '../../src/main/electronDialogs';
import {
  APPROVE_URL, CONFIRM_URL, CONNECTOR_ADDRESS_URL, DIALOG_SIZES, GUARD_SCRIPT, HOLD_MS, HOLD_SCRIPT, LOCAL_SERVER_URL, PAINTED_SCRIPT, PATH_URL, READ_CHANGE_SCRIPT, RELEASE_SCRIPT, SECRET_URL,
} from '../../src/main/jobDialogs';
import { Presence } from '../../src/main/hidden';
import { TooLongToShow } from '../../src/runner/mcp-bridge/questions';

/** Windows that open nothing: what they were made with, the scripts run in them, and what the person and the system do to them. */
class FakeWindow extends EventEmitter {
  static all: FakeWindow[] = [];
  static open = () => FakeWindow.all.filter((window) => !window.destroyed);
  destroyed = false;
  focused = false;
  url = '';
  readonly scripts: string[] = [];
  /** The page says that everything was read to its end, or that something no longer was. */
  read: (all?: boolean) => void = () => undefined;
  /** The page was painted. */
  paint: () => void = () => undefined;
  readonly webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: () => undefined,
    executeJavaScript: (script: string): Promise<unknown> => {
      this.scripts.push(script);
      if (script === READ_CHANGE_SCRIPT) return new Promise((resolve) => { this.read = (all = true) => resolve(all); });
      if (script === PAINTED_SCRIPT) return new Promise((resolve) => { this.paint = () => resolve(true); });
      return Promise.resolve(script.includes("getElementById('secret')") ? 'tok' : undefined);
    },
  });

  constructor(readonly options: { width: number; height: number; useContentSize: boolean; title: string }) {
    super();
    FakeWindow.all.push(this);
  }

  setContentSize(): void { /* the size is the options' */ }
  setAlwaysOnTop(): void { /* nothing is on screen */ }
  isMinimized(): boolean { return false; }
  show(): void { /* the system says when it is in front */ }
  moveTop(): void { /* nothing is on screen */ }
  isFocused(): boolean { return this.focused; }
  isDestroyed(): boolean { return this.destroyed; }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('closed');
  }
  loadURL(url: string): Promise<void> {
    this.url = url;
    this.webContents.emit('did-finish-load');
    this.emit('ready-to-show');
    return Promise.resolve();
  }
  front(is: boolean): void {
    this.focused = is;
    this.emit(is ? 'focus' : 'blur');
  }
  navigate(url: string): void { this.webContents.emit('will-navigate', { preventDefault: () => undefined }, url); }
}
const panels: { choose: (chosen: { canceled: boolean; filePaths: string[] }) => void }[] = [];
jest.mock('electron', () => ({
  app: { getPath: () => '/tmp' }, BrowserWindow: FakeWindow,
  dialog: { showOpenDialog: () => new Promise((resolve) => { panels.push({ choose: resolve }); }) },
}));

/** Lets every promise that can go on do so. */
const settled = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const pass = async (ms: number) => {
  jest.advanceTimersByTime(ms);
  await settled();
};

describe('a dialog takes a yes only once what it asks about was seen (UA-803)', () => {
  let dialogs: Dialogs;
  let make: (hidden: boolean) => Dialogs;
  beforeEach(async () => {
    jest.useFakeTimers();
    FakeWindow.all.length = 0;
    panels.length = 0;
    const { ElectronJobDialogs } = await import('../../src/main/electronDialogs');
    make = (hidden) => new ElectronJobDialogs(new Presence(hidden, { focus: () => undefined }));
    dialogs = make(true);
  });
  afterEach(() => jest.useRealTimers());

  const server = { serverId: 's', name: 'S', command: 'sh', args: ['-c', 'x'], secretNames: [], changed: false, purpose: 'run' as const };
  const address = { name: 'N', origin: 'https://nas.local', addresses: ['192.168.1.2'], credentialRef: '', viaProxy: false, internalName: false, changed: false, purpose: 'run' as const };
  const job = { agentName: null, stepName: null, cli: 'Codex', folder: '/a', prompt: 'p', levels: ['read' as const], suggested: 'read' as const, remember: ['run' as const], servers: [] };
  const file = { cli: 'Codex', tool: 'Read', access: 'read' as const, path: '/etc/hosts', folder: '/a' };
  const cases: [string, () => Promise<unknown>, string, unknown, keyof typeof DIALOG_SIZES, string][] = [
    ['a run', () => dialogs.approve(job), `${APPROVE_URL}run?level=read&remember=run`, { level: 'read', remember: 'run', servers: [] }, 'run', `${APPROVE_URL}cancel`],
    ['a local server', () => dialogs.approveLocalServer(server), `${LOCAL_SERVER_URL}answer?answer=always`, 'always', 'localServer', `${LOCAL_SERVER_URL}deny`],
    ['a private address', () => dialogs.approveConnectorAddress(address), `${CONNECTOR_ADDRESS_URL}answer?answer=once`, 'once', 'connectorAddress', `${CONNECTOR_ADDRESS_URL}deny`],
    ['a path', () => dialogs.allowPath(file, new AbortController().signal), `${PATH_URL}allow?`, 'allow', 'path', `${PATH_URL}deny`],
    ['a secret', () => dialogs.askSecret({ server: 'S', name: 'TOKEN' }), `${SECRET_URL}save?`, 'tok', 'secret', `${SECRET_URL}cancel`],
    ['a confirmation', () => dialogs.confirm({ title: 'T', message: 'M', action: 'Remove' }), `${CONFIRM_URL}yes?`, true, 'confirm', `${CONFIRM_URL}cancel`],
  ];

  it.each(cases)('%s: a yes counts only once all of it was read and it was painted for the hold, at the size that was measured', async (_name, open, yes, answer, size) => {
    const asked = open();
    await settled();
    const [window] = FakeWindow.all;
    expect(window.options).toMatchObject({ ...DIALOG_SIZES[size], useContentSize: true });
    const refused = async () => {
      window.navigate(yes);
      await settled();
      expect(window.destroyed).toBe(false);
    };
    window.read();
    await settled();
    await pass(10 * HOLD_MS);
    await refused();
    window.paint();
    await settled();
    await pass(HOLD_MS - 1);
    await refused();
    expect(window.scripts.filter((script) => [HOLD_SCRIPT, RELEASE_SCRIPT, GUARD_SCRIPT].includes(script))).toEqual([GUARD_SCRIPT]);
    await pass(1);
    expect(window.scripts.at(-1)).toBe(RELEASE_SCRIPT);
    window.navigate(yes);
    expect(await asked).toEqual(answer);
  });

  it.each(cases)('%s: a yes waits for what was not read, however long it was open; a no closes it', async (_name, open, yes, _answer, _size, no) => {
    const asked = open();
    await settled();
    const [window] = FakeWindow.all;
    window.paint();
    await settled();
    await pass(10 * HOLD_MS);
    window.navigate(yes);
    await settled();
    expect(window.destroyed).toBe(false);
    window.navigate(no);
    expect([null, false, 'deny']).toContain(await asked);
    expect(window.destroyed).toBe(true);
  });

  it.each(cases)('%s: a no before the dialog could be seen leaves it open, and is an answer from then on, also as it comes back to the front', async (_name, open, yes, _answer, _size, no) => {
    dialogs = make(false);
    const asked = open();
    await settled();
    const [window] = FakeWindow.all;
    window.read();
    const ignored = async () => {
      window.navigate(no);
      await settled();
      expect(window.destroyed).toBe(false);
    };
    await ignored();
    window.front(true);
    window.paint();
    await settled();
    await pass(HOLD_MS - 1);
    await ignored();
    // It lost the front before anyone could read it: that was no time to read.
    window.front(false);
    await pass(10 * HOLD_MS);
    await ignored();
    window.front(true);
    await pass(HOLD_MS);
    window.front(false);
    window.front(true);
    await pass(1);
    window.navigate(yes);
    await settled();
    expect(window.destroyed).toBe(false);
    window.navigate(no);
    expect([null, false, 'deny']).toContain(await asked);
    expect(window.destroyed).toBe(true);
  });

  it('closing the window is a no at any time, and never the Deny that is remembered', async () => {
    for (const seen of [0, 10 * HOLD_MS]) {
      const asked = dialogs.approveLocalServer(server);
      await settled();
      const window = FakeWindow.all.at(-1)!;
      window.paint();
      await settled();
      await pass(seen);
      window.destroy();
      expect(await asked).toBeNull();
    }
  });

  it('what was read and no longer is, holds the buttons again, for as long as it takes to read it', async () => {
    const asked = dialogs.approveLocalServer(server);
    await settled();
    const [window] = FakeWindow.all;
    window.paint();
    window.read();
    await settled();
    await pass(HOLD_MS);
    // The window got smaller, or a choice brought up another line.
    window.read(false);
    await settled();
    window.navigate(`${LOCAL_SERVER_URL}answer?answer=always`);
    await settled();
    expect(window.destroyed).toBe(false);
    window.read(true);
    await settled();
    window.navigate(`${LOCAL_SERVER_URL}answer?answer=always`);
    expect(await asked).toBe('always');
  });

  it('while the app quits, every question ends without an answer and none opens; called off, they open again', async () => {
    const all = cases.map(([, open]) => open());
    await settled();
    expect(FakeWindow.open()).toHaveLength(1);
    dialogs.leave();
    dialogs.leave();
    expect(FakeWindow.open()).toHaveLength(0);
    for (const answer of await Promise.all(all)) expect([null, false]).toContain(answer);
    for (const answer of await Promise.all(cases.map(([, open]) => open()))) expect([null, false]).toContain(answer);
    expect(FakeWindow.all).toHaveLength(1);
    dialogs.stay();
    dialogs.stay();
    const again = dialogs.approveLocalServer(server);
    await settled();
    expect(FakeWindow.open()).toHaveLength(1);
    // The one before it still ends only its own.
    dialogs.leave();
    expect(await again).toBeNull();
  });

  it("while the app quits, macOS's panels don't open, and one that is up is no longer waited for", async () => {
    dialogs = make(false);
    const up = dialogs.chooseFolder({ workspace: 'Site', stepName: null });
    await settled();
    await pass(HOLD_MS);
    expect(panels).toHaveLength(1);
    const waiting = dialogs.pickFolder(null);
    dialogs.leave();
    expect(await Promise.all([up, waiting, dialogs.chooseFolder({ workspace: 'Site', stepName: null })])).toEqual([null, null, null]);
    await pass(10 * HOLD_MS);
    expect(panels).toHaveLength(1);
  });

  it('a window on screen is held until it is in front, and again each time it comes back', async () => {
    dialogs = make(false);
    const asked = dialogs.approveLocalServer(server);
    await settled();
    const [window] = FakeWindow.all;
    window.read();
    // In front, but still blank.
    window.front(true);
    await pass(10 * HOLD_MS);
    window.front(false);
    window.paint();
    await settled();
    await pass(10 * HOLD_MS);
    expect(window.scripts).not.toContain(RELEASE_SCRIPT);
    window.front(true);
    await pass(HOLD_MS - 1);
    expect(window.scripts).not.toContain(RELEASE_SCRIPT);
    await pass(1);
    expect(window.scripts.at(-1)).toBe(RELEASE_SCRIPT);
    window.front(false);
    expect(window.scripts.at(-1)).toBe(HOLD_SCRIPT);
    await pass(10 * HOLD_MS);
    window.navigate(`${LOCAL_SERVER_URL}answer?answer=always`);
    await settled();
    expect(window.destroyed).toBe(false);
    window.front(true);
    await pass(HOLD_MS - 1);
    window.navigate(`${LOCAL_SERVER_URL}answer?answer=always`);
    await settled();
    expect(window.destroyed).toBe(false);
    await pass(1);
    window.navigate(`${LOCAL_SERVER_URL}answer?answer=always`);
    expect(await asked).toBe('always');
  });

  it('they open one at a time, whatever asks; one whose asker is gone leaves the line, and `shown` says when each is up', async () => {
    const shown: string[] = [];
    const left = new AbortController();
    const first = dialogs.approveLocalServer(server, undefined, () => shown.push('server'));
    const second = dialogs.approveConnectorAddress(address, left.signal, () => shown.push('address'));
    const third = dialogs.approve(job, undefined, () => shown.push('run'));
    await settled();
    expect([FakeWindow.open().length, shown]).toEqual([1, ['server']]);
    left.abort();
    expect(await second).toBeNull();
    expect(FakeWindow.all).toHaveLength(1);
    FakeWindow.all[0].destroy();
    expect(await first).toBeNull();
    await settled();
    expect([FakeWindow.all.length, FakeWindow.open().length, shown]).toEqual([2, 1, ['server', 'run']]);
    FakeWindow.all[1].destroy();
    expect(await third).toBeNull();
  });

  it('one that cannot load, whose page ends, or that is open for a quarter of an hour lets the next one in', async () => {
    const ends: ((window: FakeWindow) => Promise<void>)[] = [
      async (window) => { window.webContents.emit('render-process-gone'); await settled(); },
      async () => pass(15 * 60_000),
    ];
    for (const end of ends) {
      const asked = dialogs.approveLocalServer(server);
      await settled();
      const window = FakeWindow.all.at(-1)!;
      expect(window.destroyed).toBe(false);
      await end(window);
      expect(await asked).toBeNull();
    }
    const load = jest.spyOn(FakeWindow.prototype, 'loadURL').mockRejectedValueOnce(new Error('ERR_FAILED'));
    expect(await dialogs.approveLocalServer(server)).toBeNull();
    load.mockRestore();
    void dialogs.approveLocalServer(server);
    await settled();
    expect(FakeWindow.open()).toHaveLength(1);
  });

  it("macOS's folder panel waits in the same line, and until a click meant for the dialog before it is over", async () => {
    dialogs = make(false);
    const asked = dialogs.approveLocalServer(server);
    const chosen = dialogs.chooseFolder({ workspace: 'Site', stepName: null });
    await settled();
    await pass(10 * HOLD_MS);
    expect(panels).toHaveLength(0);
    FakeWindow.all[0].destroy();
    await asked;
    await settled();
    await pass(HOLD_MS - 1);
    expect(panels).toHaveLength(0);
    await pass(1);
    expect(panels).toHaveLength(1);
    const next = dialogs.approveLocalServer(server);
    await settled();
    expect(FakeWindow.open()).toHaveLength(0);
    panels[0].choose({ canceled: false, filePaths: ['/a/site'] });
    expect(await chosen).toBe('/a/site');
    await settled();
    expect(FakeWindow.open()).toHaveLength(1);
    FakeWindow.all.at(-1)!.destroy();
    await next;
  });

  it('what is longer than a window can open is refused at once, with no window, also while another dialog is up', async () => {
    void dialogs.approveLocalServer(server);
    await settled();
    await expect(dialogs.approve({ ...job, prompt: 'x'.repeat(3 * 1024 * 1024) })).rejects.toBeInstanceOf(TooLongToShow);
    // A character that takes nine in the address is as long as nine.
    await expect(dialogs.approveLocalServer({ ...server, args: ['語'.repeat(300_000)] })).rejects.toBeInstanceOf(TooLongToShow);
    expect(FakeWindow.all).toHaveLength(1);
  });
});
