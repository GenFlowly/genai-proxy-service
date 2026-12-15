import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startCli, cliEnv } from '../cliProcess';
import { LEVEL_NOTES } from '../claude-code';
import { EventQueue } from '../queue';
import { resolveCli } from '../shellPath';
import { Adapter, AdapterErrorCode, AgentEvent, AgentRun, CheckResult, McpStdioServer, PermissionLevel, RunResult, StartOptions } from '../types';
import { OpenCodeParser, UnsupportedOutput } from './parser';
import { ProcessTracker } from './processTree';
import { inside, linksOutside, openCodeCacheFolder, openCodeProfile, SANDBOX_EXEC } from './sandbox';

const ID = 'opencode';
const NAME = 'OpenCode';
const BINARY = 'opencode';
/** Our runs' title in OpenCode's session list (the run's own, thrown away after). */
export const SESSION_TITLE = 'Unbiase Code';

/**
 * The levels OpenCode runs at in Unbiase Code: not "Edit files and run commands" (UA-127). Its own
 * file tools follow symlinks out of the folder, so OpenCode runs in a macOS sandbox as a whole; a
 * command would run in that same sandbox, which has to let OpenCode reach its model and its own
 * server on this Mac, so it couldn't keep commands to package registries and GitHub, and macOS
 * doesn't allow a stricter sandbox inside it.
 */
export const LEVELS: readonly PermissionLevel[] = ['read', 'edit'];
export const LEVELS_NOTE = "OpenCode can't run commands in Unbiase Code yet: macOS can't keep its commands to this folder, package registries and GitHub. It can read and edit files in the folder.";

/** The OpenCode agent each level runs as, defined in the run's config. */
export const LEVEL_AGENTS: Record<PermissionLevel, string> = {
  read: 'unbiase-read',
  edit: 'unbiase-edit',
  edit_and_run: 'unbiase-edit-and-run',
};

/** The permission flags: the agent, whose rules come from our config. */
export const LEVEL_FLAGS: Record<PermissionLevel, string[]> = {
  read: ['--agent', LEVEL_AGENTS.read],
  edit: ['--agent', LEVEL_AGENTS.edit],
  edit_and_run: ['--agent', LEVEL_AGENTS.edit_and_run],
};

/**
 * The only tools each level has (UA-116, recorded on 2.5.1). Every rule starts from "deny all", so
 * a tool OpenCode adds later stays off, and a denied tool isn't offered to the model at all. edit
 * also covers write and the worktree tool. No level gets shell: commands aren't offered (LEVELS),
 * so "Edit files and run commands", should it ever be asked for, is no more than Edit files.
 */
export const LEVEL_TOOLS: Record<PermissionLevel, string[]> = {
  read: ['read', 'grep', 'glob'],
  edit: ['read', 'grep', 'glob', 'edit'],
  edit_and_run: ['read', 'grep', 'glob', 'edit'],
};

/**
 * What a level must never do, as OpenCode policies: a policy's "deny" is checked before the
 * agent's rules, plugins or saved approvals, so nothing can turn it back on. Commands and paths
 * outside the folder (external_directory) are off at every level.
 */
export const LEVEL_BLOCKED: Record<PermissionLevel, string[]> = {
  read: ['edit', 'shell', 'external_directory'],
  edit: ['shell', 'external_directory'],
  edit_and_run: ['shell', 'external_directory'],
};

/** OpenCode's flag that approves every permission not denied outright: never used. */
export const FORBIDDEN_FLAGS = ['--auto'];

interface Rule { action: string; resource: string; effect: 'allow' | 'deny' }
const rule = (action: string, effect: Rule['effect'], resource = '*'): Rule => ({ action, resource, effect });

export interface RunConfigOptions {
  level: PermissionLevel;
  /** The level's note for the agent, a file OpenCode reads as instructions. */
  notesFile: string;
  servers?: McpStdioServer[];
  maxTurns?: number;
}

