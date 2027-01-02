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
  localServerApprovals: 'unbiase:local-server-approvals',
  forgetLocalServerApproval: 'unbiase:forget-local-server-approval',
  connectorAddressApprovals: 'unbiase:connector-address-approvals',
  forgetConnectorAddressApproval: 'unbiase:forget-connector-address-approval',
  oldConnectorKeys: 'unbiase:old-connector-keys',
  removeOldConnectorKeys: 'unbiase:remove-old-connector-keys',
  agentDenials: 'unbiase:agent-denials',
  askAgain: 'unbiase:ask-again',
  folders: 'unbiase:folders',
  changeFolder: 'unbiase:change-folder',
  forgetFolder: 'unbiase:forget-folder',
  chooseFolder: 'unbiase:choose-folder',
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
  recallSetting: 'unbiase:recall-setting',
  setRecallSetting: 'unbiase:set-recall-setting',
  models: 'unbiase:models',
  downloadModel: 'unbiase:download-model',
  cancelModelDownload: 'unbiase:cancel-model-download',
  removeModel: 'unbiase:remove-model',
  continueInBuild: 'unbiase:continue-in-build',
  takeHandoff: 'unbiase:take-handoff',
  updateState: 'unbiase:update-state',
  updateAction: 'unbiase:update-action',
  identity: 'unbiase:identity',
  signIn: 'unbiase:sign-in',
  signOut: 'unbiase:sign-out',
  syncStatus: 'unbiase:sync-status',
  syncNow: 'unbiase:sync-now',
  offerAttach: 'unbiase:offer-attach',
  attachLocalData: 'unbiase:attach-local-data',
  dismissAttachOffer: 'unbiase:dismiss-attach-offer',
  removeAccountData: 'unbiase:remove-account-data',
  partitions: 'unbiase:partitions',
  searchStatus: 'unbiase:search-status',
  indexNow: 'unbiase:index-now',
  pauseIndexing: 'unbiase:pause-indexing',
  resumeIndexing: 'unbiase:resume-indexing',
  setActiveModel: 'unbiase:set-active-model',
  getEmbeddingSetting: 'unbiase:get-embedding-setting',
  setEmbeddingSetting: 'unbiase:set-embedding-setting',
  codingModels: 'unbiase:coding-models',
  device: 'unbiase:device',
  engineState: 'unbiase:engine-state',
  exportDiagnostics: 'unbiase:export-diagnostics',
  retryEngine: 'unbiase:retry-engine',
  connectivity: 'unbiase:connectivity',
  crashReports: 'unbiase:crash-reports',
  setCrashReports: 'unbiase:set-crash-reports',
  sendCrashReport: 'unbiase:send-crash-report',
  agentConnections: 'unbiase:agent-connections',
  setAgentConnectionOn: 'unbiase:set-agent-connection-on',
  setAgentConnectionPermission: 'unbiase:set-agent-connection-permission',
} as const;
export const PRELOAD_VERSION = 3;
export const PRELOAD_UPDATE_EVENT = 'unbiase:update';
export const PRELOAD_IDENTITY_EVENT = 'unbiase:identity-change';
export const PRELOAD_SYNC_STATUS_EVENT = 'unbiase:sync-status-change';
export const PRELOAD_ATTACH_OFFER_EVENT = 'unbiase:attach-offer';
export const PRELOAD_NOTICE_EVENT = 'unbiase:notice';
export const PRELOAD_NOTICE_LISTENING_CHANNEL = 'unbiase:notice-listening';
export const PRELOAD_SEARCH_STATUS_EVENT = 'unbiase:search-status-change';
export const PRELOAD_MODEL_DOWNLOAD_EVENT = 'unbiase:model-download';
export const PRELOAD_ENGINE_EVENT = 'unbiase:engine-change';
export const PRELOAD_CONNECTIVITY_EVENT = 'unbiase:connectivity-change';
export const PRELOAD_ORIGINS_SWITCH = '--unbiase-app-origins=';

/** Our site's origins, as the main process passed them; other pages get no bridge. */
export function appOrigins(argv: readonly string[]): string[] {
  const value = argv.find((arg) => arg.startsWith(PRELOAD_ORIGINS_SWITCH));
  return value ? value.slice(PRELOAD_ORIGINS_SWITCH.length).split(',').filter(Boolean) : [];
}

/** A subscription to one of the main process's events: the handler gets the value, never the IPC event. Returns the unsubscribe. */
function subscription(name: string, channel: string) {
  return (handler: unknown) => {
    if (typeof handler !== 'function') throw new TypeError(`${name} takes a function.`);
    const listener = (_event: unknown, value: unknown) => (handler as (value: unknown) => void)(value);
    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.removeListener(channel, listener);
    };
  };
}

/** `onNotice`, which also says to the main process whether anything listens: a notice sent before that is lost. */
function noticeSubscription(handler: unknown): () => void {
  const said = () => ipcRenderer.send(PRELOAD_NOTICE_LISTENING_CHANNEL, ipcRenderer.listenerCount(PRELOAD_NOTICE_EVENT) > 0);
  const stop = subscription('onNotice', PRELOAD_NOTICE_EVENT)(handler);
  said();
  return () => {
    stop();
    said();
  };
}

export function exposeBridge(): void {
  if (!appOrigins(process.argv).includes(window.location.origin)) return;
  const call = (channel: string) => (...args: unknown[]) => ipcRenderer.invoke(channel, ...args);
  contextBridge.exposeInMainWorld('unbiaseCode', {
    version: PRELOAD_VERSION,
    ...Object.fromEntries((Object.keys(PRELOAD_CHANNELS) as (keyof typeof PRELOAD_CHANNELS)[]).map((name) => [name, call(PRELOAD_CHANNELS[name])])),
    onUpdate: subscription('onUpdate', PRELOAD_UPDATE_EVENT),
    onIdentityChange: subscription('onIdentityChange', PRELOAD_IDENTITY_EVENT),
    onSyncStatus: subscription('onSyncStatus', PRELOAD_SYNC_STATUS_EVENT),
    onAttachOffer: subscription('onAttachOffer', PRELOAD_ATTACH_OFFER_EVENT),
    onNotice: noticeSubscription,
    onSearchStatus: subscription('onSearchStatus', PRELOAD_SEARCH_STATUS_EVENT),
    onModelDownload: subscription('onModelDownload', PRELOAD_MODEL_DOWNLOAD_EVENT),
    onEngine: subscription('onEngine', PRELOAD_ENGINE_EVENT),
    onConnectivity: subscription('onConnectivity', PRELOAD_CONNECTIVITY_EVENT),
  });
}

if (process.type === 'renderer') exposeBridge();
