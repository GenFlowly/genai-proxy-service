import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startCli, cliEnv } from '../cliProcess';
import { EventQueue } from '../queue';
import { resolveCli } from '../shellPath';
import { Adapter, AdapterErrorCode, AgentEvent, AgentRun, CheckResult, McpStdioServer, PermissionLevel, RunResult, StartOptions } from '../types';
import { ClaudeCodeParser, UnsupportedOutput } from './parser';

const ID = 'claude-code';
const NAME = 'Claude Code';
const BINARY = 'claude';

/**
 * What each permission level lets Claude Code do (UA-116). --tools decides which tools exist at
 * all, so a level can't be talked past; never bypassPermissions or --dangerously-skip-permissions.
 */
export const LEVEL_FLAGS: Record<PermissionLevel, string[]> = {
  read: ['--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk'],
  edit: ['--tools', 'Read,Edit,Write,Glob,Grep', '--permission-mode', 'acceptEdits'],
  edit_and_run: ['--tools', 'Read,Edit,Write,Glob,Grep,Bash', '--permission-mode', 'acceptEdits'],
};

/** Tools a level lets run without asking, before the job's MCP servers are added. */
const LEVEL_ALLOWED: Record<PermissionLevel, string[]> = { read: [], edit: [], edit_and_run: ['Bash'] };

/** Where a command may connect at "Edit files and run commands": package registries and GitHub (UA-163). */
export const COMMAND_DOMAINS = [
  'registry.npmjs.org', 'registry.yarnpkg.com',
  'pypi.org', 'files.pythonhosted.org',
  'crates.io', 'index.crates.io', 'static.crates.io',
  'proxy.golang.org', 'sum.golang.org',
  'rubygems.org',
  'github.com', '*.github.com', '*.githubusercontent.com',
];

/**
 * The cache folder sandboxed commands share: package managers download into it instead of the
 * person's own caches, so nothing a command writes reaches their work outside our app.
 */
export function commandCacheFolder(home: string): string {
  return path.join(home, 'Library', 'Caches', 'Unbiase Code', 'commands');
}

/** The package managers' cache settings, pointed into commandCacheFolder. */
export function commandCacheEnv(home: string): Record<string, string> {
  const at = (name: string) => path.join(commandCacheFolder(home), name);
  return {
    npm_config_cache: at('npm'),
    npm_config_store_dir: at('pnpm'),
    YARN_CACHE_FOLDER: at('yarn'),
    PIP_CACHE_DIR: at('pip'),
    GOCACHE: at('go-build'),
    GOMODCACHE: at('go-mod'),
  };
}

/** Saved credentials in the home folder that a command may not read. */
const CREDENTIAL_PATHS = ['.ssh', '.aws', '.config/gh', '.gnupg', '.netrc', '.docker', '.kube'];

/**
 * At "Edit files and run commands" every command runs in Claude Code's macOS sandbox (UA-163): it
 * writes only in the folder, its own temporary folder and commandCacheFolder, connects only to
 * COMMAND_DOMAINS and reads no saved credentials. No command may leave the sandbox, and a sandbox that
 * can't start ends the run instead of running commands unsandboxed.
 */
export function commandSandbox(home: string): { sandbox: Record<string, unknown> } {
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: COMMAND_DOMAINS },
      filesystem: {
        allowWrite: [commandCacheFolder(home)],
        denyRead: CREDENTIAL_PATHS.map((name) => path.join(home, name)),
      },
    },
  };
}

/** The job's MCP setup, in Claude Code's --mcp-config format. */
export const MCP_CONFIG_FILE = 'claude-code.mcp.json';

export function mcpConfig(servers: McpStdioServer[]): { mcpServers: Record<string, unknown> } {
  return {
    mcpServers: Object.fromEntries(servers.map((s) => [s.name, { type: 'stdio', command: s.command, args: s.args, ...(s.env && { env: s.env }) }])),
  };
}

/**
 * Each level said in words too, so the agent answers within it instead of trying tools it won't
 * get (UA-121: told nothing, a read-only run spent its turns on refused edits and commands).
 */
