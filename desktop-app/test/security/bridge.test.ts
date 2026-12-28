import fs from 'fs';
import os from 'os';
import path from 'path';
import { AgentDataStore } from '../../src/agent-data/store';
import { BRIDGE_CHANNELS, BridgeCall, settingsBridge, SettingsBridgeDeps } from '../../src/main/bridge';
import { PRELOAD_CHANNELS } from '../../src/main/preload';
import { mcpSecretNames, MemoryVault } from '../../src/runner/secrets';
import { Workspaces } from '../../src/runner/workspaces';
import { harness as syncHarness, USER } from '../sync/harness';

/*
 * Security probes of the bridge (UA-465, probe 9): every call checks its arguments, as a page
 * might send anything; a path-like string never reaches the Mac through chooseFolder,
 * removeAccountData, setRecallSetting, downloadModel or deleteNote; and the page gets the listed
 * calls and nothing else (shell.spec holds the list against the real window).
 */

const FUZZ: unknown[] = [
  undefined, null, 0, -1, 1e9, Number.NaN, true, false, '', ' ', 'x'.repeat(200_000), '../../etc/passwd', '/etc/passwd', '~/.ssh/id_rsa',
  'file:///etc/passwd', '/Users/someone/site/../../../etc', 'C:\\Windows', '\u0000', {}, [], ['../x'], { id: '../x' }, { toString: () => '/etc/passwd' },
  { folderId: '/etc', vendor: 'claude-code', query: 'x'.repeat(10_000), offset: -1, limit: 1e9 },
];

/** Every call a page could make, recorded: name and arguments. */
function recorder<T extends object>(name: string, calls: { target: string; method: string; args: unknown[] }[], answers: Record<string, unknown> = {}): T {
  return new Proxy({} as T, {
    get: (_target, method: string) => (...args: unknown[]) => {
      calls.push({ target: name, method, args });
      return answers[method];
    },
  });
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-probe-'));
  const calls: { target: string; method: string; args: unknown[] }[] = [];
  const workspaces = new Workspaces(path.join(dir, 'workspaces.json'));
  workspaces.set('site', '/Users/someone/site');
  const deps: SettingsBridgeDeps = {
    localServers: async () => [{ kind: 'local', id: 'lms_1', name: 'GitHub tools', command: 'npx', args: [], secretNames: ['GITHUB_TOKEN'] }],
    secrets: mcpSecretNames(new MemoryVault()),
    askSecret: jest.fn(async () => null),
    confirm: jest.fn(async () => true),
    test: jest.fn(async () => ({ tools: [], reported: true })),
    workspaces,
    chooseFolder: jest.fn(async () => null),
    pickFolder: jest.fn(async () => null),
    folderExists: () => true,
    agentData: recorder('agentData', calls, { sources: [], status: {}, summary: {}, conversations: { items: [] }, folderNotes: null, deleteNote: false, terminalSwitch: { shellFile: '/Users/someone/.zshrc', lines: [] }, reviewRuns: false, recallSetting: {}, proposals: [], removalPlan: null }),
    updates: { state: { kind: 'idle' } as never, action: jest.fn(async () => undefined) },
    identity: { current: () => ({ mode: 'local', user: { id: 'local', name: 'This Mac' } }), signIn: jest.fn(async () => undefined), signOut: { run: jest.fn(async () => ({ keysRemoved: 0 })) } },
    sync: recorder('sync', calls, { status: {}, partitions: [] }),
    search: recorder<NonNullable<SettingsBridgeDeps['search']>>('search', calls, { status: {} }),
    models: recorder<NonNullable<SettingsBridgeDeps['models']>>('models', calls, { installed: [], activeId: null, available: Promise.resolve([]), status: [], partialBytes: 0, download: Promise.resolve(), cancel: false, remove: Promise.resolve() }),
    device: { id: 'runner-1', name: 'Studio' },
    log: jest.fn(),
  };
  return { bridge: settingsBridge(deps), deps, calls, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const settles = <T,>(promise: Promise<T>) => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.then((value) => ({ ok: true as const, value }), (error: Error) => ({ ok: false as const, error })),
    new Promise<{ ok: 'hang' }>((resolve) => { timer = setTimeout(() => resolve({ ok: 'hang' }), 2_000); }),
  ]).finally(() => clearTimeout(timer));
};

