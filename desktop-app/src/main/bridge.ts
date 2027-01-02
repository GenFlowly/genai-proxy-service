import type { WebPreferences } from 'electron';
import type { CliModels } from '../adapters/models';
import type { HarnessListing, ToolPermission } from '../agentConnections/types';
import path from 'path';
import { ConversationVendor, isConversationVendor, isVendor, Vendor, VENDOR_NAMES } from '../agent-data/model';
import type { Device } from '../connectors/device';
import type { EngineState } from '../engine/supervisor';
import type { HostIdentity } from '../facade/types';
import type { AgentDataService } from '../agent-data/service';
import type { LogFields } from '../runner/log';
import type { LocalServer } from '../runner/mcpServers';
import type { ListedAddress } from '../runner/mcp-bridge/addressApproval';
import type { ListedApproval } from '../runner/mcp-bridge/localApproval';
import type { TestOutcome } from '../runner/mcp-bridge/localServer';
import type { SecretNames } from '../runner/secrets';
import type { Workspaces } from '../runner/workspaces';
import type { EmbeddingSetting, PauseReason, SearchStatus } from '../engine/search';
import type { ModelDownloadState, ModelPackage } from '../models/modelDownloader';
import type { InstalledModel } from '../models/types';
import type { AttachOffer, PartitionInfo, SyncStatus } from '../sync/syncEngine';
import type { ConfirmRequest } from './jobDialogs';
import { named } from './page';
import { isAllowedUrl, WEB_PREFERENCES } from './security';
import { allNamed, type AskedSignOut, type KeyLeaving, NOT_CONFIRMED, theKeys, toTypeAgain } from './signOut';
import { isUpdateAction, Updater, UpdateState } from './updater';
import type { ConnectivityState } from './connectivity';

/**
 * The channels of window.unbiaseCode, the bridge our site's pages get in the main window: Settings
 * for what lives on this Mac, and the update toast. preload.ts can't import this file (a sandboxed
 * preload loads no files of ours), so it keeps a copy that a test holds equal.
 */