/** The job's MCP servers, in OpenCode's config format: each is started over stdio. */
export function mcpConfig(servers: McpStdioServer[]): { servers: Record<string, unknown> } {
  return {
    servers: Object.fromEntries(servers.map((s) => [s.name, { type: 'local', command: [s.command, ...s.args], ...(s.env && { environment: s.env }) }])),
  };
}

/**
 * The whole of OpenCode's config for one run (OPENCODE_CONFIG_CONTENT). The person's own config,
 * the project's and Claude Code's files are all switched off (runEnv), so this is everything it
 * goes by: its agents' rules start from "deny all", the level's tools are allowed back, and policies
 * block what the level must never do. No formatter or language server runs (they'd run the
 * project's code), nothing is shared, and OpenCode doesn't update itself.
 */
export function runConfig(options: RunConfigOptions): Record<string, unknown> {
  const servers = options.servers ?? [];
  const agent = LEVEL_AGENTS[options.level];
  return {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    formatter: false,
    lsp: false,
    instructions: [options.notesFile],
    default_agent: agent,
    agents: {
      [agent]: {
        description: `Unbiase Code: ${options.level}`,
        mode: 'primary',
        ...(options.maxTurns && { steps: options.maxTurns }),
        permissions: [
          rule('*', 'deny'),
          ...LEVEL_TOOLS[options.level].map((tool) => rule(tool, 'allow')),
          // The job's servers were chosen in our app, so their tools run without asking, at any level.
          ...servers.map((server) => rule(`${server.name}_*`, 'allow')),
        ],
      },
    },
    // Every other agent (build, plan, the subagents) may do nothing.
    permissions: [rule('*', 'deny')],
    policies: [
      ...LEVEL_BLOCKED[options.level].map((action) => rule('tool.use', 'deny', `${action}:*`)),
      rule('experimental.permission.save', 'deny'),
    ],
    ...(servers.length && { mcp: mcpConfig(servers) }),
  };
}

/** A run's own OpenCode home, inside its run folder. */
export function runHome(runDir: string): { config: string; data: string; state: string; tmp: string } {
  return { config: path.join(runDir, 'config'), data: path.join(runDir, 'data'), state: path.join(runDir, 'state'), tmp: path.join(runDir, 'tmp') };
}

/**
 * OpenCode's environment for a run, besides PATH and the basics. Everything of OpenCode's is the
 * run's own: an empty config folder, fresh data and state (so nothing it saved before, and none of
 * the person's sessions, sign-ins or "always allow" answers, reach the run, and nothing the run
 * does stays), its temporary files, and our cache folder for what it downloads. The project's
 * config, Claude Code's files and updates are off; our config is the whole config.
 */
export function runEnv(runDir: string, home: string, config: Record<string, unknown>): Record<string, string> {
  const own = runHome(runDir);
  return {
    OPENCODE_CONFIG_DIR: own.config,
    XDG_DATA_HOME: own.data,
    XDG_STATE_HOME: own.state,
    XDG_CACHE_HOME: openCodeCacheFolder(home),
    TMPDIR: own.tmp,
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  };
}

