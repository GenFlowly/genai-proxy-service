import type { SearchStatus } from '../engine/search';
import { BRIDGE_CHANNELS, SEARCH_STATUS_EVENT, sendSearchStatus, settingsBridge, SettingsBridgeDeps } from './bridge';
import { PRELOAD_CHANNELS, PRELOAD_SEARCH_STATUS_EVENT } from './preload';

const STATUS: SearchStatus = {
  phase: 'embedding',
  pausedBy: [],
  chunks: { indexed: 40, total: 100, byKind: { turn: { indexed: 30, total: 80 }, message: { indexed: 10, total: 15 }, note: { indexed: 0, total: 5 } } },
  model: { id: 'granite-embedding-small-english-r2', dims: 384, sizeBytes: 54_000_000, origin: 'bundled', active: true, ready: true },
  models: [{ id: 'granite-embedding-small-english-r2', dims: 384, sizeBytes: 54_000_000, origin: 'bundled', active: true }],
  progress: { done: 40, total: 100, ratePerMinute: 400, etaSeconds: 9 },
  lastIndexedAt: null,
  lastError: null,
  semantic: 'ready',
};

function setup() {
  const log = jest.fn();
  let pending: Promise<void> = Promise.resolve();
  const search = {
    status: jest.fn(() => STATUS),
    indexNow: jest.fn(() => pending),
    pause: jest.fn(),
    resume: jest.fn(),
    setActiveModel: jest.fn((id: string) => {
      if (id !== 'granite-embedding-small-english-r2') throw new Error(`No embedding model "${id}" is installed.`);
      return STATUS;
    }),
    embeddingSetting: jest.fn(async () => ({ useAccountKey: false, hasKey: true })),
    setEmbeddingSetting: jest.fn(async (useAccountKey: boolean) => ({ useAccountKey, hasKey: true })),
  };
  const deps = { search, log } as unknown as SettingsBridgeDeps;
  return { bridge: settingsBridge(deps), search, log, fail: () => (pending = Promise.reject(new Error('busy'))) };
}

describe('the search calls of the bridge (UA-472)', () => {
  it('answers the status, starts a pass without waiting for it, and pauses and resumes as the person', async () => {
    const { bridge, search, log } = setup();
    expect(await bridge.searchStatus()).toEqual(STATUS);
    await bridge.indexNow();
    expect(search.indexNow).toHaveBeenCalledTimes(1);
    expect(await bridge.pauseIndexing()).toEqual(STATUS);
    expect(search.pause).toHaveBeenCalledWith('user');
    expect(await bridge.resumeIndexing()).toEqual(STATUS);
    expect(search.resume).toHaveBeenCalledWith('user');
    expect(log.mock.calls.map(([event]) => event)).toEqual(['index now asked']);
  });

  it('refuses every call until the app wires a search service', async () => {
    const bridge = settingsBridge({ log: jest.fn() } as unknown as SettingsBridgeDeps);
    for (const call of [bridge.searchStatus, bridge.indexNow, bridge.pauseIndexing, bridge.resumeIndexing, bridge.getEmbeddingSetting]) await expect(call()).rejects.toThrow('Search is not available in this Mac app.');
    await expect(bridge.setActiveModel('x')).rejects.toThrow('Search is not available in this Mac app.');
  });

  it('a pass that fails never fails the Index now call', async () => {
    const { bridge, fail } = setup();
    fail();
    await expect(bridge.indexNow()).resolves.toBeUndefined();
  });

  it('switches the model by a checked id and refuses one that is not a model', async () => {
    const { bridge, search, log } = setup();
    expect(await bridge.setActiveModel('granite-embedding-small-english-r2')).toEqual(STATUS);
    expect(log).toHaveBeenCalledWith('search model asked', { model: 'granite-embedding-small-english-r2' });
    await expect(bridge.setActiveModel(7)).rejects.toThrow('Not a model.');
    await expect(bridge.setActiveModel('../evil')).rejects.toThrow('Not a model.');
    await expect(bridge.setActiveModel('nope')).rejects.toThrow('No embedding model "nope" is installed.');
    expect(search.setActiveModel).toHaveBeenCalledTimes(2);
  });

  it("reads and sets the account's embedding switch, with on or off alone: which account it is of never comes from the page", async () => {
    const { bridge, search } = setup();
    expect(await bridge.getEmbeddingSetting()).toEqual({ useAccountKey: false, hasKey: true });
    expect(await bridge.setEmbeddingSetting(true, 'someone-else')).toEqual({ useAccountKey: true, hasKey: true });
    expect(search.setEmbeddingSetting).toHaveBeenCalledWith(true);
    for (const wrong of ['true', 1, { useAccountKey: true }, undefined]) await expect(bridge.setEmbeddingSetting(wrong)).rejects.toThrow('Say on or off.');
    expect(search.setEmbeddingSetting).toHaveBeenCalledTimes(1);
  });

  it('sends the status only to the main window showing our site, on the channel the preload subscribes to', () => {
    const send = jest.fn();
    const target = (url: string) => ({ isDestroyed: () => false, getURL: () => url, send });
    expect(sendSearchStatus(target('unbiase-app://app/settings/mac-app/search'), STATUS, ['unbiase-app://app'])).toBe(true);
    expect(send).toHaveBeenCalledWith(SEARCH_STATUS_EVENT, STATUS);
    expect(sendSearchStatus(target('https://evil.example/'), STATUS, ['unbiase-app://app'])).toBe(false);
    expect(sendSearchStatus(null, STATUS, ['unbiase-app://app'])).toBe(false);
    expect(SEARCH_STATUS_EVENT).toBe(PRELOAD_SEARCH_STATUS_EVENT);
    for (const call of ['searchStatus', 'indexNow', 'pauseIndexing', 'resumeIndexing', 'setActiveModel', 'getEmbeddingSetting', 'setEmbeddingSetting'] as const) expect(PRELOAD_CHANNELS[call]).toBe(BRIDGE_CHANNELS[call]);
  });
});
