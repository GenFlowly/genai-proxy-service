import type { WebPreferences } from 'electron';
import type { LogFields } from '../runner/log';
import type { LocalServer } from '../runner/mcpServers';
import type { TestOutcome } from '../runner/mcp-bridge/localServer';
import type { SecretStore } from '../runner/secrets';
import type { Workspaces } from '../runner/workspaces';
import { isAllowedUrl, WEB_PREFERENCES } from './security';

/**
 * The channels of window.unbiaseCode, the bridge our site's Settings page gets in the main window.
 * preload.ts can't import this file (a sandboxed preload loads no files of ours), so it keeps a
 * copy that a test holds equal.
 */
export const BRIDGE_CHANNELS = {
  localSecrets: 'unbiase:local-secrets',
  setLocalSecret: 'unbiase:set-local-secret',
  forgetLocalSecret: 'unbiase:forget-local-secret',
  testLocalServer: 'unbiase:test-local-server',
  folders: 'unbiase:folders',
  changeFolder: 'unbiase:change-folder',
  forgetFolder: 'unbiase:forget-folder',
} as const;

/** The switch that tells the preload which origins are our site; the bridge is there only on them. */
export const APP_ORIGINS_SWITCH = '--unbiase-app-origins=';

export type BridgeCall = keyof typeof BRIDGE_CHANNELS;

/** The main window's page: sandboxed like every other, plus the preload that gives our site the bridge. */
export function mainWindowPreferences(preload: string, appOrigins: readonly string[]): WebPreferences {
  return { ...WEB_PREFERENCES, preload, additionalArguments: [`${APP_ORIGINS_SWITCH}${appOrigins.join(',')}`] };
}

export interface SettingsBridgeDeps {
  /** The account's local servers, from our app. */
  localServers(): Promise<LocalServer[]>;
  secrets: SecretStore;
  /** The Mac app's own window for typing a secret; null when the person cancels. */
  askSecret(request: { server: string; name: string }): Promise<string | null>;
  test(server: LocalServer): Promise<TestOutcome>;
  workspaces: Workspaces;
  /** The Mac's folder picker for a workspace; null when the person cancels. */
  chooseFolder(workspace: string): Promise<string | null>;
  folderExists(folder: string): boolean;
  log(event: string, fields: LogFields): void;
}

const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_ID = 200;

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
  // A second Set… for the same secret while its window is open gets the same answer, not a second window.
  const asking = new Map<string, Promise<boolean>>();

  return {
    localSecrets: async () => {
      const servers = await deps.localServers();
      return Object.fromEntries(await Promise.all(servers.map(async (server) => [
        server.id,
        await Promise.all(server.secretNames.map(async (name) => ({ name, set: (await deps.secrets.get(server.id, name)) !== null }))),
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
  };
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

export interface BridgeIpc {
  handle(channel: string, listener: (event: BridgeEvent, ...args: unknown[]) => unknown): void;
}

/** Answers the bridge's calls, refusing any that didn't come from our Settings page. */
export function registerSettingsBridge(
  ipc: BridgeIpc,
  handlers: Record<BridgeCall, (...args: unknown[]) => Promise<unknown>>,
  allowed: (event: BridgeEvent) => boolean,
): void {
  for (const call of Object.keys(BRIDGE_CHANNELS) as BridgeCall[]) {
    ipc.handle(BRIDGE_CHANNELS[call], (event, ...args) => {
      if (!allowed(event)) throw new Error('Refused: only our own pages in the window may ask.');
      return handlers[call](...args);
    });
  }
}