export const BRIDGE_CHANNELS = {
  localSecrets: 'unbiase:local-secrets',
  setLocalSecret: 'unbiase:set-local-secret',
  forgetLocalSecret: 'unbiase:forget-local-secret',
  testLocalServer: 'unbiase:test-local-server',
  localServerApprovals: 'unbiase:local-server-approvals',
  forgetLocalServerApproval: 'unbiase:forget-local-server-approval',
  connectorAddressApprovals: 'unbiase:connector-address-approvals',
  agentDenials: 'unbiase:agent-denials',
  askAgain: 'unbiase:ask-again',
  forgetConnectorAddressApproval: 'unbiase:forget-connector-address-approval',
  oldConnectorKeys: 'unbiase:old-connector-keys',
  removeOldConnectorKeys: 'unbiase:remove-old-connector-keys',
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

/** An envelope the page sends is a few kilobytes; anything larger is dropped unread. */
const MAX_CRASH_REPORT_CHARS = 1_000_000;

/** The bridge's version, as the page reads it: 2 since the agent data calls, 3 since the identity (UA-446); the sync, search and device calls are feature-detected within 3. */
export const BRIDGE_VERSION = 3;

/** The channel the updater's state goes out on, main to page (onUpdate). */
export const UPDATE_EVENT = 'unbiase:update';

/** The channel the identity goes out on, main to page (onIdentityChange). */
export const IDENTITY_EVENT = 'unbiase:identity-change';

/** No host identity: what the page hears on the live site, so it signs in with its own Auth0 (UA-446). */
export const NO_IDENTITY: HostIdentity = { mode: 'none' };

/**
 * Who the bridge says the app is: nobody on the live site, whatever the identity service holds,
 * since a page there has its own session and would otherwise send the host's marker token to the
 * real API; else the identity as it is.
 */
export function announcedIdentity(liveSite: boolean, identity: HostIdentity): HostIdentity {
  return liveSite ? NO_IDENTITY : identity;
}

/** The channel the sync status goes out on, main to page (onSyncStatus). */
export const SYNC_STATUS_EVENT = 'unbiase:sync-status-change';

/** The channel the attach offer goes out on after a sign-in, main to page (onAttachOffer). */
export const ATTACH_OFFER_EVENT = 'unbiase:attach-offer';

/** The channel a notice for the person goes out on, main to page (onNotice): a message code the page translates (UA-633). */
export const NOTICE_EVENT = 'unbiase:notice';

/** The channel the page's bridge says on, page to main, whether anything on the page hears the notices: one that still loads doesn't. */
export const NOTICE_LISTENING_CHANNEL = 'unbiase:notice-listening';

/** Something the app has to tell the person, by a server message code (`serverMessages.<code>` in the page) and its params. */
export interface HostNotice {
  code: string;
  params?: Record<string, string>;
}

/** The channel the local search index's status goes out on, main to page (onSearchStatus, UA-472). */
export const SEARCH_STATUS_EVENT = 'unbiase:search-status-change';
/** The channel the engine sidecar's state goes out on, main to page (onEngine, UA-605). */
export const ENGINE_EVENT = 'unbiase:engine-change';
/** The channel this Mac's connectivity goes out on, main to page (onConnectivity, UA-625). */
export const CONNECTIVITY_EVENT = 'unbiase:connectivity-change';
/** The channel a model download's progress goes out on, main to page (onModelDownload). */
export const MODEL_DOWNLOAD_EVENT = 'unbiase:model-download';

/** The switch that tells the preload which origins are our site; the bridge is there only on them. */
export const APP_ORIGINS_SWITCH = '--unbiase-app-origins=';

export type BridgeCall = keyof typeof BRIDGE_CHANNELS;

/**
 * The main window's page: sandboxed like every other, plus the preload that gives our site the
 * bridge. DevTools only with `devTools` (an unpackaged app, UA-711).
 */
export function mainWindowPreferences(preload: string, appOrigins: readonly string[], devTools = false): WebPreferences {
  return { ...WEB_PREFERENCES, devTools, preload, additionalArguments: [`${APP_ORIGINS_SWITCH}${appOrigins.join(',')}`] };
}

/** The sync as the page's bridge calls it. */
export interface SyncBridge {
  status(): SyncStatus;
  syncNow(): Promise<SyncStatus>;
  offerAttach(): Promise<void>;
  attachLocalData(): Promise<{ rows: number }>;
  dismissAttachOffer(): void;
  /** `later`: what the engine keeps of it goes only at the engine's next start. */
  removeAccountData(accountId: string): Promise<{ later: boolean } | void>;
  /** Waits until what was removed can't be read in the engine's file any more, for a while at most. */
  erased?(): Promise<void>;
  partitions(withinMs?: number): PartitionInfo[] | Promise<PartitionInfo[]>;
}

/** A local server or a connector no agent may use until then, since the person chose Deny for one. */
export interface AgentDenial {
  kind: 'local' | 'mcp' | 'openapi';
  id: string;
  until: Date;
}

export interface SettingsBridgeDeps {
  /** The account's local servers, from our app. */
  localServers(): Promise<LocalServer[]>;
  /** Which of a local server's secrets are kept, and the dialog's answers: the bridge never reads a value (UA-463). */
  secrets: SecretNames;
  /** The Mac app's own window for typing a secret; null when the person cancels. */
  askSecret(request: { server: string; name: string }): Promise<string | null>;
  /**
   * The Mac app's own window that asks before a destructive call goes ahead (UA-719): it says what
   * will happen; true only when the person pressed its button.
   */
  confirm(request: ConfirmRequest): Promise<boolean>;
  test(server: LocalServer): Promise<TestOutcome>;
  /** The local servers' definitions the person allowed always on this Mac (UA-681), which Settings lists and can take back. */
  approvals?: { list(): ListedApproval[]; forget(serverId: string): boolean; prune(existing: ReadonlySet<string>): void };
  /** The private addresses the person always allows connectors to reach from this Mac (UA-801), of whoever the app is now; `forgetPartition` when an account's data goes, its connector keys with it. */
  addresses?: { list(): ListedAddress[]; forget(connectorId: string): boolean; forgetPartition(partition: string): Promise<void> };
  /** The connector keys on this Mac that no connector uses (UA-663), by name; a value is never read. */
  oldKeys?: { list(): Promise<string[]>; unclear(name: string): boolean; remove(name: string): Promise<boolean> };
  /** The local servers and connectors the person chose Deny for when an agent wanted one: refused unasked `until` then, or until they are asked again. */
  denials?: { list(): AgentDenial[]; askAgain(kind: AgentDenial['kind'], id: string): boolean };
  workspaces: Workspaces;
  /** The Mac's folder picker for a workspace; null when the person cancels. */
  chooseFolder(workspace: string): Promise<string | null>;
  /** The Mac's folder picker for a new folder, for a Code agent's step (UA-491); null when the person cancels. */
  pickFolder(): Promise<string | null>;
  folderExists(folder: string): boolean;
  /** The agent data folder: imports from the coding tools on this Mac (UA-386). */
  agentData: AgentDataService;
  /** The updater, for the page's update toast. */
  updates: Pick<Updater, 'state' | 'action'>;
  /**
   * Who the app is, and the sign-in and sign-out the page asks for (UA-446); a sign-out says what
   * keys left this Mac (UA-636). It is the menus' too, which asks first where keys go (signOut.ts).
   */
  identity: { current(): HostIdentity; signIn(): Promise<void>; signOut: Pick<AskedSignOut, 'run'> };
  /** The keys an account's data takes with it when it is removed from this Mac. */
  keysLeaving?(account: string): Promise<KeyLeaving[]>;
  /** Runs the step while no "Sync this Mac" does (LocalAttach.apart). */
  apart?<T>(step: () => Promise<T>): Promise<T>;
  /** The Build store's sync with the account, and the local data's attach (UA-458, UA-459, UA-461): the TypeScript engine's, or the sidecar's while the engine runs (UA-630). */
  sync: SyncBridge;
  /** The local search index and its background indexer (UA-472): the Settings › Mac app › Search page. Its calls refuse until the app wires one. */
  search?: {
    status(): Promise<SearchStatus>;
    indexNow(): Promise<void>;
    pause(reason: PauseReason): void;
    resume(reason: PauseReason): void;
    setActiveModel(id: string): Promise<SearchStatus>;
    /** The signed-in account's; null for This Mac, which has no such switch. */
    embeddingSetting(): Promise<EmbeddingSetting | null>;
    setEmbeddingSetting(useAccountKey: boolean): Promise<EmbeddingSetting>;
  };
  /** The embedding models: the ones installed, the ones the feed offers, and their downloads (UA-475). Absent, the page gets none. */
  models?: ModelsBridgeDeps;
  /** Each coding CLI's models, as the CLI lists them on this Mac, for the step's Model picker (UA-561). Absent, the page gets none. */
  codingModels?(): Promise<Record<string, CliModels>>;
  /** This Mac: the runner's id and its name, as the connectors list says where a connector works (P-UA-41). */
  device: Device;
  /** The engine sidecar (UA-605): its state for the page. Left out, the page hears `off`. */
  engine?: { state(): EngineState; retry(): Promise<void> };
  /** Export diagnostics (UA-627): the logs zipped where the person picks, in the save panel; false when they cancel. */
  diagnostics?: { export(): Promise<boolean> };
  /** Settings › Privacy › Send crash reports, and the page's own reports, sent on through the app (UA-627). */
  crashReports?: { on(): boolean; set(on: boolean): boolean; send(envelope: string): number };
  connectivity?: { state(): ConnectivityState };
  /**
   * The connections the coding agents on this Mac hold (P-UA-57, UA-943), in the partition of whoever
   * the app is now: `unbiase` is the connectors list as the page has it (GET /v1/connectors). The page
   * names a connection by id only; the app resolves it against what the agents' files hold.
   */
  agentConnections?: {
    list(refresh: boolean): Promise<HarnessListing[]>;
    unbiase(): Promise<UnbiaseConnectors>;
    setOn(connectionId: unknown, on: unknown): Promise<{ id: string; on: boolean }>;
    setPermission(connectionId: unknown, tool: unknown, permission: unknown): Promise<{ id: string; tool: string; permission: ToolPermission | null }>;
  };
  log(event: string, fields: LogFields): void;
}

/** The connectors Unbiase holds, as GET /v1/connectors answers the page, or the code it answered with instead. */
export type UnbiaseConnectors = { connectors: unknown[] } | { error: string };

/** One answer for the Connectors page: Unbiase's connectors and each installed coding agent's own connections. */
export interface AgentConnectionsAnswer {
  unbiase: UnbiaseConnectors;
  harnesses: HarnessListing[];
}

/** What the page sees of the embedding models: installed ones, downloadable ones, and the downloads under way. */
export interface ModelListing {
  installed: ModelListingEntry[];
  available: ModelAvailableEntry[];
  downloads: ModelDownloadState[];
}

/** An installed model, without its folder. */
export type ModelListingEntry = Omit<InstalledModel, 'dir'> & { active: boolean };
/** A downloadable model, without its link. */
export type ModelAvailableEntry = Omit<ModelPackage, 'packageUrl' | 'files' | 'sha256'> & { partialBytes: number };

export interface ModelsBridgeDeps {
  installed(): InstalledModel[];
  activeId(): string | null;
  available(): Promise<ModelPackage[]>;
  status(): ModelDownloadState[];
  partialBytes(id: string): number;
  /** Starts the download; progress comes as events. The promise is the download's end, which the bridge doesn't wait for. */
  download(id: string): Promise<unknown>;
  cancel(id: string): boolean;
  remove(id: string): Promise<void>;
}

/** How long the removal question waits to hear what the account has here; after that it says it can't tell. */
const REMOVAL_ANSWER_MS = 3_000;

/** What the person reads before an account's data leaves this Mac: what goes, its keys with it, and what of it the cloud doesn't have, which takes its own yes (UA-830). */
function removalRequest({ displayName, counts, current, unsynced }: PartitionInfo, leaving: readonly KeyLeaving[], engineFailed: boolean): ConfirmRequest {
  const name = displayName ? named(displayName) : 'this account';
  const { message: typeAgain, details } = toTypeAgain(leaving);
  const goes = counts
    ? `Its ${counts.conversations} conversations, ${counts.projects} projects, ${counts.agents} agents, ${counts.jobs} coding jobs, ${counts.instructions} instructions and ${counts.connectors} connectors on this Mac are deleted`
    : 'All of its data on this Mac is deleted';
  const keys = leaving.length ? `, and ${theKeys(leaving.length)} this Mac keeps for the account too` : '';
  const request = {
    title: `Remove ${name}'s data from this Mac?`,
    message: `${goes}${keys}.${typeAgain} ${unsynced === 0 ? "What is in Unbiase AI's cloud stays." : "Only what is in Unbiase AI's cloud stays."}${engineFailed ? " The engine can't start right now, so what it keeps is deleted as soon as it starts again." : ''}${current ? ' You are signed out.' : ''}`,
    ...(details && { details }),
    action: 'Remove',
  };
  if (unsynced === 0) return request;
  return {
    ...request,
    loss: {
      // "At least": more can be written while the window is open.
      warning: unsynced === null
        ? "This Mac can't tell whether all of it is in Unbiase AI's cloud."
        : `At least ${unsynced === 1 ? '1 change exists only on this Mac: it' : `${unsynced} changes exist only on this Mac: they`} never reached Unbiase AI's cloud.`,
      choice: "Also delete what exists only on this Mac. It can't be brought back.",
    },
  };
}

const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const MAX_ID = 200;
const MAX_QUERY = 200;
const MAX_PATH = 1_000;

function vendorList(value: unknown): Vendor[] {
  if (!Array.isArray(value) || !value.length || value.length > 8 || !value.every(isVendor)) throw new Error('Not a list of coding tools.');
  return value;
}

/** A conversation's vendor: a coding tool, or the app's own runs (UA-404). */
function conversationVendorArg(value: unknown): ConversationVendor {
  if (!isConversationVendor(value)) throw new Error('Not a coding tool.');
  return value;
}

function vendorArg(value: unknown): Vendor {
  if (!isVendor(value)) throw new Error('Not a coding tool.');
  return value;
}

function idArg(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value || value.length > MAX_ID * 2) throw new Error(`Not ${what}.`);
  return value;
}

