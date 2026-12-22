import { contextBridge, ipcRenderer } from 'electron';

/*
 * The main window's preload: window.unbiaseCode, for our site's Settings page and update toast. It
 * runs sandboxed, where it may load only electron, so the channels are kept here as well as in
 * bridge.ts.
 */
export const PRELOAD_CHANNELS = {
  localSecrets: 'unbiase:local-secrets',
  setLocalSecret: 'unbiase:set-local-secret',
  forgetLocalSecret: 'unbiase:forget-local-secret',
  testLocalServer: 'unbiase:test-local-server',
  folders: 'unbiase:folders',
  changeFolder: 'unbiase:change-folder',
  forgetFolder: 'unbiase:forget-folder',
  agentDataSources: 'unbiase:agent-data-sources',
  importAgentData: 'unbiase:import-agent-data',
  cancelImport: 'unbiase:cancel-import',
  importStatus: 'unbiase:import-status',
  agentDataSummary: 'unbiase:agent-data-summary',
  importedConversations: 'unbiase:imported-conversations',
  importedConversation: 'unbiase:imported-conversation',
  mcpProposals: 'unbiase:mcp-proposals',
  folderNotes: 'unbiase:folder-notes',
  deleteNote: 'unbiase:delete-note',
  revealAgentData: 'unbiase:reveal-agent-data',
  removeImported: 'unbiase:remove-imported',
  planRemoveOriginals: 'unbiase:plan-remove-originals',
  removeOriginals: 'unbiase:remove-originals',
  adoptProposalSecrets: 'unbiase:adopt-proposal-secrets',
  terminalSwitch: 'unbiase:terminal-switch',
  setTerminalSwitch: 'unbiase:set-terminal-switch',
  addTerminalSwitchToShell: 'unbiase:add-terminal-switch-to-shell',
  removeTerminalSwitchFromShell: 'unbiase:remove-terminal-switch-from-shell',
  agentDataVersion: 'unbiase:agent-data-version',
  reviewRuns: 'unbiase:review-runs',
  setReviewRuns: 'unbiase:set-review-runs',
  continueInBuild: 'unbiase:continue-in-build',
  takeHandoff: 'unbiase:take-handoff',
  updateState: 'unbiase:update-state',
  updateAction: 'unbiase:update-action',
} as const;
export const PRELOAD_VERSION = 2;
export const PRELOAD_UPDATE_EVENT = 'unbiase:update';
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
    version: PRELOAD_VERSION,
    ...Object.fromEntries((Object.keys(PRELOAD_CHANNELS) as (keyof typeof PRELOAD_CHANNELS)[]).map((name) => [name, call(PRELOAD_CHANNELS[name])])),
    // The handler gets the updater's state on each change, never the IPC event. Returns the unsubscribe.
    onUpdate: (handler: unknown) => {
      if (typeof handler !== 'function') throw new TypeError('onUpdate takes a function.');
      const listener = (_event: unknown, state: unknown) => (handler as (state: unknown) => void)(state);
      ipcRenderer.on(PRELOAD_UPDATE_EVENT, listener);
      return () => {
        ipcRenderer.removeListener(PRELOAD_UPDATE_EVENT, listener);
      };
    },
  });
}

if (process.type === 'renderer') exposeBridge();
