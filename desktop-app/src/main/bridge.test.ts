import fs from 'fs';
import os from 'os';
import path from 'path';
import type { LocalServer } from '../runner/mcpServers';
import { mcpSecretNames, mcpSecrets, MemoryVault } from '../runner/secrets';
import { Workspaces } from '../runner/workspaces';
import { AgentConnections } from '../agentConnections/service';
import type { HarnessReader, ToolPermission } from '../agentConnections/types';
import { announcedIdentity, APP_ORIGINS_SWITCH, BRIDGE_CHANNELS, BRIDGE_VERSION, BridgeEvent, bridgeCallAllowed, fromSettingsPage, IDENTITY_EVENT, mainWindowPreferences, MODEL_DOWNLOAD_EVENT, NOTICE_EVENT, NOTICE_LISTENING_CHANNEL, NoticeListening, registerNoticeListening, registerSettingsBridge, sendIdentity, sendModelDownload, sendNotice, sendUpdate, settingsBridge, SettingsBridgeDeps, UPDATE_EVENT, UpdateTarget } from './bridge';
import type { HostIdentity } from '../facade/types';
import type { SearchStatus } from '../engine/search';
import type { SyncStatus } from '../sync/syncEngine';
import { PRELOAD_CHANNELS, PRELOAD_MODEL_DOWNLOAD_EVENT, PRELOAD_NOTICE_EVENT, PRELOAD_NOTICE_LISTENING_CHANNEL, PRELOAD_ORIGINS_SWITCH, PRELOAD_UPDATE_EVENT } from './preload';
import { WEB_PREFERENCES } from './security';
import { UPDATE_ACTIONS, UpdateState } from './updater';

const SERVER: LocalServer = { kind: 'local', id: 'lms_1', name: 'GitHub tools', command: 'npx', args: [], secretNames: ['GITHUB_TOKEN'] };
const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
const AVAILABLE: UpdateState = { kind: 'available', currentVersion: '0.1.0', version: '0.2.0', notes: 'Faster runs.', dismissed: false };
const SYNC_STATUS: SyncStatus = {
  account: 'cus_1', phase: 'idle', online: true, lastSyncAt: '2026-12-22T10:00:00.000Z', pendingCount: 2, lastError: null, nextRetryAt: null,
  local: { conversations: 1, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 }, offer: null, detached: false,
};

const SEARCH_STATUS: SearchStatus = {
  phase: 'idle', pausedBy: [], chunks: { indexed: 0, total: 0, byKind: { turn: { indexed: 0, total: 0 }, message: { indexed: 0, total: 0 }, note: { indexed: 0, total: 0 } } },
  model: null, models: [], progress: null, lastIndexedAt: null, lastError: null, semantic: 'ready',
};