function modelArg(value: unknown): string {
  if (typeof value !== 'string' || !MODEL_ID.test(value)) throw new Error('Not a model.');
  return value;
}

/** What a destructive call throws when the person said no on this Mac (UA-719). */
export { NOT_CONFIRMED };

function bytesText(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} bytes`;
}

function countArg(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) throw new Error('Not a count.');
  return value;
}

/**
 * What each bridge call does. Arguments come from a web page, so each is checked against what our
 * app and this Mac hold; a secret's value never goes back to the page.
 */
export function settingsBridge(deps: SettingsBridgeDeps): Record<BridgeCall, (...args: unknown[]) => Promise<unknown>> {
  const secretOf = async (serverId: unknown, name: unknown): Promise<{ server: LocalServer; name: string }> => {
    if (typeof serverId !== 'string' || !serverId || serverId.length > MAX_ID || typeof name !== 'string' || !SECRET_NAME.test(name)) {
      throw new Error('Not a secret of a local server.');
    }
    const server = (await deps.localServers()).find((s) => s.id === serverId);
    if (!server?.secretNames.includes(name)) throw new Error('Not a secret of a local server.');
    return { server, name };
  };
  const workspace = (name: unknown): string => {
    if (typeof name !== 'string' || deps.workspaces.folder(name) === undefined) throw new Error('Not a folder on this Mac.');
    return name;
  };
  // A folder's path, for a setting kept per folder: one the Mac knows, or null for the global default.
  const folderArg = (value: unknown): string | null => {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !value || value.length > MAX_PATH || !deps.workspaces.list().some((w) => w.folder === value)) throw new Error('Not a folder on this Mac.');
    return value;
  };
  // A second Set… for the same secret while its window is open gets the same answer, not a second window.
  const asking = new Map<string, Promise<boolean>>();
  const search = (): NonNullable<SettingsBridgeDeps['search']> => {
    if (!deps.search) throw new Error('Search is not available in this Mac app.');
    return deps.search;
  };
  // A destructive call goes ahead only once the person said yes in the Mac app's own window.
  const confirmed = async (request: ConfirmRequest, event: string, fields: LogFields): Promise<void> => {
    const yes = await deps.confirm(request).catch(() => false);
    deps.log(yes ? `${event} confirmed` : `${event} not confirmed`, fields);
    if (!yes) throw new Error(NOT_CONFIRMED);
  };
  const pruneServerApprovals = async (): Promise<void> => {
    if (deps.approvals) deps.approvals.prune(new Set((await deps.localServers()).map((server) => server.id)));
  };

  return {
    localSecrets: async () => {
      const servers = await deps.localServers();
      return Object.fromEntries(await Promise.all(servers.map(async (server) => [
        server.id,
        await Promise.all(server.secretNames.map(async (name) => ({ name, set: await deps.secrets.has(server.id, name) }))),
      ])));
    },
    setLocalSecret: async (serverId, secretName) => {
      const { server, name } = await secretOf(serverId, secretName);
      const key = `${server.id}/${name}`;
      const open = asking.get(key);
      if (open) return open;
      const answer = (async () => {
        const value = await deps.askSecret({ server: server.name, name });
        if (value === null) return false;
        await deps.secrets.set(server.id, name, value);
        deps.log('mcp secret kept', { server: server.id, name });
        return true;
      })().finally(() => asking.delete(key));
      asking.set(key, answer);
      return answer;
    },
    forgetLocalSecret: async (serverId, secretName) => {
      const { server, name } = await secretOf(serverId, secretName);
      await confirmed({
        title: `Remove ${named(name)} from this Mac?`,
        message: `${named(name)}, a secret of the local MCP server ${named(server.name)}, is deleted from this Mac's Keychain. The server won't start until it is set again.`,
        action: 'Remove',
      }, 'mcp secret removal', { server: server.id, name });
      await deps.secrets.delete(server.id, name);
      deps.log('mcp secret removed', { server: server.id, name });
    },
    testLocalServer: async (serverId): Promise<TestOutcome> => {
      if (typeof serverId !== 'string' || !serverId || serverId.length > MAX_ID) throw new Error('Not a local server.');
      const server = (await deps.localServers()).find((s) => s.id === serverId);
      if (!server) return { error: 'This server is no longer in Unbiase AI.' };
      const outcome = await deps.test(server).catch((error: unknown): TestOutcome => ({ error: (error as Error).message || String(error) }));
      deps.log('mcp server tested', { server: server.id, ok: !('error' in outcome) });
      return outcome;
    },
    // What is allowed always is only ever a server the account still has: the rest is forgotten as it is listed.
    localServerApprovals: async () => {
      if (!deps.approvals) return [];
      await pruneServerApprovals();
      return deps.approvals.list();
    },
    forgetLocalServerApproval: async (serverId) => {
      if (typeof serverId !== 'string' || !serverId || serverId.length > MAX_ID) throw new Error('Not a local server.');
      const forgotten = deps.approvals?.forget(serverId) ?? false;
      deps.log('local server approval removed', { server: serverId, forgotten });
      return forgotten;
    },
    connectorAddressApprovals: async () => deps.addresses?.list() ?? [],
    agentDenials: async () => (deps.denials?.list() ?? []).map(({ kind, id, until }) => ({ kind, id, until: until.toISOString() })),
    askAgain: async (kind, given) => {
      if (kind !== 'local' && kind !== 'mcp' && kind !== 'openapi') throw new Error('Not a kind of connector.');
      const id = idArg(given, 'a connector');
      const dropped = deps.denials?.askAgain(kind, id) ?? false;
      deps.log('denial taken back', { kind, connector: id, dropped });
      return dropped;
    },
    forgetConnectorAddressApproval: async (connectorId) => {
      const id = idArg(connectorId, 'a connector');
      const forgotten = deps.addresses?.forget(id) ?? false;
      deps.log('connector address approval removed', { connector: id, forgotten });
      return forgotten;
    },
    oldConnectorKeys: async () => deps.oldKeys?.list() ?? [],
    // The ones the page showed and no other: one that came up since is not what the person said yes to.
    removeOldConnectorKeys: async (given) => {
      if (!Array.isArray(given) || !given.length || !given.every((name): name is string => typeof name === 'string')) throw new Error('Not a list of keys.');
      const kept = new Set(await deps.oldKeys?.list() ?? []);
      const names = [...new Set(given)].filter((name) => kept.has(name));
      if (!names.length) return 0;
      const [one, clear] = [names.length === 1, !names.some((name) => deps.oldKeys!.unclear(name))];
      const [them, They] = one ? ['it', 'It is'] : ['them', 'They are'];
      await confirmed({
        title: `Remove the old connector ${one ? 'key' : 'keys'} from this Mac?`,
        message: `${clear ? 'No connector on this Mac uses' : "This Mac can't tell whether a connector uses"} ${them}. ${They} deleted from this Mac's Keychain and can't be brought back.`,
        details: names,
        action: 'Remove',
      }, 'old connector keys removal', { keys: names.length });
      let removed = 0;
      for (const name of names) if (await deps.oldKeys!.remove(name)) removed += 1;
      deps.log('old connector keys removed', { keys: removed });
      return removed;
    },
    folders: async () => deps.workspaces.list().map((w) => ({ ...w, exists: deps.folderExists(w.folder) })),
    changeFolder: async (workspaceName) => {
      const name = workspace(workspaceName);
      const folder = await deps.chooseFolder(name);
      if (!folder) return false;
      deps.workspaces.set(name, folder);
      deps.log('folder changed', { workspace: name });
      return true;
    },
    forgetFolder: async (workspaceName) => {
      const name = workspace(workspaceName);
      deps.workspaces.forget(name);
      deps.log('folder forgotten', { workspace: name });
    },
    // A folder picked for a step: kept under its name, so the runner never asks for it; the same folder keeps its name.
    chooseFolder: async () => {
      const folder = await deps.pickFolder();
      if (!folder) return null;
      const name = deps.workspaces.nameFor(folder);
      deps.workspaces.set(name, folder);
      deps.log('folder chosen', { workspace: name });
      return { name, folder };
    },
    agentDataSources: async () => deps.agentData.sources(),
    importAgentData: async (vendors) => {
      const started = deps.agentData.startImport(vendorList(vendors));
      deps.log('import asked', { vendors: started.join(',') });
    },
    cancelImport: async () => {
      deps.log('import cancel asked', {});
      await deps.agentData.cancelImport();
    },
    importStatus: async () => deps.agentData.status(),
    agentDataSummary: async () => deps.agentData.summary(),
    importedConversations: async (query) => {
      const q = (query && typeof query === 'object' ? query : {}) as Record<string, unknown>;
      return deps.agentData.conversations({
        ...(q.folderId !== undefined && { folderId: idArg(q.folderId, 'a folder') }),
        ...(q.vendor !== undefined && { vendor: conversationVendorArg(q.vendor) }),
        ...(typeof q.query === 'string' && q.query.trim() && { query: q.query.slice(0, MAX_QUERY) }),
        offset: countArg(q.offset, 0, 1_000_000),
        limit: countArg(q.limit, 50, 200),
      });
    },
    importedConversation: async (id, window) => {
      const w = (window && typeof window === 'object' ? window : {}) as Record<string, unknown>;
      return deps.agentData.conversation(idArg(id, 'a conversation'), { from: countArg(w.from, 1, 10_000_000), to: countArg(w.to, 200, 10_000_000) });
    },
    mcpProposals: async () => deps.agentData.proposals(),
    folderNotes: async (folderId) => {
      const notes = deps.agentData.folderNotes(idArg(folderId, 'a folder'));
      if (!notes) throw new Error('Not a folder in the agent data folder.');
      return notes;
    },
    deleteNote: async (file) => {
      if (typeof file !== 'string' || !file || file.length > MAX_PATH) throw new Error('Not a note.');
      await confirmed({
        title: `Delete ${named(path.basename(file))}?`,
        message: 'This note is deleted from the agent data folder on this Mac. Coding runs in its folder no longer get it.',
        details: [file],
        action: 'Delete',
      }, 'note deletion', {});
      return deps.agentData.deleteNote(file);
    },
    revealAgentData: async () => deps.agentData.reveal(),
    removeImported: async (vendor) => {
      const tool = vendorArg(vendor);
      await confirmed({
        title: `Remove what was imported from ${VENDOR_NAMES[tool]}?`,
        message: `Unbiase Code's copies of ${VENDOR_NAMES[tool]}'s conversations, notes, instructions and skills are deleted from the agent data folder on this Mac. ${VENDOR_NAMES[tool]}'s own files stay where they are.`,
        action: 'Remove',
      }, 'imported data removal', { vendor: tool });
      return deps.agentData.removeImported(tool);
    },
    planRemoveOriginals: async (vendor) => deps.agentData.planRemoveOriginals(vendorArg(vendor)),
    removeOriginals: async (vendor, planId) => {
      const tool = vendorArg(vendor);
      const id = idArg(planId, 'a plan');
      const plan = deps.agentData.removalPlan(id);
      if (plan && plan.vendor === tool) {
        await confirmed({
          title: `Move ${VENDOR_NAMES[tool]}'s originals to the Trash?`,
          message: `${plan.goes.length} ${plan.goes.length === 1 ? 'file' : 'files'} (${bytesText(plan.bytes)}) that ${VENDOR_NAMES[tool]} keeps on this Mac go to the Trash. Unbiase Code keeps its own copy in the agent data folder.`,
          details: plan.goes.map((file) => file.path),
          action: 'Move to Trash',
        }, 'originals removal', { vendor: tool, files: plan.goes.length });
      }
      return deps.agentData.removeOriginals(tool, id);
    },
    adoptProposalSecrets: async (proposalId, serverId) => {
      const proposalArg = idArg(proposalId, 'a proposal');
      const serverArg = idArg(serverId, 'a server');
      const proposal = (await deps.agentData.proposals()).find((p) => p.id === proposalArg);
      if (proposal) {
        const server = (await deps.localServers()).find((s) => s.id === serverArg);
        await confirmed({
          title: `Keep ${named(proposal.name)}'s values as secrets on this Mac?`,
          message: `The values of these variables in ${proposal.sourcePath} are copied into this Mac's Keychain as secrets of the local MCP server ${named(server?.name ?? serverArg)}, and are given to it when it starts. They never leave this Mac.`,
          details: proposal.envKeys,
          action: 'Keep them',
        }, 'proposal secrets adoption', { proposal: proposalArg, server: serverArg, secrets: proposal.envKeys.length });
      }
      return deps.agentData.adoptProposalSecrets(proposalArg, serverArg);
    },
    terminalSwitch: async () => deps.agentData.terminalSwitch(),
    setTerminalSwitch: async (on) => {
      if (typeof on !== 'boolean') throw new Error('Not a switch position.');
      return deps.agentData.setTerminalSwitch(on);
    },
    addTerminalSwitchToShell: async () => {
      const state = deps.agentData.terminalSwitch();
      await confirmed({
        title: `Add the Terminal switch to ${path.basename(state.shellFile)}?`,
        message: `These lines go into ${state.shellFile}, in a marked block, so claude and codex in a new Terminal window use Unbiase Code's copies of their folders.`,
        details: state.lines,
        action: 'Add',
      }, 'terminal switch shell edit', { add: true });
      return deps.agentData.addTerminalSwitchToShell();
    },
    removeTerminalSwitchFromShell: async () => {
      const state = deps.agentData.terminalSwitch();
      await confirmed({
        title: `Remove the Terminal switch from ${path.basename(state.shellFile)}?`,
        message: `Unbiase Code's marked block is taken out of ${state.shellFile}, so claude and codex in a new Terminal window use their own folders again.`,
        details: state.lines,
        action: 'Remove',
      }, 'terminal switch shell edit', { add: false });
      return deps.agentData.removeTerminalSwitchFromShell();
    },
    agentDataVersion: async () => deps.agentData.version(),
    reviewRuns: async () => deps.agentData.reviewRuns(),
    setReviewRuns: async (on) => {
      if (typeof on !== 'boolean') throw new Error('Not a switch position.');
      return deps.agentData.setReviewRuns(on);
    },
    recallSetting: async (folder) => deps.agentData.recallSetting(folderArg(folder)),
    setRecallSetting: async (folder, on) => {
      if (on !== null && typeof on !== 'boolean') throw new Error('Not a switch position.');
      return deps.agentData.setRecallSetting(folderArg(folder), on);
    },
    models: async (): Promise<ModelListing> => {
      const models = deps.models;
      if (!models) return { installed: [], available: [], downloads: [] };
      const active = models.activeId();
      const installed = models.installed().map(({ dir: _dir, ...rest }) => ({ ...rest, active: rest.id === active }));
      const available = (await models.available()).map(({ packageUrl: _url, files: _files, sha256: _sum, ...rest }) => ({ ...rest, partialBytes: models.partialBytes(rest.id) }));
      return { installed, available, downloads: models.status() };
    },
    downloadModel: async (id) => {
      const model = modelArg(id);
      if (!deps.models) throw new Error('Not a model.');
      deps.log('model download asked', { model });
      deps.models.download(model).catch(() => undefined);
    },
    cancelModelDownload: async (id) => {
      const model = modelArg(id);
      deps.log('model download cancel asked', { model });
      return deps.models?.cancel(model) ?? false;
    },
    removeModel: async (id) => {
      const model = modelArg(id);
      if (!deps.models) throw new Error('Not a model.');
      deps.log('model remove asked', { model });
      await confirmed({
        title: `Remove the model ${named(model)}?`,
        message: 'Its files are deleted from this Mac. Search that uses it stops until it is downloaded again.',
        action: 'Remove',
      }, 'model removal', { model });
      await deps.models.remove(model);
    },
    continueInBuild: async (conversationId) => deps.agentData.continueInBuild(idArg(conversationId, 'a conversation')),
    takeHandoff: async (token) => deps.agentData.takeHandoff(idArg(token, 'a handoff')),
    updateState: async () => deps.updates.state,
    updateAction: async (action) => {
      if (!isUpdateAction(action)) throw new Error('Not an update action.');
      await deps.updates.action(action);
    },
    identity: async () => deps.identity.current(),
    signIn: async () => {
      deps.log('sign-in asked', {});
      await deps.identity.signIn();
    },
    signOut: () => deps.identity.signOut.run(),
    syncStatus: async () => deps.sync.status(),
    syncNow: async () => {
      deps.log('sync now asked', {});
      return deps.sync.syncNow();
    },
    offerAttach: async () => {
      deps.log('attach offer asked', {});
      await deps.sync.offerAttach();
    },
    attachLocalData: async () => {
      deps.log('attach asked', {});
      return deps.sync.attachLocalData();
    },
    dismissAttachOffer: async () => deps.sync.dismissAttachOffer(),
    removeAccountData: async (accountId) => {
      const id = idArg(accountId, 'an account');
      deps.log('remove account data asked', { account: id });
      const held = async () => (await deps.sync.partitions(REMOVAL_ANSWER_MS)).find((p) => p.id === id);
      let removed: { later: boolean } | void = undefined;
      await (deps.apart ?? ((step) => step()))(async () => {
        // Asked again while what goes changed under the question: a yes to removing what the cloud has too is none to deleting the only copy, of data or of a key.
        let asked: { partition: PartitionInfo; keys: KeyLeaving[] } | null = null;
        for (;;) {
          const lossAgreed: PartitionInfo | null = asked && asked.partition.unsynced !== 0 ? asked.partition : null;
          const [partition, keys]: [PartitionInfo | undefined, KeyLeaving[]] = await Promise.all([lossAgreed ?? held(), deps.keysLeaving?.(id) ?? []]);
          if (!partition || (asked && allNamed(asked.keys, keys) && (lossAgreed || partition.unsynced === 0))) break;
          await confirmed(removalRequest(partition, keys, deps.engine?.state().kind === 'failed'), 'account data removal', { account: id, unsynced: partition.unsynced ?? 'unknown', keys: keys.length });
          asked = { partition, keys };
        }
        removed = await deps.sync.removeAccountData(id);
        await deps.addresses?.forgetPartition(id);
      });
      await pruneServerApprovals().catch(() => undefined);
      await deps.sync.erased?.();
      return removed;
    },
    partitions: async () => deps.sync.partitions(),
    searchStatus: async () => search().status(),
    // Index now returns at once: the pass runs on, and the status events say where it stands.
    indexNow: async () => {
      const service = search();
      deps.log('index now asked', {});
      void service.indexNow().catch(() => undefined);
    },
    pauseIndexing: async () => {
      const service = search();
      service.pause('user');
      return service.status();
    },
    resumeIndexing: async () => {
      const service = search();
      service.resume('user');
      return service.status();
    },
    setActiveModel: async (modelId) => {
      const service = search();
      const id = idArg(modelId, 'a model');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(id)) throw new Error('Not a model.');
      deps.log('search model asked', { model: id });
      return service.setActiveModel(id);
    },
    getEmbeddingSetting: async () => search().embeddingSetting(),
    setEmbeddingSetting: async (on) => {
      if (typeof on !== 'boolean') throw new Error('Say on or off.');
      const service = search();
      deps.log('embedding setting asked', { on });
      return service.setEmbeddingSetting(on);
    },
    codingModels: async () => (deps.codingModels ? deps.codingModels() : {}),
    device: async () => ({ id: deps.device.id, name: deps.device.name }),
    engineState: async () => deps.engine?.state() ?? { kind: 'off' },
    exportDiagnostics: async () => {
      deps.log('diagnostics asked', {});
      return deps.diagnostics ? deps.diagnostics.export() : false;
    },
    crashReports: async () => deps.crashReports?.on() ?? false,
    setCrashReports: async (on) => {
      if (typeof on !== 'boolean') throw new Error('Say on or off.');
      if (!deps.crashReports) return false;
      deps.log('crash reports set', { on });
      return deps.crashReports.set(on);
    },
    sendCrashReport: async (envelope) => {
      if (typeof envelope !== 'string' || envelope.length > MAX_CRASH_REPORT_CHARS) return 0;
      return deps.crashReports ? deps.crashReports.send(envelope) : 0;
    },
    retryEngine: async () => {
      deps.log('engine retry asked', {});
      await deps.engine?.retry();
    },
    connectivity: async () => deps.connectivity?.state() ?? { internet: true, cloud: true },
    agentConnections: async (options): Promise<AgentConnectionsAnswer> => {
      const refresh = !!options && typeof options === 'object' && (options as { refresh?: unknown }).refresh === true;
      if (!deps.agentConnections) return { unbiase: { connectors: [] }, harnesses: [] };
      const [unbiase, harnesses] = await Promise.all([deps.agentConnections.unbiase(), deps.agentConnections.list(refresh)]);
      return { unbiase, harnesses };
    },
    setAgentConnectionOn: async (connectionId, on) => {
      if (!deps.agentConnections) throw new Error('Not a connection of a coding agent on this Mac.');
      const changed = await deps.agentConnections.setOn(connectionId, on);
      deps.log('agent connection set', { connection: changed.id, on: changed.on });
      return changed;
    },
    setAgentConnectionPermission: async (connectionId, tool, permission) => {
      if (!deps.agentConnections) throw new Error('Not a connection of a coding agent on this Mac.');
      const changed = await deps.agentConnections.setPermission(connectionId, tool, permission);
      deps.log('agent connection tool set', { connection: changed.id, tool: changed.tool, permission: changed.permission ?? 'default' });
      return changed;
    },
  };
}

