import fs from 'fs';
import path from 'path';
import { isObject, namesOf, readJsonObject } from './files';
import type { HarnessHomes } from './homes';
import { parseJsonc } from './jsonc';
import { commandLine, folderKey, redactedAddress } from './redact';
import type { AgentConnection, ConnectionScope, ConnectionStatus, HarnessReader, HarnessStatus, ReaderErrorCode } from './types';

const HARNESS = 'opencode';
/** OpenCode's config file names, the .json spelling first since OpenCode reads that one when both exist. */
const CONFIG_FILES = ['opencode.json', 'opencode.jsonc'];
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

const idOf = (scope: ConnectionScope, name: string, folder?: string) => `${HARNESS}:${scope}:${folder ? `${folderKey(folder)}:` : ''}${name}`;

/** The servers of one config: under `mcp.servers` (OpenCode 2) or straight under `mcp` (OpenCode 1). */
function serversOf(config: Record<string, unknown>): Record<string, unknown> {
  const mcp = config.mcp;
  if (!isObject(mcp)) return {};
  return isObject(mcp.servers) ? mcp.servers : mcp;
}

function connectionsOf(config: Record<string, unknown>, scope: ConnectionScope, folder?: string): AgentConnection[] {
  const found: AgentConnection[] = [];
  for (const [name, raw] of Object.entries(serversOf(config))) {
    if (!isObject(raw)) continue;
    const base = { id: idOf(scope, name, folder), harness: HARNESS, name, scope, ...(folder && { folder }), status: raw.enabled === false ? 'off_in_agent' : 'not_checked' } as const;
    if (Array.isArray(raw.command) && raw.command.length) {
      const [program, ...args] = raw.command.map(String);
      found.push({ ...base, kind: 'mac', transport: 'stdio', command: commandLine(program, args), envNames: namesOf(raw.environment), headerNames: [] });
    } else if (typeof raw.url === 'string') {
      found.push({ ...base, kind: 'remote', transport: 'http', address: redactedAddress(raw.url), envNames: [], headerNames: namesOf(raw.headers) });
    }
  }
  return found;
}

const WORDS: [RegExp, ConnectionStatus][] = [
  [/needs?[ _-]?(auth|authentication|client[ _-]registration)|unauthori[sz]ed/i, 'needs_sign_in'],
  [/disabled/i, 'off_in_agent'],
  [/fail|error/i, 'failed'],
  [/connected/i, 'connected'],
];

/** What `opencode mcp list` says of each of these servers: the line that names one, read for its status word. */
export function parseOpenCodeMcpList(output: string, names: readonly string[]): Map<string, ConnectionStatus> {
  const found = new Map<string, ConnectionStatus>();
  for (const line of output.replace(ANSI, '').split(/\r?\n/)) {
    const words = line.split(/[\s[\]()]+/).filter(Boolean);
    const name = names.find((n) => words.includes(n));
    if (!name || found.has(name)) continue;
    const rest = line.slice(line.indexOf(name) + name.length);
    const status = WORDS.find(([pattern]) => pattern.test(rest))?.[1];
    if (status) found.set(name, status);
  }
  return found;
}

function existingFolder(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/**
 * OpenCode's connections: its global config, the file OPENCODE_CONFIG names, and each folder's
 * opencode.json, with the status `opencode mcp list` gives each (a private server of its own, so
 * the person's background service isn't touched). Its sign-ins (`auth.json`, `mcp-auth.json`) and
 * its service's password (`service.json`) are never opened.
 */
export function openCodeReader(homes: HarnessHomes): HarnessReader {
  return {
    harness: HARNESS,
    binary: 'opencode',
    ownEnv: ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'OPENCODE_CONFIG'],

    readFiles(folders) {
      let error: ReaderErrorCode | undefined;
      const connections: AgentConnection[] = [];
      const take = (dir: string, scope: ConnectionScope, folder?: string) => {
        for (const name of CONFIG_FILES) {
          const read = readJsonObject(path.join(dir, name), parseJsonc);
          if (read.kind === 'missing') continue;
          if (read.kind === 'error') error ??= read.code;
          else connections.push(...connectionsOf(read.value, scope, folder));
          return;
        }
      };
      take(homes.opencodeConfigDir, 'user');
      if (homes.opencodeConfigFile) {
        const read = readJsonObject(homes.opencodeConfigFile, parseJsonc);
        if (read.kind === 'error') error ??= read.code;
        if (read.kind === 'object') connections.push(...connectionsOf(read.value, 'user').filter((c) => !connections.some((k) => k.id === c.id)));
      }
      for (const folder of new Set(folders)) if (path.isAbsolute(folder) && existingFolder(folder)) take(folder, 'project', folder);
      return { connections, ...(error && { error }) };
    },

    async status(files, run): Promise<HarnessStatus> {
      const statuses = new Map<string, ConnectionStatus>();
      const shared = files.connections.filter((c) => !c.folder && c.status !== 'off_in_agent');
      if (!shared.length) return { statuses };
      const outcome = await run(['mcp', 'list', '--standalone'], homes.home);
      if (!outcome.ok) return { statuses, error: outcome.reason === 'timed_out' ? 'AGENT_CONNECTIONS_STATUS_TIMED_OUT' : 'AGENT_CONNECTIONS_STATUS_FAILED' };
      const listed = parseOpenCodeMcpList(outcome.output, shared.map((c) => c.name));
      for (const connection of shared) {
        const status = listed.get(connection.name);
        if (status) statuses.set(connection.id, status);
      }
      return { statuses };
    },
  };
}
