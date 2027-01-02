import fs from 'fs';
import path from 'path';
import type { AgentConnectionsForRun } from '../adapters/types';
import { isObject, namesOf, readJsonObject, stringList } from './files';
import { AGENT_HOME_ENV, type AgentHomes } from '../agentHomes';
import { commandLine, folderKey, redactedAddress } from './redact';
import type { AgentConnection, ConnectionScope, ConnectionStatus, HarnessFiles, HarnessReader, HarnessStatus, ReaderErrorCode, StatusRunner, ToolPermission } from './types';

const HARNESS = 'claude-code';
/** Where an administrator's policy for Claude Code lives on a Mac (managed-settings.json, managed-mcp.json). */
export const CLAUDE_CODE_MANAGED_DIR = '/Library/Application Support/ClaudeCode';
/** The prefix Claude Code lists a connector of the person's Claude account under. */
export const ACCOUNT_PREFIX = 'claude.ai ';
export const CHROME_NAME = 'Claude in Chrome';
/** The most folders whose own entries get a status run each; the rest stay not checked. */
export const MAX_STATUS_FOLDERS = 16;
/** How many status runs go at once. */
const PARALLEL_RUNS = 4;

/** A rule of allowedMcpServers or deniedMcpServers, as Claude Code's settings write them. */
interface PolicyRule {
  serverName?: string;
  serverCommand?: string[];
  serverUrl?: string;
}

interface Policy {
  allowed: PolicyRule[] | null;
  denied: PolicyRule[];
}

/** A server's definition as the readers keep it, before it becomes a connection. */
interface Definition {
  name: string;
  scope: ConnectionScope;
  folder?: string;
  plugin?: string;
  raw: Record<string, unknown>;
}

const idOf = (scope: ConnectionScope, name: string, folder?: string) => `${HARNESS}:${scope}:${folder ? `${folderKey(folder)}:` : ''}${name}`;

/** Claude in Chrome's id: turned off for Unbiase runs, a run starts without `--chrome`. */
export const CHROME_ID = idOf('app', 'chrome');

/**
 * Whether Claude in Chrome is on for the person, as Claude Code itself has it when they start it on
 * its own: only once they turned "Enabled by default" on (`/chrome`, or "Yes" to its "extension
 * detected" question). Unset, interactive Claude Code asks first and `claude -p` never connects, so
 * an installed extension alone is not on. The page's status and the run's `--chrome` both come from here.
 */
export function claudeCodeChromeOn(root: Record<string, unknown>): boolean {
  return root.claudeInChromeDefaultEnabled === true;
}

/** A folder by the path given and by its real path. */
function ownPaths(folder: string): string[] {
  const paths = [path.resolve(folder)];
  try {
    paths.push(fs.realpathSync(folder));
  } catch {
    // A folder that is gone is looked up by its path alone.
  }
  return [...new Set(paths)];
}

/** The folder and every folder above it, by the path given and by its real path. */
function folderAndParents(folder: string): string[] {
  const found = new Set<string>();
  for (const start of ownPaths(folder)) {
    for (let dir = start; ; dir = path.dirname(dir)) {
      found.add(dir);
      if (path.dirname(dir) === dir) break;
    }
  }
  return [...found];
}

/**
 * Whether the person told Claude Code to trust this folder (its "trust this folder" question,
 * answered for it or a folder above it). `claude -p` never asks, and would run an untrusted folder's
 * own hooks, settings and `.mcp.json` servers.
 */
export function folderTrusted(root: Record<string, unknown>, folder: string): boolean {
  const projects = isObject(root.projects) ? root.projects : {};
  return folderAndParents(folder).some((dir) => {
    const project = projects[dir];
    return isObject(project) && project.hasTrustDialogAccepted === true;
  });
}

/** Which of two entries of one name Claude Code uses in a folder: a folder's own over its checked-in file over the user's list. */
const PRECEDENCE: Record<ConnectionScope, number> = { folder: 0, project: 1, user: 2, plugin: 3, managed: 4, account: 5, app: 6 };

/**
 * The names `deniedMcpServers` needs for a run in `folder`: for each name, the entry Claude Code
 * uses there (the deepest folder's, then by PRECEDENCE), denied when the person turned that entry
 * off. An account connector the files don't list yet is named by its id.
 */