/** Tells the main window's page where the search index stands, while it shows our site. Whether it was sent. */
export function sendSearchStatus(target: UpdateTarget | null, status: SearchStatus, appOrigins: readonly string[]): boolean {
  if (!target || target.isDestroyed() || !isAllowedUrl(target.getURL(), appOrigins)) return false;
  target.send(SEARCH_STATUS_EVENT, status);
  return true;
}

/** Tells the main window's page where the sync stands, while it shows our site. Whether it was sent. */
export function sendSyncStatus(target: UpdateTarget | null, status: SyncStatus, appOrigins: readonly string[]): boolean {
  if (!target || target.isDestroyed() || !isAllowedUrl(target.getURL(), appOrigins)) return false;
  target.send(SYNC_STATUS_EVENT, status);
  return true;
}

/** Tells the main window's page that a sign-in found Build data of this Mac's own to attach, while it shows our site. */
export function sendAttachOffer(target: UpdateTarget | null, offer: AttachOffer, appOrigins: readonly string[]): boolean {
  if (!target || target.isDestroyed() || !isAllowedUrl(target.getURL(), appOrigins)) return false;
  target.send(ATTACH_OFFER_EVENT, offer);
  return true;
}

/** Tells the main window's page something for the person, by its code, while it shows our site. Whether it was sent. */
export function sendNotice(target: UpdateTarget | null, notice: HostNotice, appOrigins: readonly string[]): boolean {
  if (!target || target.isDestroyed() || !isAllowedUrl(target.getURL(), appOrigins)) return false;
  target.send(NOTICE_EVENT, notice);
  return true;
}

