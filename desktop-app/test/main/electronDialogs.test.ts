import { EventEmitter } from 'events';
import type { ElectronJobDialogs as Dialogs } from '../../src/main/electronDialogs';
import { APPROVE_URL, CONFIRM_URL, CONNECTOR_ADDRESS_URL, DIALOG_SIZES, LOCAL_SERVER_URL, PATH_URL, READ_SCRIPT, RELEASE_SCRIPT, RUN_HOLD_MS } from '../../src/main/jobDialogs';
import { Presence } from '../../src/main/hidden';

/** Windows that open nothing: what they were made with, the scripts run in them, and a way to answer. */
class FakeWindow extends EventEmitter {
  static all: FakeWindow[] = [];
  destroyed = false;
  url = '';
  readonly scripts: string[] = [];
  /** The person scrolled everything to its end. */
  read: () => void = () => undefined;
  readonly webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: () => undefined,
    executeJavaScript: (script: string): Promise<unknown> => {
      this.scripts.push(script);
      return script === READ_SCRIPT ? new Promise<void>((resolve) => { this.read = resolve; }) : Promise.resolve();
    },
  });

  constructor(readonly options: { width: number; height: number; useContentSize: boolean; title: string }) {
    super();
    FakeWindow.all.push(this);
  }

  setContentSize(): void { /* the size is the options' */ }
  isDestroyed(): boolean { return this.destroyed; }
  close(): void { this.destroyed = true; this.emit('closed'); }
  loadURL(url: string): Promise<void> { this.url = url; this.webContents.emit('did-finish-load'); return Promise.resolve(); }
  navigate(url: string): void { this.webContents.emit('will-navigate', { preventDefault: () => undefined }, url); }
}
jest.mock('electron', () => ({ app: {}, dialog: {}, BrowserWindow: FakeWindow }));

const settled = () => new Promise((resolve) => setImmediate(resolve));

describe('a dialog takes a yes only once what it asks about was seen (UA-803)', () => {
  let dialogs: Dialogs;
  beforeEach(async () => {
    FakeWindow.all.length = 0;
    const { ElectronJobDialogs } = await import('../../src/main/electronDialogs');
    dialogs = new ElectronJobDialogs(new Presence(true, { focus: () => undefined }));
  });

  const server = { serverId: 's', name: 'S', command: 'sh', args: ['-c', 'x'], secretNames: [], changed: false, purpose: 'run' as const };
  const address = { name: 'N', origin: 'https://nas.local', addresses: ['192.168.1.2'], credentialRef: '', viaProxy: false, internalName: false, changed: false, purpose: 'run' as const };
  const cases: [string, () => Promise<unknown>, string, unknown, keyof typeof DIALOG_SIZES][] = [
    ['a local server', () => dialogs.approveLocalServer(server), `${LOCAL_SERVER_URL}answer?answer=always`, 'always', 'localServer'],
    ['a private address', () => dialogs.approveConnectorAddress(address), `${CONNECTOR_ADDRESS_URL}answer?answer=once`, 'once', 'connectorAddress'],
    ['a path', () => dialogs.allowPath({ cli: 'Codex', tool: 'Read', access: 'read', path: '/etc/hosts', folder: '/a' }, new AbortController().signal), `${PATH_URL}allow?`, 'allow', 'path'],
    ['a confirmation', () => dialogs.confirm({ title: 'T', message: 'M', action: 'Remove' }), `${CONFIRM_URL}yes?`, true, 'confirm'],
  ];

  it.each(cases)('%s: a yes before that is not taken, after it is, at the size that was measured', async (_name, open, yes, answer, size) => {
    const asked = open();
    const [window] = FakeWindow.all;
    expect(window.options).toMatchObject({ ...DIALOG_SIZES[size], useContentSize: true });
    window.navigate(yes);
    await settled();
    expect(window.destroyed).toBe(false);
    window.read();
    await settled();
    await settled();
    expect(window.scripts).toEqual([READ_SCRIPT, RELEASE_SCRIPT]);
    window.navigate(yes);
    expect(await asked).toBe(answer);
  });

  it.each(cases)('%s: no is taken at once', async (_name, open, yes) => {
    const asked = open();
    FakeWindow.all[0].navigate(new URL(yes.startsWith(CONFIRM_URL) ? '/cancel' : '/deny', yes).href);
    expect([false, 'deny']).toContain(await asked);
  });

  it('a run waits a second more, however fast it was read', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const asked = dialogs.approve({ agentName: null, stepName: null, cli: 'Codex', folder: '/a', prompt: 'p', levels: ['read'], suggested: 'read', remember: ['run'], servers: [] });
      const [window] = FakeWindow.all;
      window.read();
      await settled();
      window.navigate(`${APPROVE_URL}run?level=read&remember=run`);
      expect(window.destroyed).toBe(false);
      jest.advanceTimersByTime(RUN_HOLD_MS);
      await settled();
      await settled();
      window.navigate(`${APPROVE_URL}run?level=read&remember=run`);
      expect(await asked).toEqual({ level: 'read', remember: 'run', servers: [] });
    } finally {
      jest.useRealTimers();
    }
  });
});