/**
 * Claude Code's name for an MCP server in its tools' names: `mcp__<server>__<tool>`, the server's name
 * with every character but letters, digits, `_` and `-` as `_` (`claude.ai Gmail` → `claude_ai_Gmail`).
 */
export function toolPrefix(serverName: string): string {
  return `mcp__${serverName.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
}

/** The server name Claude Code gives Claude in Chrome's tools. */
export const CHROME_SERVER = 'claude-in-chrome';

/** A tool's name as the MCP specification allows one (the page keeps no other): no comma, the flag's separator, no space, no rule syntax. */
const PLAIN_TOOL = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * The person's Allow and Off for the tools of the connections a run in `folder` has, as Claude Code's
 * tool names. A connection turned off gives none (its server isn't there); Ask gives none (the agent asks).
 */
function toolRules(connections: readonly AgentConnection[], folder: string, off: ReadonlySet<string>, permissions: ReadonlyMap<string, Record<string, ToolPermission>>): { allowedTools: string[]; disallowedTools: string[] } {
  const used = new Map([...applying(connections, folder).values()].map((c) => [c.id, c]));
  const allowedTools = new Set<string>();
  const disallowedTools = new Set<string>();
  for (const [id, byTool] of permissions) {
    if (off.has(id)) continue;
    const connection = used.get(id) ?? connections.find((c) => c.id === id && (c.kind === 'account' || c.kind === 'chrome'));
    // An account connector only the status run found is known by its id alone, as deniedNames reads it.
    const accountName = id.startsWith(`${HARNESS}:account:`) ? id.slice(`${HARNESS}:account:`.length) : '';
    const server = connection ? (connection.kind === 'chrome' ? CHROME_SERVER : connection.name) : (accountName.startsWith(ACCOUNT_PREFIX) ? accountName : '');
    if (!server) continue;
    const prefix = toolPrefix(server);
    for (const [tool, permission] of Object.entries(byTool)) {
      if (!PLAIN_TOOL.test(tool)) continue;
      if (permission === 'allow') allowedTools.add(`${prefix}${tool}`);
      else if (permission === 'off') disallowedTools.add(`${prefix}${tool}`);
    }
  }
  return { allowedTools: [...allowedTools].sort(), disallowedTools: [...disallowedTools].sort() };
}

/** The entry of each name that a run in `folder` has: a folder's own over a user-level one, the nearest folder first. */
function applying(connections: readonly AgentConnection[], folder: string): Map<string, AgentConnection> {
  const here = new Set(folderAndParents(folder));
  /** How deep the entry's folder is when it is the run's folder or one above it; -1 for an entry of no folder, null for another folder's. */
  const depth = (c: AgentConnection): number | null => {
    if (!c.folder) return -1;
    const matched = ownPaths(c.folder).filter((dir) => here.has(dir));
    return matched.length ? Math.max(...matched.map((dir) => dir.length)) : null;
  };
  const applies = connections.filter((c) => c.kind !== 'chrome' && depth(c) !== null);
  const used = new Map<string, AgentConnection>();
  for (const c of [...applies].sort((a, b) => PRECEDENCE[a.scope] - PRECEDENCE[b.scope] || depth(b)! - depth(a)!)) {
    if (!used.has(c.name)) used.set(c.name, c);
  }
  return used;
}

function deniedNames(connections: readonly AgentConnection[], folder: string, off: ReadonlySet<string>): string[] {
  const used = applying(connections, folder);
  const names = [...used.values()].filter((c) => off.has(c.id)).map((c) => c.name);
  const accountPrefix = `${HARNESS}:account:`;
  for (const id of off) {
    if (!id.startsWith(accountPrefix)) continue;
    const name = id.slice(accountPrefix.length);
    if (name.startsWith(ACCOUNT_PREFIX) && !used.has(name)) names.push(name);
  }
  return [...new Set(names)];
}

function rules(value: unknown): PolicyRule[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).map((rule) => ({
    ...(typeof rule.serverName === 'string' && { serverName: rule.serverName }),
    ...(Array.isArray(rule.serverCommand) && { serverCommand: stringList(rule.serverCommand) }),
    ...(typeof rule.serverUrl === 'string' && { serverUrl: rule.serverUrl }),
  }));
}

const wildcard = (pattern: string) => new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);

function matches(rule: PolicyRule, name: string, command: string[] | null, url: string | null): boolean {
  if (rule.serverName !== undefined) return rule.serverName === name;
  if (rule.serverCommand !== undefined) return !!command && command.length === rule.serverCommand.length && command.every((part, i) => part === rule.serverCommand![i]);
  if (rule.serverUrl !== undefined) return !!url && wildcard(rule.serverUrl).test(url);
  return false;
}

/** Whether Claude Code's policy (deniedMcpServers wins; an allowedMcpServers list allows only what it names) leaves this server out. */
function blocked(policy: Policy, name: string, raw: Record<string, unknown>): boolean {
  const command = typeof raw.command === 'string' ? [raw.command, ...stringList(raw.args)] : null;
  const url = typeof raw.url === 'string' ? raw.url : null;
  if (policy.denied.some((rule) => matches(rule, name, command, url))) return true;
  return policy.allowed !== null && !policy.allowed.some((rule) => matches(rule, name, command, url));
}

function connectionOf(definition: Definition, policy: Policy): AgentConnection | null {
  const { name, scope, folder, plugin, raw } = definition;
  const base = { id: idOf(scope, name, folder), harness: HARNESS, name, scope, ...(folder && { folder }), ...(plugin && { plugin }) } as const;
  const status: ConnectionStatus = blocked(policy, name, raw) ? 'blocked_by_policy' : 'not_checked';
  const kind = plugin ? 'plugin' : undefined;
  if (typeof raw.command === 'string') {
    return {
      ...base, kind: kind ?? 'mac', transport: 'stdio', command: commandLine(raw.command, Array.isArray(raw.args) ? raw.args.map(String) : []),
      envNames: namesOf(raw.env), headerNames: [], status,
    };
  }
  if (typeof raw.url === 'string') {
    const transport = raw.type === 'sse' ? 'sse' : 'http';
    return { ...base, kind: kind ?? 'remote', transport, address: redactedAddress(raw.url), envNames: [], headerNames: namesOf(raw.headers), status };
  }
  return null;
}

function definitionsIn(servers: unknown, scope: ConnectionScope, extra: { folder?: string; plugin?: string } = {}): Definition[] {
  if (!isObject(servers)) return [];
  return Object.entries(servers).filter((entry): entry is [string, Record<string, unknown>] => isObject(entry[1])).map(([name, raw]) => ({ name, scope, raw, ...extra }));
}

/** A plugin's servers: its `.mcp.json`, and `mcpServers` in its plugin.json (an object, or a file in the plugin's folder). */
function pluginDefinitions(installPath: string, plugin: string, note: (code: ReaderErrorCode) => void, folder?: string): Definition[] {
  const name = `plugin:${plugin}:`;
  const found: Definition[] = [];
  const take = (servers: unknown) => {
    for (const d of definitionsIn(servers, 'plugin', { plugin, ...(folder && { folder }) })) found.push({ ...d, name: `${name}${d.name}` });
  };
  const fromFile = (file: string) => {
    const read = readJsonObject(file);
    if (read.kind === 'error') note(read.code);
    if (read.kind === 'object') take(isObject(read.value.mcpServers) ? read.value.mcpServers : read.value);
  };
  fromFile(path.join(installPath, '.mcp.json'));
  const manifest = readJsonObject(path.join(installPath, '.claude-plugin', 'plugin.json'));
  if (manifest.kind === 'error') note(manifest.code);
  if (manifest.kind === 'object') {
    const servers = manifest.value.mcpServers;
    if (isObject(servers)) take(servers);
    else if (typeof servers === 'string') {
      const file = path.resolve(installPath, servers);
      if (file.startsWith(`${installPath}${path.sep}`)) fromFile(file);
    }
  }
  return found;
}

/** A line of `claude mcp list`: `<name>: <command or address> - <mark> <words>`. */
const LIST_LINE = /^(.+?): (.*) - (✔|✘|!|⏸|⊘|-) (.*)$/u;
const MARKS: Record<string, ConnectionStatus> = { '✔': 'connected', '✘': 'failed', '!': 'needs_sign_in', '⏸': 'pending_approval', '⊘': 'off_in_agent', '-': 'not_checked' };

/** What `claude mcp list` says of each server, by the name it lists it under. Nothing else of its output is kept. */
export function parseClaudeMcpList(output: string): Map<string, ConnectionStatus> {
  const found = new Map<string, ConnectionStatus>();
  for (const line of output.split(/\r?\n/)) {
    const match = LIST_LINE.exec(line.trim());
    if (match) found.set(match[1], MARKS[match[3]]);
  }
  return found;
}

/** The folders whose own entries count: Claude Code's projects and the app's workspaces, each once, that exist. */
function folderList(projects: Record<string, unknown>, folders: readonly string[]): string[] {
  const all = [...Object.keys(projects), ...folders].filter((folder) => path.isAbsolute(folder));
  return [...new Set(all)].filter((folder) => {
    try {
      return fs.statSync(folder).isDirectory();
    } catch {
      return false;
    }
  });
}

async function inTurns<T>(items: readonly T[], width: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(width, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  }));
}

/**
 * Claude Code's connections: the user-level and per-folder entries of its `.claude.json`, each
 * folder's `.mcp.json`, the installed plugins' servers, an administrator's managed servers, the
 * account's connectors and Claude in Chrome, with the status Claude Code's own `claude mcp list`
 * gives each. Its sign-ins (the "Claude Code-credentials" Keychain item, `.credentials.json`) are
 * never opened.
 */
export function claudeCodeReader(homes: AgentHomes, managedDir = CLAUDE_CODE_MANAGED_DIR): HarnessReader {
  const readFiles = (folders: readonly string[]): { files: HarnessFiles; root: Record<string, unknown> } => {
    let error: ReaderErrorCode | undefined;
    const note = (code: ReaderErrorCode) => {
      error ??= code;
    };
    const config = readJsonObject(homes.claudeJson);
    if (config.kind === 'error') note(config.code);
    const root = config.kind === 'object' ? config.value : {};
    const projects = isObject(root.projects) ? root.projects : {};
    const policy: Policy = { allowed: null, denied: [] };
    for (const file of [path.join(homes.claudeCode, 'settings.json'), path.join(managedDir, 'managed-settings.json')]) {
      const read = readJsonObject(file);
      if (read.kind === 'error') note(read.code);
      if (read.kind !== 'object') continue;
      policy.denied.push(...rules(read.value.deniedMcpServers));
      if (Array.isArray(read.value.allowedMcpServers)) policy.allowed = [...(policy.allowed ?? []), ...rules(read.value.allowedMcpServers)];
    }

    const definitions: Definition[] = [...definitionsIn(root.mcpServers, 'user')];
    const managed = readJsonObject(path.join(managedDir, 'managed-mcp.json'));
    if (managed.kind === 'error') note(managed.code);
    if (managed.kind === 'object') definitions.push(...definitionsIn(managed.value.mcpServers, 'managed'));
    for (const folder of folderList(projects, folders)) {
      const project = projects[folder];
      if (isObject(project)) definitions.push(...definitionsIn(project.mcpServers, 'folder', { folder }));
      const checkedIn = readJsonObject(path.join(folder, '.mcp.json'));
      if (checkedIn.kind === 'error') note(checkedIn.code);
      if (checkedIn.kind === 'object') definitions.push(...definitionsIn(checkedIn.value.mcpServers, 'project', { folder }));
    }

    const settings = readJsonObject(path.join(homes.claudeCode, 'settings.json'));
    const enabled = settings.kind === 'object' && isObject(settings.value.enabledPlugins) ? settings.value.enabledPlugins : {};
    const installed = readJsonObject(path.join(homes.claudeCode, 'plugins', 'installed_plugins.json'));
    if (installed.kind === 'error') note(installed.code);
    const plugins = installed.kind === 'object' && isObject(installed.value.plugins) ? installed.value.plugins : {};
    for (const [key, installs] of Object.entries(plugins)) {
      if (enabled[key] === false || !Array.isArray(installs)) continue;
      const plugin = key.split('@')[0];
      for (const install of installs.filter(isObject)) {
        if (typeof install.installPath !== 'string' || !path.isAbsolute(install.installPath)) continue;
        const folder = install.scope !== 'user' && typeof install.projectPath === 'string' ? install.projectPath : undefined;
        definitions.push(...pluginDefinitions(install.installPath, plugin, note, folder));
      }
    }

    const connections: AgentConnection[] = [];
    const seen = new Set<string>();
    for (const definition of definitions) {
      const connection = connectionOf(definition, policy);
      if (!connection || seen.has(connection.id)) continue;
      seen.add(connection.id);
      connections.push(connection);
    }
    for (const name of stringList(root.claudeAiMcpEverConnected)) {
      if (!name.startsWith(ACCOUNT_PREFIX) || seen.has(idOf('account', name))) continue;
      seen.add(idOf('account', name));
      connections.push({ id: idOf('account', name), harness: HARNESS, name, kind: 'account', scope: 'account', envNames: [], headerNames: [], status: 'not_checked' });
    }
    if (root.cachedChromeExtensionInstalled === true) {
      connections.push({
        id: CHROME_ID, harness: HARNESS, name: CHROME_NAME, kind: 'chrome', scope: 'app', envNames: [], headerNames: [],
        status: claudeCodeChromeOn(root) ? 'connected' : 'off_in_agent',
      });
    }
    return { files: { connections, ...(error && { error }) }, root };
  };
  return {
    harness: HARNESS,
    binary: 'claude',
    ownEnv: AGENT_HOME_ENV['claude-code'],

    readFiles(folders) {
      return readFiles(folders).files;
    },

    /**
     * What a run in `folder` takes from the person's own Claude Code: every connection but the ones
     * turned off (`off`, by id), Claude in Chrome when it is on for them and not turned off, and the
     * folder's own settings only when Claude Code trusts it. Nothing of the files is kept or logged.
     */
    forRun(folder, off, permissions = new Map()): AgentConnectionsForRun {
      const { files: { connections }, root } = readFiles([folder]);
      return {
        deniedServerNames: deniedNames(connections, folder, off),
        chrome: claudeCodeChromeOn(root) && !off.has(CHROME_ID),
        folderTrusted: folderTrusted(root, folder),
        ...toolRules(connections, folder, off, permissions),
      };
    },

    /**
     * `claude mcp list` once in the home folder and once in each folder with entries of its own. A
     * folder's entry shadows a user-level one of the same name there, so a user-level entry takes its
     * status from a run where nothing shadows it.
     */
    async status(files: HarnessFiles, run: StatusRunner): Promise<HarnessStatus> {
      const statuses = new Map<string, ConnectionStatus>();
      const known = new Set(files.connections.map((c) => c.id));
      const found: AgentConnection[] = [];
      let error: HarnessStatus['error'];
      const checked = files.connections.filter((c) => c.kind !== 'chrome' && c.status !== 'blocked_by_policy');
      const ownNames = new Map<string, Set<string>>();
      for (const connection of checked) {
        if (connection.folder) ownNames.set(connection.folder, (ownNames.get(connection.folder) ?? new Set()).add(connection.name));
      }
      const cwds = [...new Set([homes.home, ...[...ownNames.keys()].slice(0, MAX_STATUS_FOLDERS)])];
      const listed = new Map<string, Map<string, ConnectionStatus>>();
      await inTurns(cwds, PARALLEL_RUNS, async (cwd) => {
        const outcome = await run(['mcp', 'list'], cwd);
        if (outcome.ok) listed.set(cwd, parseClaudeMcpList(outcome.output));
        else error ??= outcome.reason === 'timed_out' ? 'AGENT_CONNECTIONS_STATUS_TIMED_OUT' : 'AGENT_CONNECTIONS_STATUS_FAILED';
      });
      for (const connection of checked) {
        const status = connection.folder
          ? listed.get(connection.folder)?.get(connection.name)
          : cwds.filter((cwd) => !ownNames.get(cwd)?.has(connection.name)).map((cwd) => listed.get(cwd)?.get(connection.name)).find(Boolean);
        if (status) statuses.set(connection.id, status);
      }
      const accounts = cwds.map((cwd) => listed.get(cwd)).find(Boolean) ?? new Map<string, ConnectionStatus>();
      for (const [name, status] of accounts) {
        if (!name.startsWith(ACCOUNT_PREFIX)) continue;
        const id = idOf('account', name);
        statuses.set(id, status);
        if (!known.has(id)) found.push({ id, harness: HARNESS, name, kind: 'account', scope: 'account', envNames: [], headerNames: [], status });
      }
      return { statuses, found, ...(error && { error }) };
    },
  };
}