/** Whether the page in the main window hears a notice now. A notice that has to reach the person waits until one does: what goes to a page that doesn't is lost. */
export class NoticeListening {
  private heard = false;

  /** `began` is told each time a page begins to listen. */
  constructor(private readonly began: () => void) {}

  get now(): boolean {
    return this.heard;
  }

  /** What the page's own bridge says. */
  said(listens: unknown): void {
    this.heard = listens === true;
    if (this.heard) this.began();
  }

  /** The window has another page, which hasn't said anything yet. */
  pageLeft(): void {
    this.heard = false;
  }
}

/** Tells the main window's page whether this Mac reaches the internet and our cloud, while it shows our site. Whether it was sent. */
export function sendConnectivity(target: UpdateTarget | null, state: ConnectivityState, appOrigins: readonly string[]): boolean {
  if (!target || target.isDestroyed() || !isAllowedUrl(target.getURL(), appOrigins)) return false;
  target.send(CONNECTIVITY_EVENT, state);
  return true;
}

/** Tells the main window's page where a model download stands, while it shows our site. Whether it was sent. */
/** Tells the main window's page where the engine sidecar stands, while it shows our site. Whether it was sent. */
export function sendEngineState(target: UpdateTarget | null, state: EngineState, appOrigins: readonly string[]): boolean {
  if (!target || target.isDestroyed() || !isAllowedUrl(target.getURL(), appOrigins)) return false;
  target.send(ENGINE_EVENT, state);
  return true;
}