function setup(overrides: Partial<SettingsBridgeDeps> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  // The bridge gets the names-only view; the test reads values back through the runner's (UA-463).
  const vault = new MemoryVault();
  const secrets = mcpSecrets(vault);
  const workspaces = new Workspaces(path.join(dir, 'workspaces.json'));
  const log = jest.fn();
  const deps: SettingsBridgeDeps = {
    localServers: async () => [SERVER],
    secrets: mcpSecretNames(vault),
    askSecret: jest.fn(async () => 'ghp_typed_in_the_mac_window'),
    confirm: jest.fn(async () => true),
    test: jest.fn(async () => ({ tools: ['search', 'read'], reported: true })),
    workspaces,
    chooseFolder: jest.fn(async () => '/Users/someone/site'),
    pickFolder: jest.fn(async () => '/Users/someone/site'),
    folderExists: (folder) => folder === '/Users/someone/site',
    agentData: {} as SettingsBridgeDeps['agentData'],
    updates: { state: AVAILABLE, action: jest.fn(async () => undefined) },
    identity: { current: () => LOCAL, signIn: jest.fn(async () => undefined), signOut: { run: jest.fn(async () => ({ keysRemoved: 0 })) } },
    sync: {
      status: jest.fn(() => SYNC_STATUS),
      syncNow: jest.fn(async () => ({ ...SYNC_STATUS, pendingCount: 0 })),
      offerAttach: jest.fn(async () => undefined),
      attachLocalData: jest.fn(async () => ({ rows: 3 })),
      dismissAttachOffer: jest.fn(),
      removeAccountData: jest.fn(async (id: string) => {
        if (id !== 'cus_1') throw new Error('Not an account on this Mac.');
      }),
      partitions: jest.fn(() => []),
    },
    search: {
      status: jest.fn(async () => SEARCH_STATUS),
      indexNow: jest.fn(async () => undefined),
      pause: jest.fn(),
      resume: jest.fn(),
      setActiveModel: jest.fn(async () => SEARCH_STATUS),
      embeddingSetting: jest.fn(async () => null),
      setEmbeddingSetting: jest.fn(async (useAccountKey: boolean) => ({ useAccountKey, hasKey: true })),
    },
    device: { id: 'runner-1', name: 'Neel’s MacBook Pro' },
    log,
    ...overrides,
  };
  return { bridge: settingsBridge(deps), deps, secrets, workspaces, log, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('the Settings bridge', () => {
  let cleanup = () => undefined as void;
  afterEach(() => cleanup());

  it("says which of each local server's secrets are kept, never their values", async () => {
    const t = setup();
    cleanup = t.cleanup;
    expect(await t.bridge.localSecrets()).toEqual({ lms_1: [{ name: 'GITHUB_TOKEN', set: false }] });
    await t.secrets.set('lms_1', 'GITHUB_TOKEN', 'ghp_kept');
    const reply = await t.bridge.localSecrets();
    expect(reply).toEqual({ lms_1: [{ name: 'GITHUB_TOKEN', set: true }] });
    expect(JSON.stringify(reply)).not.toContain('ghp_kept');
  });

  it("keeps a secret typed in the Mac app's own window, and answers the page only whether one was kept", async () => {
    const t = setup();
    cleanup = t.cleanup;
    expect(await t.bridge.setLocalSecret('lms_1', 'GITHUB_TOKEN')).toBe(true);
    expect(t.deps.askSecret).toHaveBeenCalledWith({ server: 'GitHub tools', name: 'GITHUB_TOKEN' });
    expect(await t.secrets.get('lms_1', 'GITHUB_TOKEN')).toBe('ghp_typed_in_the_mac_window');
    expect(JSON.stringify(t.log.mock.calls)).not.toContain('ghp_typed_in_the_mac_window');
  });

  it('keeps nothing when the window is cancelled', async () => {
    const t = setup({ askSecret: jest.fn(async () => null) });
    cleanup = t.cleanup;
    expect(await t.bridge.setLocalSecret('lms_1', 'GITHUB_TOKEN')).toBe(false);
    expect(await t.secrets.get('lms_1', 'GITHUB_TOKEN')).toBeNull();
  });

  it('opens one window for a secret, however often Set… is pressed while it is open', async () => {
    let type: (value: string) => void = () => undefined;
    const askSecret = jest.fn(() => new Promise<string | null>((resolve) => { type = resolve; }));
    const t = setup({ askSecret });
    cleanup = t.cleanup;
    const first = t.bridge.setLocalSecret('lms_1', 'GITHUB_TOKEN');
    const second = t.bridge.setLocalSecret('lms_1', 'GITHUB_TOKEN');
    await new Promise((resolve) => setImmediate(resolve));
    expect(askSecret).toHaveBeenCalledTimes(1);
    type('ghp_once');
    expect(await Promise.all([first, second])).toEqual([true, true]);
    const later = t.bridge.setLocalSecret('lms_1', 'GITHUB_TOKEN');
    await new Promise((resolve) => setImmediate(resolve));
    expect(askSecret).toHaveBeenCalledTimes(2);
    type('ghp_again');
    expect(await later).toBe(true);
  });

  it('forgets a secret', async () => {
    const t = setup();
    cleanup = t.cleanup;
    await t.secrets.set('lms_1', 'GITHUB_TOKEN', 'ghp_kept');
    await t.bridge.forgetLocalSecret('lms_1', 'GITHUB_TOKEN');
    expect(await t.secrets.get('lms_1', 'GITHUB_TOKEN')).toBeNull();
  });

  it.each([
    ['another server', 'lms_other', 'GITHUB_TOKEN'],
    ['a name the server does not need', 'lms_1', 'AWS_SECRET'],
    ['a name that is not one', 'lms_1', 'GITHUB_TOKEN; rm -rf /'],
    ['no name', 'lms_1', undefined],
    ['an id that is not a string', 42, 'GITHUB_TOKEN'],
  ])('refuses a secret of %s', async (_label, serverId, name) => {
    const t = setup();
    cleanup = t.cleanup;
    await expect(t.bridge.setLocalSecret(serverId, name)).rejects.toThrow('Not a secret of a local server.');
    await expect(t.bridge.forgetLocalSecret(serverId, name)).rejects.toThrow('Not a secret of a local server.');
    expect(t.deps.askSecret).not.toHaveBeenCalled();
  });

  it("tests a local server and gives back what it found", async () => {
    const t = setup();
    cleanup = t.cleanup;
    expect(await t.bridge.testLocalServer('lms_1')).toEqual({ tools: ['search', 'read'], reported: true });
    expect(t.deps.test).toHaveBeenCalledWith(SERVER);
    expect(t.log).toHaveBeenCalledWith('mcp server tested', { server: 'lms_1', ok: true });
  });

  it('says why a test failed, and that a server gone from our app has nothing to test', async () => {
    const t = setup({ test: jest.fn(async () => { throw new Error('spawn npx ENOENT'); }) });
    cleanup = t.cleanup;
    expect(await t.bridge.testLocalServer('lms_1')).toEqual({ error: 'spawn npx ENOENT' });
    expect(await t.bridge.testLocalServer('lms_gone')).toEqual({ error: 'This server is no longer in Unbiase AI.' });
    await expect(t.bridge.testLocalServer({ id: 'lms_1' })).rejects.toThrow('Not a local server.');
  });

  it("lists this Mac's folders, flagging one that's gone", async () => {
    const t = setup();
    cleanup = t.cleanup;
    t.workspaces.set('site', '/Users/someone/site');
    t.workspaces.set('old', '/Users/someone/deleted');
    expect(await t.bridge.folders()).toEqual([
      { name: 'old', folder: '/Users/someone/deleted', exists: false },
      { name: 'site', folder: '/Users/someone/site', exists: true },
    ]);
  });

  it("changes a folder with the Mac's folder picker, and keeps it when the picker is cancelled", async () => {
    const t = setup();
    cleanup = t.cleanup;
    t.workspaces.set('old', '/Users/someone/deleted');
    expect(await t.bridge.changeFolder('old')).toBe(true);
    expect(t.deps.chooseFolder).toHaveBeenCalledWith('old');
    expect(t.workspaces.folder('old')).toBe('/Users/someone/site');
    (t.deps.chooseFolder as jest.Mock).mockResolvedValueOnce(null);
    expect(await t.bridge.changeFolder('old')).toBe(false);
    expect(t.workspaces.folder('old')).toBe('/Users/someone/site');
  });

  it("picks a folder for a step and keeps it under its name, unique on this Mac; the same folder keeps its name; a cancel keeps nothing", async () => {
    const t = setup();
    cleanup = t.cleanup;
    expect(await t.bridge.chooseFolder()).toEqual({ name: 'site', folder: '/Users/someone/site' });
    expect(t.workspaces.list()).toEqual([{ name: 'site', folder: '/Users/someone/site' }]);
    expect(await t.bridge.chooseFolder()).toEqual({ name: 'site', folder: '/Users/someone/site' });
    (t.deps.pickFolder as jest.Mock).mockResolvedValueOnce('/Users/someone/work/site');
    expect(await t.bridge.chooseFolder()).toEqual({ name: 'site 2', folder: '/Users/someone/work/site' });
    (t.deps.pickFolder as jest.Mock).mockResolvedValueOnce(null);
    expect(await t.bridge.chooseFolder()).toBeNull();
    expect(t.workspaces.list()).toEqual([{ name: 'site', folder: '/Users/someone/site' }, { name: 'site 2', folder: '/Users/someone/work/site' }]);
    expect(t.log).toHaveBeenCalledWith('folder chosen', { workspace: 'site 2' });
    expect(JSON.stringify(t.log.mock.calls)).not.toContain('/Users/someone');
  });

  it('forgets a folder, and touches only folders this Mac has', async () => {
    const t = setup();
    cleanup = t.cleanup;
    t.workspaces.set('site', '/Users/someone/site');
    await expect(t.bridge.changeFolder('new')).rejects.toThrow('Not a folder on this Mac.');
    await expect(t.bridge.forgetFolder(['site'])).rejects.toThrow('Not a folder on this Mac.');
    expect(t.deps.chooseFolder).not.toHaveBeenCalled();
    await t.bridge.forgetFolder('site');
    expect(t.workspaces.list()).toEqual([]);
  });

  it("reads and sets the recall switch, for the default or a folder this Mac has (UA-477)", async () => {
    const setting = { on: true, default: true, override: null };
    const agentData = { recallSetting: jest.fn(() => setting), setRecallSetting: jest.fn((folder: string | null, on: boolean | null) => ({ ...setting, override: on, on: on ?? setting.default, folder })) };
    const t = setup({ agentData: agentData as unknown as SettingsBridgeDeps['agentData'] });
    cleanup = t.cleanup;
    t.workspaces.set('site', '/Users/someone/site');
    expect(await t.bridge.recallSetting()).toEqual(setting);
    expect(agentData.recallSetting).toHaveBeenLastCalledWith(null);
    expect(await t.bridge.recallSetting('/Users/someone/site')).toEqual(setting);
    expect(agentData.recallSetting).toHaveBeenLastCalledWith('/Users/someone/site');
    expect(await t.bridge.setRecallSetting(null, false)).toMatchObject({ on: false, override: false });
    expect(agentData.setRecallSetting).toHaveBeenLastCalledWith(null, false);
    await t.bridge.setRecallSetting('/Users/someone/site', null);
    expect(agentData.setRecallSetting).toHaveBeenLastCalledWith('/Users/someone/site', null);
    await expect(t.bridge.recallSetting('/Users/someone/elsewhere')).rejects.toThrow('Not a folder on this Mac.');
    await expect(t.bridge.setRecallSetting('/Users/someone/site', 'yes')).rejects.toThrow('Not a switch position.');
    await expect(t.bridge.setRecallSetting(['/Users/someone/site'], true)).rejects.toThrow('Not a folder on this Mac.');
  });
});

describe("the bridge's coding models (UA-561)", () => {
  let cleanup = () => undefined as void;
  afterEach(() => cleanup());

  it("gives each coding CLI's models as the Mac lists them, and none in an app that can't read them", async () => {
    const lists = { codex: { models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', family: 'Sol', efforts: ['low'] }] } };
    const t = setup({ codingModels: jest.fn(async () => lists) });
    cleanup = t.cleanup;
    expect(await t.bridge.codingModels()).toEqual(lists);
    const without = setup();
    expect(await without.bridge.codingModels()).toEqual({});
    without.cleanup();
  });
});

describe("the bridge's embedding models (UA-475)", () => {
  let cleanup = () => undefined as void;
  afterEach(() => cleanup());
  const installed = { id: 'granite-embedding-small-english-r2', dims: 384, maxTokens: 8192, documentPrefix: '', queryPrefix: '', pooling: 'cls' as const, dir: '/Applications/Unbiase Code.app/Contents/Resources/models/granite', origin: 'bundled' as const, variant: 'int8', license: 'Apache-2.0', sizeBytes: 0 };
  const offered = { id: 'qwen3-embedding-0.6b', version: '1', name: 'Qwen3 Embedding 0.6B', dims: 1024, maxTokens: 32768, pooling: 'last' as const, license: 'Apache-2.0', documentPrefix: '', queryPrefix: 'Instruct: find\nQuery:', variants: { int8: 'onnx/model_quantized.onnx' }, files: [{ path: 'onnx/model_quantized.onnx', size: 5, sha256: 'a'.repeat(64) }], packageUrl: 'https://bucket.example/signed?sig=secret', bytes: 5, sha256: 'b'.repeat(64) };
  const models = () => ({
    installed: jest.fn(() => [installed]),
    activeId: jest.fn(() => installed.id),
    available: jest.fn(async () => [offered]),
    status: jest.fn(() => [{ id: offered.id, phase: 'downloading' as const, received: 1, total: 5 }]),
    partialBytes: jest.fn(() => 1),
    download: jest.fn(() => new Promise(() => undefined)),
    cancel: jest.fn(() => true),
    remove: jest.fn(async () => undefined),
  });

  it("lists the installed and offered models without folders or links, and starts, cancels and removes downloads", async () => {
    const deps = models();
    const t = setup({ models: deps });
    cleanup = t.cleanup;
    const listing = await t.bridge.models() as { installed: unknown[]; available: unknown[]; downloads: unknown[] };
    expect(listing.installed).toEqual([{ ...installed, dir: undefined, active: true }].map(({ dir: _d, ...rest }) => rest));
    expect(listing.available).toEqual([{ id: offered.id, version: '1', name: offered.name, dims: 1024, maxTokens: 32768, pooling: 'last', license: 'Apache-2.0', documentPrefix: '', queryPrefix: offered.queryPrefix, variants: offered.variants, bytes: 5, partialBytes: 1 }]);
    expect(JSON.stringify(listing)).not.toContain('sig=secret');
    expect(JSON.stringify(listing)).not.toContain('/Applications');
    expect(listing.downloads).toEqual([{ id: offered.id, phase: 'downloading', received: 1, total: 5 }]);
    await t.bridge.downloadModel(offered.id);
    expect(deps.download).toHaveBeenCalledWith(offered.id);
    expect(await t.bridge.cancelModelDownload(offered.id)).toBe(true);
    await t.bridge.removeModel(offered.id);
    expect(deps.remove).toHaveBeenCalledWith(offered.id);
    expect(t.log.mock.calls.map(([event]) => event)).toEqual(expect.arrayContaining(['model download asked', 'model download cancel asked', 'model remove asked']));
    await expect(t.bridge.downloadModel('../x')).rejects.toThrow('Not a model.');
    await expect(t.bridge.removeModel(42)).rejects.toThrow('Not a model.');
  });

  it('without the models dependency, lists none and refuses the actions', async () => {
    const t = setup();
    cleanup = t.cleanup;
    expect(await t.bridge.models()).toEqual({ installed: [], available: [], downloads: [] });
    await expect(t.bridge.downloadModel('qwen3-embedding-0.6b')).rejects.toThrow('Not a model.');
    expect(await t.bridge.cancelModelDownload('qwen3-embedding-0.6b')).toBe(false);
  });

  it("sends a download's state to the main window's page on our site only", () => {
    const state = { id: 'qwen3-embedding-0.6b', phase: 'installed' as const };
    const send = jest.fn();
    const target = (url: string) => ({ isDestroyed: () => false, getURL: () => url, send });
    expect(sendModelDownload(target('https://genflowly.com/settings'), state, ['https://genflowly.com'])).toBe(true);
    expect(send).toHaveBeenCalledWith(MODEL_DOWNLOAD_EVENT, state);
    expect(sendModelDownload(target('https://evil.example/'), state, ['https://genflowly.com'])).toBe(false);
    expect(sendModelDownload(null, state, ['https://genflowly.com'])).toBe(false);
    expect(PRELOAD_MODEL_DOWNLOAD_EVENT).toBe(MODEL_DOWNLOAD_EVENT);
  });
});

describe("the bridge's updates", () => {
  let cleanup = () => undefined as void;
  afterEach(() => cleanup());

  it("answers the updater's state, for a page that loads after an event", async () => {
    const t = setup();
    cleanup = t.cleanup;
    expect(await t.bridge.updateState()).toEqual(AVAILABLE);
  });

  it('passes each of the actions to the updater', async () => {
    const t = setup();
    cleanup = t.cleanup;
    for (const action of UPDATE_ACTIONS) await t.bridge.updateAction(action);
    expect((t.deps.updates.action as jest.Mock).mock.calls).toEqual(UPDATE_ACTIONS.map((action) => [action]));
  });

  it.each([['an action that is not one', 'quit'], ['a different case', 'Update'], ['no action', undefined], ['an object', { action: 'update' }]])(
    'refuses %s before the updater hears of it', async (_label, action) => {
      const t = setup();
      cleanup = t.cleanup;
      await expect(t.bridge.updateAction(action)).rejects.toThrow('Not an update action.');
      expect(t.deps.updates.action).not.toHaveBeenCalled();
    });
});

describe('update events', () => {
  const origins = ['https://genflowly.com', 'https://www.genflowly.com'];
  const target = (url: string, destroyed = false) => {
    const send = jest.fn();
    const contents: UpdateTarget = { isDestroyed: () => destroyed, getURL: () => url, send };
    return { contents, send };
  };

  it("go to the main window's page on our site, on their own channel", () => {
    const page = target('https://genflowly.com/chat/C1');
    expect(sendUpdate(page.contents, AVAILABLE, origins)).toBe(true);
    expect(page.send.mock.calls).toEqual([[UPDATE_EVENT, AVAILABLE]]);
    expect(UPDATE_EVENT).toBe('unbiase:update');
  });

  it('never go to a sign-in page, another site, a page of our own, a window that is gone, or no window', () => {
    for (const url of ['https://auth.genflowly.com/authorize', 'https://evil.example/', 'data:text/html,hello', 'about:blank', '']) {
      const page = target(url);
      expect(sendUpdate(page.contents, AVAILABLE, origins)).toBe(false);
      expect(page.send).not.toHaveBeenCalled();
    }
    const gone = target('https://genflowly.com/', true);
    expect(sendUpdate(gone.contents, AVAILABLE, origins)).toBe(false);
    expect(gone.send).not.toHaveBeenCalled();
    expect(sendUpdate(null, AVAILABLE, origins)).toBe(false);
  });
});

describe('who may call the bridge', () => {
  const main = { id: 'main window' };
  const top = (url: string): BridgeEvent => ({ sender: main, senderFrame: { url, parent: null } });
  const origins = ['https://genflowly.com', 'https://www.genflowly.com'];

  it("answers the main window's top frame on our site", () => {
    expect(fromSettingsPage(top('https://genflowly.com/settings/mac-app/coding'), main, origins)).toBe(true);
    expect(fromSettingsPage(top('https://www.genflowly.com/settings'), main, origins)).toBe(true);
  });

  it('refuses sign-in pages, other sites, local pages, frames, other windows, and a window that is gone', () => {
    expect(fromSettingsPage(top('https://auth.genflowly.com/authorize'), main, origins)).toBe(false);
    expect(fromSettingsPage(top('https://evil.example/settings'), main, origins)).toBe(false);
    expect(fromSettingsPage(top('data:text/html,hello'), main, origins)).toBe(false);
    expect(fromSettingsPage({ sender: main, senderFrame: { url: 'https://genflowly.com/', parent: {} } }, main, origins)).toBe(false);
    expect(fromSettingsPage({ sender: { id: 'run dialog' }, senderFrame: { url: 'https://genflowly.com/', parent: null } }, main, origins)).toBe(false);
    expect(fromSettingsPage({ sender: main, senderFrame: null }, main, origins)).toBe(false);
    expect(fromSettingsPage(top('https://genflowly.com/'), null, origins)).toBe(false);
  });

  it('registers every call, and refuses one from anywhere else before it runs', async () => {
    const listeners = new Map<string, (event: BridgeEvent, ...args: unknown[]) => unknown>();
    const handlers = Object.fromEntries(Object.keys(BRIDGE_CHANNELS).map((call) => [call, jest.fn(async () => 'ran')])) as never;
    registerSettingsBridge({ handle: (channel, listener) => listeners.set(channel, listener) }, handlers, (event) => event.sender === main);
    expect([...listeners.keys()].sort()).toEqual(Object.values(BRIDGE_CHANNELS).sort());
    const forget = listeners.get(BRIDGE_CHANNELS.forgetFolder)!;
    await expect(forget(top('https://genflowly.com/'), 'site')).resolves.toBe('ran');
    expect(() => forget({ sender: {}, senderFrame: null }, 'site')).toThrow('Refused');
    expect((handlers as Record<string, jest.Mock>).forgetFolder).toHaveBeenCalledTimes(1);
    expect((handlers as Record<string, jest.Mock>).forgetFolder).toHaveBeenCalledWith('site');
  });
});

describe("the main window's page", () => {
  it('is sandboxed like every window, with the preload and our origins added', () => {
    const prefs = mainWindowPreferences('/app/dist/main/preload.js', ['https://genflowly.com', 'https://www.genflowly.com']);
    expect(prefs).toEqual({
      ...WEB_PREFERENCES,
      devTools: false,
      preload: '/app/dist/main/preload.js',
      additionalArguments: [`${APP_ORIGINS_SWITCH}https://genflowly.com,https://www.genflowly.com`],
    });
    // DevTools only in an unpackaged app (UA-711).
    expect(mainWindowPreferences('/p.js', [], true).devTools).toBe(true);
  });

  it("uses the preload's own copy of the channels", () => {
    expect(PRELOAD_CHANNELS).toEqual(BRIDGE_CHANNELS);
    expect(PRELOAD_UPDATE_EVENT).toBe(UPDATE_EVENT);
    expect(PRELOAD_NOTICE_EVENT).toBe(NOTICE_EVENT);
    expect(PRELOAD_NOTICE_LISTENING_CHANNEL).toBe(NOTICE_LISTENING_CHANNEL);
    expect(PRELOAD_ORIGINS_SWITCH).toBe(APP_ORIGINS_SWITCH);
  });

  it('a notice for the person reaches the page by its code while it shows our site (UA-633)', () => {
    const send = jest.fn();
    const page: UpdateTarget = { isDestroyed: () => false, getURL: () => 'https://genflowly.com/settings/profile/account', send };
    const notice = { code: 'DEVICE_REVOKED', params: { account: 'Neel K' } };
    expect(sendNotice(page, notice, ['https://genflowly.com'])).toBe(true);
    expect(send).toHaveBeenCalledWith(NOTICE_EVENT, notice);
    expect(sendNotice({ ...page, getURL: () => 'https://elsewhere.example' }, notice, ['https://genflowly.com'])).toBe(false);
    expect(sendNotice(null, notice, ['https://genflowly.com'])).toBe(false);
  });

  it('a page hears notices from when it says so until it stops or another page is there, and nobody else says it for it', () => {
    const began = jest.fn();
    const listening = new NoticeListening(began);
    let say: (event: BridgeEvent, listens: unknown) => void = () => undefined;
    const [ours, another] = [{ sender: 'ours', senderFrame: null }, { sender: 'another', senderFrame: null }] as unknown as BridgeEvent[];
    registerNoticeListening({ on: (channel, listener) => { if (channel === NOTICE_LISTENING_CHANNEL) say = listener; } }, listening, (event) => event === ours);
    say(another, true);
    expect([listening.now, began.mock.calls.length]).toEqual([false, 0]);
    for (const [end, calls] of [[() => say(ours, false), 1], [() => listening.pageLeft(), 2]] as const) {
      say(ours, true);
      expect([listening.now, began.mock.calls.length]).toEqual([true, calls]);
      end();
      expect(listening.now).toBe(false);
    }
    say(ours, 'yes');
    expect(listening.now).toBe(false);
  });

  it('a sign-out answers what keys left this Mac, for the page to say so (UA-636)', async () => {
    const signOut = jest.fn(async () => ({ keysRemoved: 3 }));
    const t = setup({ identity: { current: () => LOCAL, signIn: jest.fn(async () => undefined), signOut: { run: signOut } } });
    try {
      expect(await t.bridge.signOut()).toEqual({ keysRemoved: 3 });
      expect(signOut).toHaveBeenCalled();
    } finally {
      t.cleanup();
    }
  });
});

describe('this Mac (P-UA-41)', () => {
  it("names this Mac as the connectors list does: the runner's id and the host name, and nothing more", async () => {
    const { bridge, cleanup } = setup();
    try {
      expect(await bridge.device('ignored')).toEqual({ id: 'runner-1', name: 'Neel’s MacBook Pro' });
    } finally {
      cleanup();
    }
  });
});

describe('the identity (bridge v3)', () => {
  it('tells the page who the app is, and runs the sign-in and sign-out it asks for, logging the ask', async () => {
    const { bridge, deps, log, cleanup } = setup();
    try {
      expect(await bridge.identity()).toEqual(LOCAL);
      await bridge.signIn();
      await bridge.signOut();
      expect(deps.identity.signIn).toHaveBeenCalledTimes(1);
      expect(deps.identity.signOut.run).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.map(([event]) => event)).toEqual(expect.arrayContaining(['sign-in asked']));
    } finally {
      cleanup();
    }
  });

  it('announces no identity on the live site, whatever the app holds, and the identity itself with the bundled page (UA-446)', () => {
    expect(announcedIdentity(true, LOCAL)).toEqual({ mode: 'none' });
    expect(announcedIdentity(true, { mode: 'signedIn', user: { id: 'c1', name: 'Neel' } })).toEqual({ mode: 'none' });
    expect(announcedIdentity(false, LOCAL)).toBe(LOCAL);
  });

  it('sends the identity only to the main window showing our site', () => {
    const send = jest.fn();
    const target = (url: string) => ({ isDestroyed: () => false, getURL: () => url, send });
    expect(sendIdentity(target('unbiase-app://app/build'), LOCAL, ['unbiase-app://app'])).toBe(true);
    expect(send).toHaveBeenCalledWith(IDENTITY_EVENT, LOCAL);
    expect(sendIdentity(target('https://auth.genflowly.com/u/login'), LOCAL, ['unbiase-app://app'])).toBe(false);
    expect(sendIdentity(null, LOCAL, ['unbiase-app://app'])).toBe(false);
    expect(BRIDGE_VERSION).toBe(3);
  });
});

describe("the coding agents' own connections through the bridge (P-UA-57, UA-943)", () => {
  const main = { id: 'main window' };
  const origins = ['unbiase-app://app'];
  const at = (url: string, sender: unknown = main): BridgeEvent => ({ sender, senderFrame: { url, parent: null } });

  /** A reader that holds one connection and runs no command. */
  const reader: HarnessReader = {
    harness: 'claude-code',
    binary: 'claude',
    ownEnv: [],
    readFiles: () => ({ connections: [{ id: 'claude-code:user:grafana', harness: 'claude-code', name: 'grafana', kind: 'mac', scope: 'user', command: { program: 'docker', args: ['run'] }, envNames: ['GRAFANA_TOKEN'], headerNames: [], status: 'not_checked' }] }),
    status: async (files) => ({ statuses: new Map(files.connections.map((c) => [c.id, 'connected' as const])) }),
  };

  function withConnections() {
    type Kept = { off: boolean; permissions: Record<string, ToolPermission> };
    const changes = new Map<string, Map<string, Kept>>();
    const save = (partition: string, id: string, edit: (kept: Kept) => Kept) => {
      const kept = changes.get(partition) ?? new Map<string, Kept>();
      const next = edit(kept.get(id) ?? { off: false, permissions: {} });
      if (!next.off && !Object.keys(next.permissions).length) kept.delete(id);
      else kept.set(id, next);
      if (kept.size) changes.set(partition, kept);
      else changes.delete(partition);
      return null;
    };
    const service = new AgentConnections({
      readers: [reader],
      locate: async () => ({ file: '/fake/claude', searchPath: '' }),
      env: () => ({}),
      folders: () => [],
      changes: {
        agentConnectionChanges: (partition) => [...(changes.get(partition) ?? new Map<string, Kept>())].map(([connectionId, kept]) => ({ connectionId, ...kept, updatedAt: 'now' })),
        setAgentConnectionOff: (partition, id, off) => save(partition, id, (kept) => ({ ...kept, off })),
        setAgentConnectionPermission: (partition, id, tool, permission) => save(partition, id, (kept) => {
          const permissions = { ...kept.permissions };
          if (permission) permissions[tool] = permission;
          else delete permissions[tool];
          return { ...kept, permissions };
        }),
      },
    });
    let partition = 'local';
    const made = setup({
      agentConnections: {
        list: (refresh) => service.list(partition, { refresh }),
        unbiase: async () => ({ connectors: [{ id: 'mcp_1', label: 'Linear' }] }),
        setOn: (id, on) => service.setOn(partition, id, on),
        setPermission: (id, tool, permission) => service.setPermission(partition, id, tool, permission),
      },
    });
    return { ...made, switchTo: (to: string) => (partition = to), changes };
  }

  it("answers Unbiase's connectors and each installed agent's, every one on by default", async () => {
    const { bridge, cleanup } = withConnections();
    try {
      expect(await bridge.agentConnections()).toEqual({
        unbiase: { connectors: [{ id: 'mcp_1', label: 'Linear' }] },
        harnesses: [{
          harness: 'claude-code', name: 'Claude Code',
          connections: [expect.objectContaining({ id: 'claude-code:user:grafana', holder: 'claude-code', kind: 'mac', status: 'connected', on: true, permissions: {}, envNames: ['GRAFANA_TOKEN'] })],
        }],
      });
    } finally {
      cleanup();
    }
  });

  it("turns one off and on again in the partition of whoever the app is, another account's list untouched", async () => {
    const { bridge, cleanup, switchTo, log } = withConnections();
    try {
      expect(await bridge.setAgentConnectionOn('claude-code:user:grafana', false)).toEqual({ id: 'claude-code:user:grafana', on: false });
      expect(log).toHaveBeenCalledWith('agent connection set', { connection: 'claude-code:user:grafana', on: false });
      const listed = await bridge.agentConnections() as { harnesses: { connections: { on: boolean }[] }[] };
      expect(listed.harnesses[0].connections[0].on).toBe(false);
      switchTo('cus_other');
      const other = await bridge.agentConnections() as { harnesses: { connections: { on: boolean }[] }[] };
      expect(other.harnesses[0].connections[0].on).toBe(true);
      switchTo('local');
      await bridge.setAgentConnectionOn('claude-code:user:grafana', true);
      expect((await bridge.agentConnections() as { harnesses: { connections: { on: boolean }[] }[] }).harnesses[0].connections[0].on).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('refuses a connection the agents do not hold, and anything but a boolean', async () => {
    const { bridge, cleanup, changes } = withConnections();
    try {
      for (const id of ['claude-code:user:other', 'docker run --rm evil', '../../etc', 7, undefined]) {
        await expect(bridge.setAgentConnectionOn(id, false)).rejects.toThrow('Not a connection of a coding agent on this Mac.');
      }
      await expect(bridge.setAgentConnectionOn('claude-code:user:grafana', 'no')).rejects.toThrow('Say on or off.');
      expect(changes.size).toBe(0);
    } finally {
      cleanup();
    }
  });

  it("keeps one tool's permission in the partition of whoever the app is, and takes it back with null", async () => {
    type Listed = { harnesses: { connections: { permissions: Record<string, string> }[] }[] };
    const { bridge, cleanup, switchTo, log } = withConnections();
    try {
      expect(await bridge.setAgentConnectionPermission('claude-code:user:grafana', 'search_dashboards', 'off'))
        .toEqual({ id: 'claude-code:user:grafana', tool: 'search_dashboards', permission: 'off' });
      expect(log).toHaveBeenCalledWith('agent connection tool set', { connection: 'claude-code:user:grafana', tool: 'search_dashboards', permission: 'off' });
      expect((await bridge.agentConnections() as Listed).harnesses[0].connections[0].permissions).toEqual({ search_dashboards: 'off' });
      switchTo('cus_other');
      expect((await bridge.agentConnections() as Listed).harnesses[0].connections[0].permissions).toEqual({});
      switchTo('local');
      await bridge.setAgentConnectionPermission('claude-code:user:grafana', 'search_dashboards', null);
      expect((await bridge.agentConnections() as Listed).harnesses[0].connections[0].permissions).toEqual({});
    } finally {
      cleanup();
    }
  });

  it('refuses a permission for a connection the agents do not hold, a tool name MCP does not allow, and any other permission', async () => {
    const { bridge, cleanup, changes } = withConnections();
    try {
      await expect(bridge.setAgentConnectionPermission('claude-code:user:other', 'search', 'allow')).rejects.toThrow('Not a connection of a coding agent on this Mac.');
      for (const tool of ['', 'rm -rf /', '../../etc/passwd', 'a'.repeat(129), 7, undefined]) {
        await expect(bridge.setAgentConnectionPermission('claude-code:user:grafana', tool, 'allow')).rejects.toThrow('Not a tool name.');
      }
      for (const permission of ['always', 'ALLOW', true, undefined, 1]) {
        await expect(bridge.setAgentConnectionPermission('claude-code:user:grafana', 'search', permission)).rejects.toThrow('Say allow, ask or off.');
      }
      expect(changes.size).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('answers nothing without the readers wired, and refuses a change', async () => {
    const { bridge, cleanup } = setup();
    try {
      expect(await bridge.agentConnections()).toEqual({ unbiase: { connectors: [] }, harnesses: [] });
      await expect(bridge.setAgentConnectionOn('claude-code:user:grafana', false)).rejects.toThrow('Not a connection');
      await expect(bridge.setAgentConnectionPermission('claude-code:user:grafana', 'search', 'ask')).rejects.toThrow('Not a connection');
    } finally {
      cleanup();
    }
  });

  it("is answered on the Settings pages of our own origin only: another origin, another page of ours, a frame or another window is refused", () => {
    for (const call of ['agentConnections', 'setAgentConnectionOn', 'setAgentConnectionPermission'] as const) {
      expect(bridgeCallAllowed(at('unbiase-app://app/settings/connectors/connectors'), call, main, origins)).toBe(true);
      expect(bridgeCallAllowed(at('https://evil.example/settings/connectors/connectors'), call, main, origins)).toBe(false);
      expect(bridgeCallAllowed(at('unbiase-app://app/chat/123'), call, main, origins)).toBe(false);
      expect(bridgeCallAllowed(at('unbiase-app://app/settings/connectors', { id: 'run dialog' }), call, main, origins)).toBe(false);
      expect(bridgeCallAllowed({ sender: main, senderFrame: { url: 'unbiase-app://app/settings', parent: {} } }, call, main, origins)).toBe(false);
    }
  });

  it('refuses a call from another origin before the handler runs', async () => {
    const listeners = new Map<string, (event: BridgeEvent, ...args: unknown[]) => unknown>();
    const handlers = Object.fromEntries(Object.keys(BRIDGE_CHANNELS).map((call) => [call, jest.fn(async () => 'ran')])) as never;
    registerSettingsBridge({ handle: (channel, listener) => listeners.set(channel, listener) }, handlers, (event, call) => bridgeCallAllowed(event, call, main, origins));
    const set = listeners.get(BRIDGE_CHANNELS.setAgentConnectionOn)!;
    expect(() => set(at('https://evil.example/settings'), 'claude-code:user:grafana', false)).toThrow('Refused');
    await expect(set(at('unbiase-app://app/settings/connectors/connectors'), 'claude-code:user:grafana', false)).resolves.toBe('ran');
    expect((handlers as Record<string, jest.Mock>).setAgentConnectionOn).toHaveBeenCalledTimes(1);
    const permission = listeners.get(BRIDGE_CHANNELS.setAgentConnectionPermission)!;
    expect(() => permission(at('https://evil.example/settings'), 'claude-code:user:grafana', 'search', 'allow')).toThrow('Refused');
    expect((handlers as Record<string, jest.Mock>).setAgentConnectionPermission).not.toHaveBeenCalled();
  });
});