describe('the bridge checks every argument (probe 9)', () => {
  jest.setTimeout(60_000);
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });
  afterEach(() => t.cleanup());

  it('exposes exactly the channels the preload exposes, and no call is missing a handler', () => {
    expect(Object.keys(t.bridge).sort()).toEqual(Object.keys(BRIDGE_CHANNELS).sort());
    expect(BRIDGE_CHANNELS).toEqual(PRELOAD_CHANNELS);
  });

  it('every call, fed anything, answers or refuses and never hangs or throws outside its promise', async () => {
    for (const call of Object.keys(BRIDGE_CHANNELS) as BridgeCall[]) {
      for (const value of FUZZ) {
        for (const args of [[value], [value, value], [value, true], ['lms_1', value], [value, value, value]]) {
          let outcome: Awaited<ReturnType<typeof settles>>;
          try {
            outcome = await settles(t.bridge[call](...args));
          } catch (error) {
            throw new Error(`${call} threw outside its promise: ${(error as Error).message}`, { cause: error });
          }
          expect([call, outcome.ok === 'hang']).toEqual([call, false]);
        }
      }
    }
  });

  it('chooseFolder takes no argument from the page: the Mac picker is asked, nothing else', async () => {
    for (const value of ['/etc', '../../..', { path: '/Users' }]) {
      expect(await t.bridge.chooseFolder(value)).toBeNull();
    }
    expect(t.deps.pickFolder).toHaveBeenCalledTimes(3);
    expect((t.deps.pickFolder as jest.Mock).mock.calls.every((args) => args.length === 0)).toBe(true);
  });

  it('setRecallSetting and recallSetting take only a folder this Mac knows, or none, and a boolean or null', async () => {
    for (const folder of ['/etc', '../../etc', '/Users/someone/site/..', '/Users/someone/sitee', 'x'.repeat(2_000), 0, {}]) {
      await expect(t.bridge.setRecallSetting(folder, true)).rejects.toThrow('Not a folder on this Mac.');
      await expect(t.bridge.recallSetting(folder)).rejects.toThrow('Not a folder on this Mac.');
    }
    await expect(t.bridge.setRecallSetting('/Users/someone/site', 'yes')).rejects.toThrow('Not a switch position.');
    await expect(t.bridge.setRecallSetting(null, 1)).rejects.toThrow('Not a switch position.');
    expect(t.calls.filter((c) => c.method === 'setRecallSetting')).toEqual([]);
    await t.bridge.setRecallSetting('/Users/someone/site', false);
    await t.bridge.setRecallSetting(null, null);
    expect(t.calls.filter((c) => c.method === 'setRecallSetting').map((c) => c.args)).toEqual([['/Users/someone/site', false], [null, null]]);
  });

  it('downloadModel, cancelModelDownload, removeModel and setActiveModel take a model id alone, never a path', async () => {
    for (const id of ['../x', '/etc/passwd', 'a/b', 'a b', '.hidden', '', 'x'.repeat(82), 0, null, {}]) {
      await expect(t.bridge.downloadModel(id)).rejects.toThrow('Not a model.');
      await expect(t.bridge.cancelModelDownload(id)).rejects.toThrow('Not a model.');
      await expect(t.bridge.removeModel(id)).rejects.toThrow('Not a model.');
      await expect(t.bridge.setActiveModel(id)).rejects.toThrow(/Not a model/);
    }
    expect(t.calls.filter((c) => c.target === 'models' && ['download', 'cancel', 'remove'].includes(c.method))).toEqual([]);
    await t.bridge.downloadModel('qwen3-embedding-0.6b');
    expect(t.calls.filter((c) => c.target === 'models').map((c) => [c.method, c.args])).toEqual([['download', ['qwen3-embedding-0.6b']]]);
  });

  it('removeAccountData passes only a bounded string on, and the engine refuses anything that is not an account on this Mac', async () => {
    for (const id of ['', 'x'.repeat(401), 0, null, {}, ['cus_1']]) await expect(t.bridge.removeAccountData(id)).rejects.toThrow('Not an account.');
    expect(t.calls.filter((c) => c.method === 'removeAccountData')).toEqual([]);
    const h = await syncHarness({ identity: { mode: 'signedIn', user: USER } });
    try {
      for (const id of ['../x', '/Users/someone', 'local', 'cus_unknown', USER.id.toUpperCase()]) {
        await expect(h.engine.removeAccountData(id)).rejects.toThrow('Not an account on this Mac.');
      }
    } finally {
      h.cleanup();
    }
  });

  it('deleteNote: the bridge passes a bounded string, and the store deletes only a markdown note inside the agent data folder', async () => {
    await expect(t.bridge.deleteNote('x'.repeat(1_001))).rejects.toThrow('Not a note.');
    await expect(t.bridge.deleteNote(123)).rejects.toThrow('Not a note.');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-probe-'));
    const store = new AgentDataStore(path.join(root, 'agent-data'));
    try {
      const outside = path.join(root, 'outside.md');
      fs.writeFileSync(outside, 'keep');
      const record = store.workspace(root, 'r');
      const note = store.writeNote(store.notesDir(record, 'memory'), '---\nname: n\n---\n\nbody\n', { vendor: 'claude-code', path: '/p/n.md' }, { fileName: 'n.md' });
      const linked = path.join(store.notesDir(record, 'memory'), 'linked.md');
      fs.symlinkSync(outside, linked);
      for (const file of [outside, `${store.paths.root}/../outside.md`, `${store.paths.root}/store.json`, `${store.paths.root}/index.sqlite`, store.paths.root, '/etc/passwd', 'n.md']) {
        expect(store.deleteNote(file)).toBe(false);
      }
      expect(fs.existsSync(outside)).toBe(true);
      expect(fs.existsSync(store.paths.storeFile)).toBe(true);
      expect(store.deleteNote(linked)).toBe(true);
      // The link went, the file it pointed at stayed.
      expect(fs.existsSync(outside)).toBe(true);
      expect(store.deleteNote(note)).toBe(true);
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('unknown ids are refused where the Mac holds the list: a local server, a workspace, an update action, a vendor', async () => {
    await expect(t.bridge.forgetLocalSecret('lms_9', 'GITHUB_TOKEN')).rejects.toThrow('Not a secret of a local server.');
    await expect(t.bridge.setLocalSecret('lms_1', 'OTHER')).rejects.toThrow('Not a secret of a local server.');
    await expect(t.bridge.setLocalSecret('lms_1', '../GITHUB_TOKEN')).rejects.toThrow('Not a secret of a local server.');
    expect(await t.bridge.testLocalServer('lms_9')).toEqual({ error: 'This server is no longer in Unbiase AI.' });
    await expect(t.bridge.changeFolder('not-a-workspace')).rejects.toThrow('Not a folder on this Mac.');
    await expect(t.bridge.forgetFolder('/Users/someone/site')).rejects.toThrow('Not a folder on this Mac.');
    await expect(t.bridge.updateAction('install-now')).rejects.toThrow('Not an update action.');
    await expect(t.bridge.importAgentData(['cursor', '../x'])).rejects.toThrow('Not a list of coding tools.');
    await expect(t.bridge.removeImported('all')).rejects.toThrow('Not a coding tool.');
    await expect(t.bridge.importedConversations({ vendor: 'everything' })).rejects.toThrow('Not a coding tool.');
    await expect(t.bridge.importedConversations({ limit: 10_000 })).rejects.toThrow('Not a count.');
    await expect(t.bridge.importedConversation('c1', { from: -1 })).rejects.toThrow('Not a count.');
    expect(t.deps.askSecret).not.toHaveBeenCalled();
    expect(t.calls.filter((c) => c.method === 'startImport' || c.method === 'removeImported')).toEqual([]);
  });
});