export function sendModelDownload(target: UpdateTarget | null, state: ModelDownloadState, appOrigins: readonly string[]): boolean {
  if (!target || target.isDestroyed() || !isAllowedUrl(target.getURL(), appOrigins)) return false;
  target.send(MODEL_DOWNLOAD_EVENT, state);
  return true;
}

/** The parts of the main window's WebContents an update event needs. */
export interface UpdateTarget {
  isDestroyed(): boolean;
  getURL(): string;
  send(channel: string, ...args: unknown[]): void;
}

/**
 * Tells the main window's page what the updater is doing, while it shows our site: send reaches
 * its top frame only. Whether it was sent.
 */
export function sendUpdate(target: UpdateTarget | null, state: UpdateState, appOrigins: readonly string[]): boolean {
  if (!target || target.isDestroyed() || !isAllowedUrl(target.getURL(), appOrigins)) return false;
  target.send(UPDATE_EVENT, state);
  return true;
}

/** Tells the main window's page who the app is now, while it shows our site. Whether it was sent. */
export function sendIdentity(target: UpdateTarget | null, identity: HostIdentity, appOrigins: readonly string[]): boolean {
  if (!target || target.isDestroyed() || !isAllowedUrl(target.getURL(), appOrigins)) return false;
  target.send(IDENTITY_EVENT, identity);
  return true;
}

