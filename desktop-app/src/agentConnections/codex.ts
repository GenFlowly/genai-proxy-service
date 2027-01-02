import path from 'path';
import { isObject, namesOf, readConfig, stringList } from './files';
import { AGENT_HOME_ENV, type AgentHomes } from '../agentHomes';
import { commandLine, redactedAddress } from './redact';
import { parseToml } from './toml';
import type { AgentConnection, ConnectionStatus, HarnessReader, HarnessStatus } from './types';

const HARNESS = 'codex';

const idOf = (name: string) => `${HARNESS}:user:${name}`;

/** What `codex mcp list --json` says of one server: whether it is on, why not, and its sign-in. Its transport (which carries the env values) is never read. */
function statusOf(entry: Record<string, unknown>): ConnectionStatus {
  if (entry.enabled === false) return entry.disabled_reason ? 'blocked_by_policy' : 'off_in_agent';
  if (entry.auth_status === 'not_logged_in') return 'needs_sign_in';
  if (entry.auth_status === 'o_auth') return 'connected';
  return 'not_checked';
}

/** The status per server name in `codex mcp list --json`. Only the name, `enabled`, `disabled_reason` and `auth_status` are read. */
export function parseCodexMcpList(output: string): Map<string, ConnectionStatus> | null {
  const start = output.indexOf('[');
  if (start < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(start));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const found = new Map<string, ConnectionStatus>();
  for (const entry of parsed) {
    if (isObject(entry) && typeof entry.name === 'string') found.set(entry.name, statusOf(entry));
  }
  return found;
}

/**
 * Codex's connections: `[mcp_servers.<name>]` in its config.toml (CODEX_HOME), with the status
 * `codex mcp list --json` gives each. Codex doesn't connect to a server to list it, so a server
 * without a sign-in of its own stays not checked. Its sign-in (`auth.json`) is never opened.
 */
export function codexReader(homes: AgentHomes): HarnessReader {
  return {
    harness: HARNESS,
    binary: 'codex',
    ownEnv: AGENT_HOME_ENV.codex,

    readFiles() {
      const read = readConfig(path.join(homes.codex, 'config.toml'));
      if (read.kind === 'missing') return { connections: [] };
      if (read.kind === 'error') return { connections: [], error: read.code };
      let malformed = false;
      const servers = parseToml(read.text, () => {
        malformed = true;
      }).mcp_servers;
      const connections: AgentConnection[] = [];
      const error = malformed ? { error: 'AGENT_CONNECTIONS_FILE_UNREADABLE' as const } : {};
      if (!isObject(servers)) return { connections, ...error };
      for (const [name, raw] of Object.entries(servers)) {
        if (!isObject(raw)) continue;
        const base = { id: idOf(name), harness: HARNESS, name, scope: 'user', status: raw.enabled === false ? 'off_in_agent' : 'not_checked' } as const;
        if (typeof raw.command === 'string') {
          connections.push({
            ...base, kind: 'mac', transport: 'stdio', command: commandLine(raw.command, Array.isArray(raw.args) ? raw.args.map(String) : []),
            envNames: [...new Set([...namesOf(raw.env), ...stringList(raw.env_vars)])], headerNames: [],
          });
        } else if (typeof raw.url === 'string') {
          connections.push({
            ...base, kind: 'remote', transport: 'http', address: redactedAddress(raw.url),
            envNames: typeof raw.bearer_token_env_var === 'string' ? [raw.bearer_token_env_var] : [],
            headerNames: [...new Set([...namesOf(raw.http_headers), ...namesOf(raw.env_http_headers)])],
          });
        }
      }
      return { connections, ...error };
    },

    async status(files, run): Promise<HarnessStatus> {
      const statuses = new Map<string, ConnectionStatus>();
      if (!files.connections.length) return { statuses };
      const outcome = await run(['mcp', 'list', '--json'], homes.home);
      if (!outcome.ok) return { statuses, error: outcome.reason === 'timed_out' ? 'AGENT_CONNECTIONS_STATUS_TIMED_OUT' : 'AGENT_CONNECTIONS_STATUS_FAILED' };
      const listed = parseCodexMcpList(outcome.output);
      if (!listed) return { statuses, error: 'AGENT_CONNECTIONS_STATUS_FAILED' };
      for (const connection of files.connections) {
        const status = listed.get(connection.name);
        if (status) statuses.set(connection.id, status);
      }
      return { statuses };
    },
  };
}