export const LEVEL_NOTES: Record<PermissionLevel, string> = {
  read: "In this run you can only read and search files. You can't edit files or run commands. If the task needs either, say what you would do instead of trying.",
  edit: "In this run you can read and edit files, but you can't run commands. If the task needs a command, say which one instead of trying.",
  edit_and_run: "In this run you can read and edit files and run commands. Commands run in a sandbox: they can change files only in this folder and their own temporary folder, connect only to package registries and GitHub, and can't read saved credentials such as SSH keys. If a command is blocked, say so instead of looking for a way around it.",
};

/**
 * None of the person's own Claude Code settings or MCP servers: our app decides what it may do.
 * --strict-mcp-config keeps every MCP server but the job's out, even with none.
 */
const ISOLATED = ['--setting-sources', '', '--strict-mcp-config', '--no-session-persistence'];

const MESSAGES: Record<AdapterErrorCode, (params: Record<string, string>) => string> = {
  CODING_AGENT_CLI_MISSING: () => `${NAME} isn't installed on this Mac. Install it (claude.com/claude-code), then try again.`,
  CODING_AGENT_CLI_SIGNED_OUT: () => `${NAME} isn't signed in on this Mac. Run "claude" in Terminal and sign in, then try again.`,
  CODING_AGENT_MODEL_UNKNOWN: (p) => `${NAME} doesn't know the model "${p.model}". Choose another model in the step.`,
  CODING_AGENT_UNSUPPORTED_VERSION: (p) => `This version of ${NAME}${p.version ? ` (${p.version})` : ''} isn't supported yet. Update Unbiase Code.`,
  CODING_AGENT_FAILED: () => `${NAME} stopped with an error.`,
};

function problem(code: AdapterErrorCode, params: Record<string, string> = {}) {
  return { code, params: { agent: NAME, ...params }, message: MESSAGES[code](params) };
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 15_000, env }, (error, stdout) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException).code === 'number' ? Number((error as NodeJS.ErrnoException).code) : 1) : 0;
      resolve({ code, stdout: stdout ?? '' });
    });
  });
}

function isLoggedIn(authStatus: string): boolean {
  try {
    return JSON.parse(authStatus).loggedIn === true;
  } catch {
    return false;
  }
}

/** A run that never started: the CLI isn't there. */
function failedRun(code: AdapterErrorCode, params: Record<string, string>): AgentRun {
  const queue = new EventQueue<AgentEvent>();
  queue.push({ type: 'error', code, text: MESSAGES[code](params) });
  queue.end();
  return { events: queue, result: Promise.resolve({ status: 'failed', exitCode: null, error: { code, params: { agent: NAME, ...params } } }), stop: async () => undefined };
}

/** Claude Code's own variables, which a person may set for it: their key, their config folder. */
const OWN_ENV = ['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR'];