/** The parts of an IPC event the guard reads. */
export interface BridgeEvent {
  sender: unknown;
  senderFrame: { url: string; parent: unknown } | null;
}

/** Whether a call came from the main window's top frame, on our site. */
export function fromSettingsPage(event: BridgeEvent, mainContents: unknown, appOrigins: readonly string[]): boolean {
  const frame = event.senderFrame;
  return !!mainContents && event.sender === mainContents && !!frame && frame.parent === null && isAllowedUrl(frame.url, appOrigins);
}

/** The web app's Settings pages (genai-react-app's /settings/*), where the Mac app's settings live. */
export const SETTINGS_ROUTE = '/settings';
/** The agent editor (/agents/new, /agents/<id>), where a Code agent's step gets its folder. */
export const AGENT_EDITOR_ROUTE = '/agents';

/**
 * The calls that read the imported conversations and notes, change a secret, delete or trash files,
 * edit a shell file, remove an account's data, start a program or point a workspace at a folder,
 * each with the web app's routes that make them (UA-719). From any other page of our origin they
 * are refused, so a script that got into, say, a chat's page doesn't reach them; the destructive
 * ones also ask in the Mac app's own window. Every other call is open to every page of our origin.
 */
export const CALL_ROUTES: Partial<Record<BridgeCall, readonly string[]>> = {
  setLocalSecret: [SETTINGS_ROUTE],
  forgetLocalSecret: [SETTINGS_ROUTE],
  testLocalServer: [SETTINGS_ROUTE],
  forgetLocalServerApproval: [SETTINGS_ROUTE],
  localServerApprovals: [SETTINGS_ROUTE],
  forgetConnectorAddressApproval: [SETTINGS_ROUTE],
  connectorAddressApprovals: [SETTINGS_ROUTE],
  oldConnectorKeys: [SETTINGS_ROUTE],
  removeOldConnectorKeys: [SETTINGS_ROUTE],
  agentDenials: [SETTINGS_ROUTE],
  askAgain: [SETTINGS_ROUTE],
  changeFolder: [SETTINGS_ROUTE],
  forgetFolder: [SETTINGS_ROUTE],
  chooseFolder: [AGENT_EDITOR_ROUTE],
  agentDataSources: [SETTINGS_ROUTE],
  importAgentData: [SETTINGS_ROUTE],
  agentDataSummary: [SETTINGS_ROUTE],
  importedConversations: [SETTINGS_ROUTE],
  importedConversation: [SETTINGS_ROUTE],
  mcpProposals: [SETTINGS_ROUTE],
  folderNotes: [SETTINGS_ROUTE],
  deleteNote: [SETTINGS_ROUTE],
  revealAgentData: [SETTINGS_ROUTE],
  removeImported: [SETTINGS_ROUTE],
  removeModel: [SETTINGS_ROUTE],
  planRemoveOriginals: [SETTINGS_ROUTE],
  removeOriginals: [SETTINGS_ROUTE],
  adoptProposalSecrets: [SETTINGS_ROUTE],
  setTerminalSwitch: [SETTINGS_ROUTE],
  addTerminalSwitchToShell: [SETTINGS_ROUTE],
  removeTerminalSwitchFromShell: [SETTINGS_ROUTE],
  continueInBuild: [SETTINGS_ROUTE],
  offerAttach: [SETTINGS_ROUTE],
  attachLocalData: [SETTINGS_ROUTE],
  removeAccountData: [SETTINGS_ROUTE],
  agentConnections: [SETTINGS_ROUTE],
  setAgentConnectionOn: [SETTINGS_ROUTE],
  setAgentConnectionPermission: [SETTINGS_ROUTE],
};

