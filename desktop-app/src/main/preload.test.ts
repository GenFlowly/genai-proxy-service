const exposed: Record<string, unknown> = {};
const invoke = jest.fn(async (...args: unknown[]) => args);

jest.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, api: unknown) => { exposed[key] = api; } },
  ipcRenderer: { invoke: (...args: unknown[]) => invoke(...args) },
}));

import { appOrigins, exposeBridge, PRELOAD_CHANNELS, PRELOAD_ORIGINS_SWITCH } from './preload';

type Bridge = { version: number } & Record<keyof typeof PRELOAD_CHANNELS, (...args: unknown[]) => Promise<unknown>>;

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
    expect(bridge.version).toBe(1);
    expect(Object.keys(bridge).filter((key) => key !== 'version').sort()).toEqual(Object.keys(PRELOAD_CHANNELS).sort());
    for (const call of Object.keys(PRELOAD_CHANNELS) as (keyof typeof PRELOAD_CHANNELS)[]) {
      await bridge[call]('lms_1', 'GITHUB_TOKEN');
      expect(invoke).toHaveBeenLastCalledWith(PRELOAD_CHANNELS[call], 'lms_1', 'GITHUB_TOKEN');
    }
  });

  it('gives any other page nothing', () => {
    expect(onPage('https://auth.genflowly.com')).toBeUndefined();
    expect(onPage('null')).toBeUndefined();
    expect(onPage('https://genflowly.com', ['electron'])).toBeUndefined();
  });
});