/** `passEnv`: more variables the CLI gets, for tests (the fake CLI's fixture). */
export function createClaudeCodeAdapter(options: { isPackaged: boolean; passEnv?: readonly string[] }): Adapter {
  const passEnv = [...OWN_ENV, ...(options.passEnv ?? [])];
  const args = (start: StartOptions): string[] => {
    const servers = start.mcp?.servers ?? [];
    // The job's servers were chosen in our app, so their tools run without asking, at any level.
    const allowed = [...LEVEL_ALLOWED[start.level], ...servers.map((s) => `mcp__${s.name}`)];
    return [
    '-p', start.prompt,
    '--output-format', 'stream-json', '--verbose',
    ...ISOLATED,
    ...LEVEL_FLAGS[start.level],
    ...(allowed.length ? ['--allowedTools', allowed.join(',')] : []),
    ...(start.mcp && servers.length ? ['--mcp-config', path.join(start.mcp.dir, MCP_CONFIG_FILE)] : []),
    ...(start.level === 'edit_and_run' ? ['--settings', JSON.stringify(commandSandbox(os.homedir()))] : []),
    '--append-system-prompt', LEVEL_NOTES[start.level],
    ...(start.model ? ['--model', start.model] : []),
    ...(start.maxTurns ? ['--max-turns', String(start.maxTurns)] : []),
    ...(start.maxBudgetUsd ? ['--max-budget-usd', String(start.maxBudgetUsd)] : []),
    ];
  };

  return {
    id: ID,
    name: NAME,
    args,

    async check(): Promise<CheckResult> {
      const { file, searchPath } = await resolveCli(ID, BINARY, options.isPackaged);
      if (!file) return { installed: false, problem: problem('CODING_AGENT_CLI_MISSING') };
      const env = cliEnv(searchPath, passEnv);
      const version = /(\d+\.\d+\.\d+)/.exec((await run(file, ['--version'], env)).stdout)?.[1];
      // `claude auth status` prints JSON and exits 1 when signed out; it also prints the email, which isn't kept.
      const signedIn = isLoggedIn((await run(file, ['auth', 'status'], env)).stdout);
      return { installed: true, version, signedIn, ...(!signedIn && { problem: problem('CODING_AGENT_CLI_SIGNED_OUT') }) };
    },

    async start(start: StartOptions): Promise<AgentRun> {
      const { file, searchPath } = await resolveCli(ID, BINARY, options.isPackaged);
      if (!file) return failedRun('CODING_AGENT_CLI_MISSING', {});
      if (start.mcp?.servers.length) {
        fs.writeFileSync(path.join(start.mcp.dir, MCP_CONFIG_FILE), JSON.stringify(mcpConfig(start.mcp.servers), null, 2), { mode: 0o600 });
      }
      const env = { ...cliEnv(searchPath, passEnv), ...(start.level === 'edit_and_run' && commandCacheEnv(os.homedir())) };
      const cli = startCli(file, args(start), { cwd: start.folder, env });
      const parser = new ClaudeCodeParser(start.mcp?.servers ?? []);
      const queue = new EventQueue<AgentEvent>();
      let unsupported = false;

      const result = (async (): Promise<RunResult> => {
        try {
          return await pump();
        } finally {
          queue.end();
        }
      })();

      async function pump(): Promise<RunResult> {
        for await (const line of cli.lines) {
          let events: AgentEvent[];
          try {
            events = parser.line(line);
          } catch (error) {
            if (!(error instanceof UnsupportedOutput)) throw error;
            unsupported = true;
            const params = { agent: NAME, ...(parser.version && { version: parser.version }) };
            queue.push({ type: 'error', code: 'CODING_AGENT_UNSUPPORTED_VERSION', text: MESSAGES.CODING_AGENT_UNSUPPORTED_VERSION(params) });
            await cli.stop();
            break;
          }
          for (const event of events) queue.push(event);
        }
        const exit = await cli.exited;
        const base = { exitCode: exit.code, ...(parser.finalAnswer !== undefined && { finalAnswer: parser.finalAnswer }), ...(parser.usage && { usage: parser.usage }) };
        if (unsupported) {
          return { ...base, status: 'failed', error: { code: 'CODING_AGENT_UNSUPPORTED_VERSION', params: { agent: NAME, ...(parser.version && { version: parser.version }) } } };
        }
        if (cli.stopping) return { ...base, status: 'stopped' };
        if (parser.error) {
          const params: Record<string, string> = { agent: NAME, ...(parser.error.code === 'CODING_AGENT_MODEL_UNKNOWN' && start.model && { model: start.model }) };
          return { ...base, status: 'failed', error: { code: parser.error.code, params } };
        }
        if (parser.sawResult && !parser.isError && exit.code === 0) return { ...base, status: 'finished' };
        const params: Record<string, string> = { agent: NAME, exitCode: String(exit.code ?? exit.signal ?? '') };
        if (parser.resultSubtype && parser.resultSubtype !== 'success') params.reason = parser.resultSubtype;
        return { ...base, status: 'failed', error: { code: 'CODING_AGENT_FAILED', params } };
      }

      return { events: queue, result, stop: () => cli.stop() };
    },
  };
}