/** Whether the page at `frameUrl` may make `call`: its path is one of the call's routes, or a page under one. */
export function onCallRoute(call: BridgeCall, frameUrl: string): boolean {
  const routes = CALL_ROUTES[call];
  if (!routes) return true;
  let pathname: string;
  try {
    pathname = new URL(frameUrl).pathname;
  } catch {
    return false;
  }
  return routes.some((route) => pathname === route || pathname.startsWith(`${route}/`));
}

/** Whether a call may be answered: from the main window's top frame on our site, on a route that makes it. */
export function bridgeCallAllowed(event: BridgeEvent, call: BridgeCall, mainContents: unknown, appOrigins: readonly string[]): boolean {
  return fromSettingsPage(event, mainContents, appOrigins) && onCallRoute(call, event.senderFrame!.url);
}

export interface BridgeIpc {
  handle(channel: string, listener: (event: BridgeEvent, ...args: unknown[]) => unknown): void;
}

/** Hears from our own page, and no other, whether it listens for notices. */
export function registerNoticeListening(ipc: { on(channel: string, listener: (event: BridgeEvent, listens: unknown) => void): unknown }, listening: NoticeListening, ours: (event: BridgeEvent) => boolean): void {
  ipc.on(NOTICE_LISTENING_CHANNEL, (event, listens) => {
    if (ours(event)) listening.said(listens);
  });
}

/** Answers the bridge's calls, refusing any that didn't come from our own page on a route that makes the call. */
export function registerSettingsBridge(
  ipc: BridgeIpc,
  handlers: Record<BridgeCall, (...args: unknown[]) => Promise<unknown>>,
  allowed: (event: BridgeEvent, call: BridgeCall) => boolean,
): void {
  for (const call of Object.keys(BRIDGE_CHANNELS) as BridgeCall[]) {
    ipc.handle(BRIDGE_CHANNELS[call], (event, ...args) => {
      if (!allowed(event, call)) throw new Error('Refused: only our own pages in the window may ask.');
      return handlers[call](...args);
    });
  }
}
