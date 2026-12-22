import { contextBridge, ipcRenderer } from 'electron';

/*
 * The main window's preload: window.unbiaseCode, for our site's Settings page. It runs sandboxed,
 * where it may load only electron, so the channels are kept here as well as in bridge.ts.
 */
export const PRELOAD_CHANNELS = {
  localSecrets: 'unbiase:local-secrets',
  setLocalSecret: 'unbiase:set-local-secret',
  forgetLocalSecret: 'unbiase:forget-local-secret',
  testLocalServer: 'unbiase:test-local-server',
  folders: 'unbiase:folders',
  changeFolder: 'unbiase:change-folder',
  forgetFolder: 'unbiase:forget-folder',
} as const;
export const PRELOAD_ORIGINS_SWITCH = '--unbiase-app-origins=';

/** Our site's origins, as the main process passed them; other pages get no bridge. */
export function appOrigins(argv: readonly string[]): string[] {
  const value = argv.find((arg) => arg.startsWith(PRELOAD_ORIGINS_SWITCH));
  return value ? value.slice(PRELOAD_ORIGINS_SWITCH.length).split(',').filter(Boolean) : [];
}

export function exposeBridge(): void {
  if (!appOrigins(process.argv).includes(window.location.origin)) return;
  const call = (channel: string) => (...args: unknown[]) => ipcRenderer.invoke(channel, ...args);
  contextBridge.exposeInMainWorld('unbiaseCode', {
    version: 1,
    localSecrets: call(PRELOAD_CHANNELS.localSecrets),
    setLocalSecret: call(PRELOAD_CHANNELS.setLocalSecret),
    forgetLocalSecret: call(PRELOAD_CHANNELS.forgetLocalSecret),
    testLocalServer: call(PRELOAD_CHANNELS.testLocalServer),
    folders: call(PRELOAD_CHANNELS.folders),
    changeFolder: call(PRELOAD_CHANNELS.changeFolder),
    forgetFolder: call(PRELOAD_CHANNELS.forgetFolder),
  });
}

if (process.type === 'renderer') exposeBridge();