const MESSAGES: Record<AdapterErrorCode, (params: Record<string, string>) => string> = {
  CODING_AGENT_CLI_MISSING: () => `${NAME} isn't installed on this Mac. Install it (opencode.ai), then try again.`,
  CODING_AGENT_CLI_SIGNED_OUT: () => `${NAME} isn't signed in on this Mac. Run "opencode" in Terminal and sign in, then try again.`,
  CODING_AGENT_MODEL_UNKNOWN: (p) => `${NAME} can't use the model "${p.model ?? ''}". Choose one of OpenCode's free models in the step, or leave it blank.`,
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

/** A run that never started. */
function failedRun(code: AdapterErrorCode, params: Record<string, string>, text = MESSAGES[code](params)): AgentRun {
  const queue = new EventQueue<AgentEvent>();
  queue.push({ type: 'error', code, text });
  queue.end();
  return { events: queue, result: Promise.resolve({ status: 'failed', exitCode: null, error: { code, params: { agent: NAME, ...params } } }), stop: async () => undefined };
}

/** How often the processes OpenCode started are looked up while it runs. */
export const TRACK_EVERY_MS = 1_000;

/** A run's own folder: OpenCode's home for the run, the level's note and the sandbox profile. */
export const RUN_FOLDER_PREFIX = 'unbiase-opencode-';
/** The file in a run's folder naming the app process that owns it. */
const OWNER_FILE = 'owner';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Deletes the run folders a crashed app left. A folder whose app is still running (another copy
 * of the app, on another profile) is left alone.
 */
export function sweepRunFolders(tempDir = os.tmpdir()): number {
  let swept = 0;
  for (const name of fs.readdirSync(tempDir)) {
    if (!name.startsWith(RUN_FOLDER_PREFIX)) continue;
    const folder = path.join(tempDir, name);
    let owner = 0;
    try {
      owner = Number(fs.readFileSync(path.join(folder, OWNER_FILE), 'utf8'));
    } catch {
      // No owner yet: just made by another copy of the app, or one that never got going.
      if (Date.now() - fs.statSync(folder).mtimeMs < 60_000) continue;
    }
    if (owner > 0 && alive(owner)) continue;
    fs.rmSync(folder, { recursive: true, force: true });
    swept++;
  }
  return swept;
}

/** `passEnv`: more variables the CLI gets, for tests (the fake CLI's fixture). */
export function createOpenCodeAdapter(options: { isPackaged: boolean; passEnv?: readonly string[]; tempDir?: string }): Adapter {
  const passEnv = options.passEnv ?? [];
  try {
    sweepRunFolders(options.tempDir);
  } catch {
    // The temporary folder can't be read: nothing to sweep.
  }
  let version: string | undefined;
  const args = (start: StartOptions): string[] => [
    'run', '--standalone', '--format', 'json',
    '--archived', '--title', SESSION_TITLE,
    ...LEVEL_FLAGS[start.level],
    ...(start.model ? ['--model', start.model] : []),
    '--', start.prompt,
  ];

  return {
    id: ID,
    name: NAME,
    levels: LEVELS,
    levelsNote: LEVELS_NOTE,
    args,

    async check(): Promise<CheckResult> {
      const { file, searchPath } = await resolveCli(ID, BINARY, options.isPackaged);
      if (!file) return { installed: false, problem: problem('CODING_AGENT_CLI_MISSING') };
      // "opencode v2.5.1". OpenCode needs no sign-in for its own free models, so there's none to check.
      version = /(\d+\.\d+\.\d+)/.exec((await run(file, ['--version'], cliEnv(searchPath, passEnv))).stdout)?.[1];
      return { installed: true, version };
    },

    async start(start: StartOptions): Promise<AgentRun> {
      if (!LEVELS.includes(start.level)) {
        return failedRun('CODING_AGENT_FAILED', { reason: 'level_unavailable' }, LEVELS_NOTE);
      }
      const { file, searchPath } = await resolveCli(ID, BINARY, options.isPackaged);
      if (!file) return failedRun('CODING_AGENT_CLI_MISSING', {});
      // OpenCode never runs outside the sandbox: without it there's no run.
      if (!fs.existsSync(SANDBOX_EXEC)) {
        return failedRun('CODING_AGENT_FAILED', { reason: 'sandbox_unavailable' }, `${NAME} can't run on this Mac: macOS's sandbox (${SANDBOX_EXEC}) isn't there.`);
      }
      const runDir = fs.mkdtempSync(path.join(options.tempDir ?? os.tmpdir(), RUN_FOLDER_PREFIX));
      const cleanUp = () => fs.rmSync(runDir, { recursive: true, force: true });
      try {
        fs.writeFileSync(path.join(runDir, OWNER_FILE), String(process.pid), { mode: 0o600 });
        for (const dir of Object.values(runHome(runDir))) fs.mkdirSync(dir);
        fs.mkdirSync(openCodeCacheFolder(os.homedir()), { recursive: true });
        const notesFile = path.join(runDir, 'level.md');
        fs.writeFileSync(notesFile, `${LEVEL_NOTES[start.level]}\n`, { mode: 0o600 });
        const profile = path.join(runDir, 'opencode.sb');
        const linkedOutside = await linksOutside(start.folder);
        // A link to a folder holding this one would open everything around it: no run.
        const around = linkedOutside.find((target) => inside(start.folder, target) || inside(fs.realpathSync(start.folder), target));
        if (around) {
          cleanUp();
          return failedRun('CODING_AGENT_FAILED', { reason: 'link_outside' },
            `${NAME} can't run in this folder: it has a link to ${around}, a folder around it, so ${NAME} could reach files outside the folder through it.`);
        }
        fs.writeFileSync(profile, openCodeProfile({ folder: start.folder, runDir, home: os.homedir(), linkedOutside }), { mode: 0o600 });
        const config = runConfig({ level: start.level, notesFile, servers: start.mcp?.servers, maxTurns: start.maxTurns });
        const env = { ...cliEnv(searchPath, passEnv), ...runEnv(runDir, os.homedir(), config) };
        const cli = startCli(SANDBOX_EXEC, ['-f', profile, file, ...args(start)], { cwd: start.folder, env });
        return attach(cli, start, cleanUp);
      } catch (error) {
        cleanUp();
        throw error;
      }
    },
  };

  function attach(cli: ReturnType<typeof startCli>, start: StartOptions, done: () => void): AgentRun {
    const parser = new OpenCodeParser(start.folder, start.mcp?.servers ?? []);
    const queue = new EventQueue<AgentEvent>();
    const tracker = cli.pid ? new ProcessTracker(cli.pid) : null;
    const tracking = setInterval(() => void tracker?.scan(), TRACK_EVERY_MS);
    tracking.unref();
    let unsupported = false;

    /** Ends OpenCode and everything it started, in whatever process group, within 2 s. */
    const stopAll = async () => {
      await tracker?.scan();
      await cli.stop();
      await tracker?.signal('SIGKILL');
    };

    const result = (async (): Promise<RunResult> => {
      try {
        return await pump();
      } finally {
        clearInterval(tracking);
        // Whatever it left running ends with the run.
        await tracker?.signal('SIGKILL').catch(() => 0);
        queue.end();
        done();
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
          const params = { agent: NAME, ...(version && { version }) };
          queue.push({ type: 'error', code: 'CODING_AGENT_UNSUPPORTED_VERSION', text: MESSAGES.CODING_AGENT_UNSUPPORTED_VERSION(params) });
          await stopAll();
          break;
        }
        for (const event of events) queue.push(event);
      }
      const exit = await cli.exited;
      if (unsupported) {
        return { status: 'failed', exitCode: exit.code, error: { code: 'CODING_AGENT_UNSUPPORTED_VERSION', params: { agent: NAME, ...(version && { version }) } } };
      }
      if (cli.stopping) return { status: 'stopped', exitCode: exit.code, ...(parser.usage && { usage: parser.usage }) };
      const ok = exit.code === 0 && !parser.error;
      for (const event of parser.finish(!ok)) queue.push(event);
      const base = { exitCode: exit.code, finalAnswer: parser.finalAnswer, ...(parser.usage && { usage: parser.usage }) };
      if (ok) return { ...base, status: 'finished' };
      if (parser.error && parser.error.code !== 'CODING_AGENT_FAILED') {
        const params: Record<string, string> = { agent: NAME, ...(parser.error.code === 'CODING_AGENT_MODEL_UNKNOWN' && { model: start.model ?? '' }) };
        return { ...base, status: 'failed', error: { code: parser.error.code, params } };
      }
      const params: Record<string, string> = { agent: NAME, exitCode: String(exit.code ?? exit.signal ?? '') };
      if (parser.error) params.reason = parser.error.type;
      return { ...base, status: 'failed', error: { code: 'CODING_AGENT_FAILED', params } };
    }

    return { events: queue, result, stop: stopAll };
  }
}
