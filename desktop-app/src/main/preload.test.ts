import { EventEmitter } from 'events';

const exposed: Record<string, unknown> = {};
const invoke = jest.fn(async (...args: unknown[]) => args);
const events = new EventEmitter();

jest.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, api: unknown) => { exposed[key] = api; } },
  ipcRenderer: {
    invoke: (...args: unknown[]) => invoke(...args),
    on: (channel: string, listener: (...args: unknown[]) => void) => events.on(channel, listener),
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => events.removeListener(channel, listener),
  },
}));

import { appOrigins, exposeBridge, PRELOAD_CHANNELS, PRELOAD_ORIGINS_SWITCH, PRELOAD_UPDATE_EVENT } from './preload';

type Bridge = { version: number; onUpdate(handler: unknown): () => void } & Record<keyof typeof PRELOAD_CHANNELS, (...args: unknown[]) => Promise<unknown>>;

function onPage(origin: string, argv = ['electron', `${PRELOAD_ORIGINS_SWITCH}https://genflowly.com,https://www.genflowly.com`]) {
  Object.assign(globalThis, { window: { location: { origin } } });
  const realArgv = process.argv;
  process.argv = argv;
  try {
    exposeBridge();
  } finally {
    process.argv = realArgv;
  }
  return exposed.unbiaseCode as Bridge | undefined;
}

describe('the preload', () => {
  beforeEach(() => {
    delete exposed.unbiaseCode;
    invoke.mockClear();
  });
  afterAll(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('reads our origins from the switch the main process passed', () => {
    expect(appOrigins(['x', `${PRELOAD_ORIGINS_SWITCH}http://localhost:3500`])).toEqual(['http://localhost:3500']);
    expect(appOrigins(['x'])).toEqual([]);
  });

  it('gives our site the bridge, each call going to its own channel with its arguments', async () => {
    const bridge = onPage('https://genflowly.com')!;
    expect(bridge.version).toBe(2);
    expect(Object.keys(bridge).filter((key) => key !== 'version' && key !== 'onUpdate').sort()).toEqual(Object.keys(PRELOAD_CHANNELS).sort());
    for (const call of Object.keys(PRELOAD_CHANNELS) as (keyof typeof PRELOAD_CHANNELS)[]) {
      await bridge[call]('lms_1', 'GITHUB_TOKEN');
      expect(invoke).toHaveBeenLastCalledWith(PRELOAD_CHANNELS[call], 'lms_1', 'GITHUB_TOKEN');
    }
  });

  it("passes the updater's state to each handler, never the IPC event, until it unsubscribes", () => {
    const bridge = onPage('https://genflowly.com')!;
    const first = jest.fn();
    const second = jest.fn();
    const stopFirst = bridge.onUpdate(first);
    bridge.onUpdate(second);
    const sender = { send: jest.fn() };
    events.emit(PRELOAD_UPDATE_EVENT, { sender }, { kind: 'available', version: '0.2.0' });
    expect(first.mock.calls).toEqual([[{ kind: 'available', version: '0.2.0' }]]);
    expect(second.mock.calls).toEqual([[{ kind: 'available', version: '0.2.0' }]]);
    stopFirst();
    stopFirst();
    events.emit(PRELOAD_UPDATE_EVENT, { sender }, { kind: 'downloading', version: '0.2.0' });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
    events.removeAllListeners();
  });

  it('refuses a handler that is not a function', () => {
    const bridge = onPage('https://genflowly.com')!;
    expect(() => bridge.onUpdate('alert(1)')).toThrow('onUpdate takes a function.');
    expect(events.listenerCount(PRELOAD_UPDATE_EVENT)).toBe(0);
  });

  it('gives any other page nothing', () => {
    expect(onPage('https://auth.genflowly.com')).toBeUndefined();
    expect(onPage('null')).toBeUndefined();
    expect(onPage('https://genflowly.com', ['electron'])).toBeUndefined();
  });
});
