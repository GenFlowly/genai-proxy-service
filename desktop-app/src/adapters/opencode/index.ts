import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startCli, cliEnv } from '../cliProcess';
import { COMMAND_DOMAINS, commandCacheEnv, commandCacheFolder } from '../commandRules';
import { CliModels, LISTING_TTL_MS, parseOpenCodeModels } from '../models';
import { EventQueue } from '../queue';
import { resolveCli } from '../shellPath';
import { Adapter, AdapterErrorCode, AgentEvent, AgentRun, CheckResult, McpStdioServer, PermissionLevel, RunResult, StartOptions, askUserNote } from '../types';
import { OpenCodeParser, UnsupportedOutput } from './parser';
import { ProcessTracker, sharedList, trackEvery } from './processTree';
import { RunProxy, startProxy } from './proxy';
import { clientProfile, inside, linksOutside, openCodeProfile, SANDBOX_EXEC } from './sandbox';
import { freePort, OpenCodeServer, startServer } from './server';

const ID = 'opencode';
const NAME = 'OpenCode';
const BINARY = 'opencode';
/** Our runs' title in OpenCode's session list (the run's own, thrown away after). */
export const SESSION_TITLE = 'Unbiase Code';

/**
 * OpenCode's model service: its free models' inference and its list of models. With the package
 * registries and GitHub, the only hosts our proxy lets a run reach (UA-215).
 */
export const OPENCODE_DOMAINS = ['opencode.ai', 'models.opencode.ai'];

/**
 * Each level said in words, for the agent, so it answers within it instead of trying what it won't
 * get. All of OpenCode, its commands included, runs in the run's sandbox (sandbox.ts).
 */
export const LEVEL_NOTES: Record<PermissionLevel, string> = {
  read: "In this run you can only read and search files in this folder. You can't edit files or run commands. If the task needs either, say what you would do instead of trying.",
  edit: "In this run you can read and edit files in this folder (not its .git folder), but you can't run commands. If the task needs a command, say which one instead of trying.",
  edit_and_run: "In this run you can read and edit files and run commands. Commands run in a sandbox: they can change files only in this folder (not its .git folder) and their own temporary folder, connect only to package registries, GitHub and OpenCode's model service (through a proxy: there's no DNS, and no other port on this Mac, so a local server can't be started or reached), and can't read personal folders (such as Documents and Desktop, other than this folder) or saved credentials such as SSH keys. If a command is blocked, say so instead of looking for a way around it.",
};

/** What each level lets OpenCode do, for the run dialog, as its sandbox was probed (UA-215). */
export const LEVEL_DETAILS: Record<PermissionLevel, string> = {
  read: 'It reads the folder and answers. Nothing is changed.',
  edit: 'It reads and edits files in the folder (not its .git folder). It runs no commands.',
  edit_and_run: "It edits files and runs commands, such as tests. Commands can change files only in the folder (not its .git folder) and connect only to package registries, GitHub and OpenCode's model service; they can read files elsewhere on this Mac, except personal and credential folders.",
};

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
 * also covers write and the worktree tool; shell is its command tool.
 */
export const LEVEL_TOOLS: Record<PermissionLevel, string[]> = {
  read: ['read', 'grep', 'glob'],
  edit: ['read', 'grep', 'glob', 'edit'],
  edit_and_run: ['read', 'grep', 'glob', 'edit', 'shell'],
};

/**
 * What a level must never do, as OpenCode policies: a policy's "deny" is checked before the
 * agent's rules, plugins or saved approvals, so nothing can turn it back on. OpenCode's own tools
 * never reach paths outside the folder (external_directory); its commands are kept in by the
 * sandbox.
 */
export const LEVEL_BLOCKED: Record<PermissionLevel, string[]> = {
  read: ['edit', 'shell', 'external_directory'],
  edit: ['shell', 'external_directory'],
  edit_and_run: ['external_directory'],
};

/** OpenCode's flag that approves every permission not denied outright: never used. */
export const FORBIDDEN_FLAGS = ['--auto'];

interface Rule { action: string; resource: string; effect: 'allow' | 'deny' }
const rule = (action: string, effect: Rule['effect'], resource = '*'): Rule => ({ action, resource, effect });

export interface RunConfigOptions {
  level: PermissionLevel;
  /** The level's note for the agent, a file OpenCode reads as instructions. */
  notesFile: string;
  /** The context pack's file, read as instructions after the note. */
  contextFile?: string;
  /** The run's instructions' file (design rule 30), read just ahead of the context pack. */
  instructionsFile?: string;
  /** The folder's own AGENTS.md or CLAUDE.md. */
  folderInstructions?: string;
  /** The run's skills: the folder they are in, and their names, each allowed by name. */
  skills?: { dir: string; names: string[] };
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
    instructions: [
      options.notesFile,
      ...(options.folderInstructions ? [options.folderInstructions] : []),
      ...(options.instructionsFile ? [options.instructionsFile] : []),
      ...(options.contextFile ? [options.contextFile] : []),
    ],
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
          // The run's skills by name: OpenCode's own skills stay hidden behind the deny.
          ...(options.skills?.names ?? []).map((name) => rule('skill', 'allow', name)),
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
    ...(options.skills?.names.length && { skills: [options.skills.dir] }),
  };
}

/** A run's own OpenCode home, inside its run folder. */
export function runHome(runDir: string): { config: string; data: string; state: string; tmp: string; cache: string } {
  return { config: path.join(runDir, 'config'), data: path.join(runDir, 'data'), state: path.join(runDir, 'state'), tmp: path.join(runDir, 'tmp'), cache: path.join(runDir, 'cache') };
}

/** The client's own folder in the run folder: its home, apart from the server's. */
export const CLIENT_FOLDER = 'client';

/** OpenCode's switches that keep a run to our config: the project's, Claude Code's files and updates off. */
const OUR_CONFIG_ONLY = { OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' };

/**
 * OpenCode's environment for a run, besides PATH and the basics. Everything of OpenCode's is the
 * run's own: an empty config folder, fresh data and state (so nothing it saved before, and none of
 * the person's sessions, sign-ins or "always allow" answers, reach the run, and nothing the run
 * does stays), its temporary files, and its cache (what it unpacks, such as its terminal helper,
 * which a command could otherwise swap for a later run's). Our config is the whole config.
 */
export function runEnv(runDir: string, config: Record<string, unknown>): Record<string, string> {
  const own = runHome(runDir);
  return {
    OPENCODE_CONFIG_DIR: own.config,
    XDG_DATA_HOME: own.data,
    XDG_STATE_HOME: own.state,
    XDG_CACHE_HOME: own.cache,
    TMPDIR: own.tmp,
    ...OUR_CONFIG_ONLY,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  };
}

/** The client's environment: a home of its own in the run folder, and nothing of the server's config. */
export function clientEnv(runDir: string): Record<string, string> {
  const own = runHome(path.join(runDir, CLIENT_FOLDER));
  return { OPENCODE_CONFIG_DIR: own.config, XDG_DATA_HOME: own.data, XDG_STATE_HOME: own.state, XDG_CACHE_HOME: own.cache, TMPDIR: own.tmp, ...OUR_CONFIG_ONLY };
}

/**
 * Where the server and its commands go to reach the network: our proxy, the sandbox's only way
 * out. The package managers' settings are the commands' own (commandCacheEnv): their shared cache,
 * and no ~/.npmrc (denied: it can hold the person's registry token).
 */
export function networkEnv(proxyUrl: string, home: string): Record<string, string> {
  return {
    HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, ALL_PROXY: proxyUrl, all_proxy: proxyUrl,
    ...commandCacheEnv(home),
  };
}

const MESSAGES: Record<AdapterErrorCode, (params: Record<string, string>) => string> = {
  CODING_AGENT_CLI_MISSING: () => `${NAME} isn't installed on this Mac. Install it (opencode.ai), then try again.`,
  CODING_AGENT_CLI_SIGNED_OUT: () => `${NAME} isn't signed in on this Mac. Run "opencode" in Terminal and sign in, then try again.`,
  CODING_AGENT_MODEL_UNKNOWN: (p) => `${NAME} can't use the model "${p.model ?? ''}". Choose one of OpenCode's free models in the step, or leave it blank.`,
  CODING_AGENT_UNSUPPORTED_VERSION: (p) => `This version of ${NAME}${p.version ? ` (${p.version})` : ''} isn't supported yet. Update Unbiase Code.`,
  CODING_AGENT_APPROVAL_TOOL_BLOCKED: () => `${NAME}'s settings or a policy blocked Unbiase Code's own MCP server, so the run was stopped before it could act without asking you. Allow the unbiase server in ${NAME}, then try again.`,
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

/** The client's command line names the server; before the run starts there is none yet. */
const NO_SERVER_YET = 'http://127.0.0.1:<port>';

/**
 * OpenCode runs as two processes, each in a sandbox of its own (UA-215): its server, which runs
 * the agent, its tools and, at Edit files and run commands, every command; and its client, which
 * asks the server to run the prompt and prints what happens, as JSON lines. The server's sandbox
 * can't connect to the server's own port, so no command can reach OpenCode's API (to loosen its
 * rules, say), even knowing its password, which macOS lets any process of the person's read from
 * another's environment. The server's only way to the network is our proxy for the run.
 *
 * `passEnv`: more variables the CLI gets, for tests (the fake CLI's fixture); `commandDomains`: where
 * commands may connect besides OpenCode's model service, COMMAND_DOMAINS by default; `appDirs`: the
 * app's own data folders, never a run's.
 */
export function createOpenCodeAdapter(options: { isPackaged: boolean; passEnv?: readonly string[]; tempDir?: string; commandDomains?: readonly string[]; appDirs?: readonly string[] }): Adapter {
  const passEnv = options.passEnv ?? [];
  try {
    sweepRunFolders(options.tempDir);
  } catch {
    // The temporary folder can't be read: nothing to sweep.
  }
  let version: string | undefined;
  let listing: { at: number; models: CliModels | null } | undefined;
  const args = (start: StartOptions, server = NO_SERVER_YET): string[] => [
    'run', '--server', server, '--format', 'json',
    '--archived', '--title', SESSION_TITLE,
    ...LEVEL_FLAGS[start.level],
    ...(start.model ? ['--model', start.model] : []),
    '--', start.prompt,
  ];

  return {
    id: ID,
    name: NAME,
    levelDetails: LEVEL_DETAILS,
    contextBudget: 16_000,
    args: (start: StartOptions) => args(start),

    async check(): Promise<CheckResult> {
      const { file, searchPath } = await resolveCli(ID, BINARY, options.isPackaged);
      if (!file) return { installed: false, problem: problem('CODING_AGENT_CLI_MISSING') };
      // "opencode v2.5.1". OpenCode needs no sign-in for its own free models, so there's none to check.
      version = /(\d+\.\d+\.\d+)/.exec((await run(file, ['--version'], cliEnv(searchPath, passEnv))).stdout)?.[1];
      return { installed: true, version };
    },

    // --standalone: a private server for the listing, not OpenCode's background service, which would stay.
    // It takes about a second, so the list is kept a while, the way a check is.
    async models() {
      if (listing && Date.now() - listing.at < LISTING_TTL_MS) return listing.models;
      const { file, searchPath } = await resolveCli(ID, BINARY, options.isPackaged);
      if (!file) return null;
      const listed = await run(file, ['models', '--standalone'], cliEnv(searchPath, passEnv));
      const models = listed.code === 0 ? parseOpenCodeModels(listed.stdout) : null;
      listing = { at: Date.now(), models };
      return models;
    },

    async start(start: StartOptions): Promise<AgentRun> {
      const { file, searchPath } = await resolveCli(ID, BINARY, options.isPackaged);
      if (!file) return failedRun('CODING_AGENT_CLI_MISSING', {});
      // OpenCode never runs outside the sandbox: without it there's no run.
      if (!fs.existsSync(SANDBOX_EXEC)) {
        return failedRun('CODING_AGENT_FAILED', { reason: 'sandbox_unavailable' }, `${NAME} can't run on this Mac: macOS's sandbox (${SANDBOX_EXEC}) isn't there.`);
      }
      const home = os.homedir();
      const runDir = fs.mkdtempSync(path.join(options.tempDir ?? os.tmpdir(), RUN_FOLDER_PREFIX));
      let proxy: RunProxy | undefined;
      let server: OpenCodeServer | undefined;
      const cleanUp = async () => {
        await server?.stop(0);
        await proxy?.close();
        fs.rmSync(runDir, { recursive: true, force: true });
      };
      try {
        fs.writeFileSync(path.join(runDir, OWNER_FILE), String(process.pid), { mode: 0o600 });
        for (const dir of [...Object.values(runHome(runDir)), ...Object.values(runHome(path.join(runDir, CLIENT_FOLDER)))]) fs.mkdirSync(dir, { recursive: true });
        fs.mkdirSync(commandCacheFolder(home), { recursive: true });
        const notesFile = path.join(runDir, 'level.md');
        fs.writeFileSync(notesFile, `${[LEVEL_NOTES[start.level], ...(start.ask ? [askUserNote(`${start.ask.server}_${start.ask.tool}`)] : [])].join('\n\n')}\n`, { mode: 0o600 });
        const linkedOutside = await linksOutside(start.folder);
        // A link to a folder holding this one would open everything around it: no run.
        const around = linkedOutside.find((target) => inside(start.folder, target) || inside(fs.realpathSync(start.folder), target));
        if (around) {
          await cleanUp();
          return failedRun('CODING_AGENT_FAILED', { reason: 'link_outside' },
            `${NAME} can't run in this folder: it has a link to ${around}, a folder around it, so ${NAME} could reach files outside the folder through it.`);
        }
        proxy = await startProxy([...(options.commandDomains ?? COMMAND_DOMAINS), ...OPENCODE_DOMAINS]);
        const port = await freePort();
        const profile = path.join(runDir, 'opencode.sb');
        fs.writeFileSync(profile, openCodeProfile({
          folder: start.folder, runDir, home, linkedOutside, proxyPort: proxy.port, serverPort: port,
          socketDirs: start.mcp ? [start.mcp.dir] : [], commandCache: commandCacheFolder(home), appDirs: [...(options.appDirs ?? [])],
        }), { mode: 0o600 });
        const clientSandbox = path.join(runDir, 'client.sb');
        fs.writeFileSync(clientSandbox, clientProfile({ clientDir: path.join(runDir, CLIENT_FOLDER), home, serverPort: port }), { mode: 0o600 });
        // The server's password, new for each run: the client needs it, and OpenCode's server takes it from here only.
        const password = crypto.randomBytes(32).toString('base64url');
        // OPENCODE_DISABLE_PROJECT_CONFIG also drops the folder's own AGENTS.md, so it is named here, as OpenCode would.
        const folderInstructions = ['AGENTS.md', 'CLAUDE.md'].map((name) => path.join(start.folder, name)).find((file) => fs.existsSync(file));
        const config = runConfig({
          level: start.level, notesFile, contextFile: start.context?.file, instructionsFile: start.instructions?.file, folderInstructions, skills: start.skills, servers: start.mcp?.servers, maxTurns: start.maxTurns,
        });
        const base = cliEnv(searchPath, passEnv);
        try {
          server = await startServer(SANDBOX_EXEC, ['-f', profile, file, 'serve', '--stdio', '--port', String(port)], {
            cwd: start.folder, port, env: { ...base, ...runEnv(runDir, config), ...networkEnv(proxy.url, home), OPENCODE_PASSWORD: password },
          });
        } catch (error) {
          await cleanUp();
          return failedRun('CODING_AGENT_FAILED', { reason: 'server_not_ready' }, `${NAME} stopped with an error: ${(error as Error).message}`);
        }
        const cli = startCli(SANDBOX_EXEC, ['-f', clientSandbox, file, ...args(start, server.url)], {
          cwd: start.folder, env: { ...base, ...clientEnv(runDir), OPENCODE_PASSWORD: password },
        });
        return attach(cli, server, start, cleanUp);
      } catch (error) {
        await cleanUp();
        throw error;
      }
    },
  };

  function attach(cli: ReturnType<typeof startCli>, server: OpenCodeServer, start: StartOptions, done: () => Promise<void>): AgentRun {
    const parser = new OpenCodeParser(start.folder, start.mcp?.servers ?? []);
    const queue = new EventQueue<AgentEvent>();
    // Everything either started: the server's commands put themselves in process groups of their own.
    // One ps at a time, for both trackers, however long it takes.
    const list = sharedList();
    const trackers = [cli.pid, server.pid].filter((pid): pid is number => pid !== undefined).map((pid) => new ProcessTracker(pid, list.current, list.fresh));
    // Each is the last scan before the CLI and the server end: from a ps begun once it's asked for.
    const scan = () => Promise.all(trackers.map((tracker) => tracker.scan(true)));
    const kill = () => Promise.all(trackers.map((tracker) => tracker.signal('SIGKILL').catch(() => 0)));
    const stopTracking = trackEvery(trackers, TRACK_EVERY_MS);
    let unsupported = false;

    /** Sends a signal to the CLI's and the server's process groups, whichever are still there. */
    const signalBoth = (signal: NodeJS.Signals) => {
      for (const pid of [cli.pid, server.pid]) {
        if (pid === undefined) continue;
        try {
          process.kill(-pid, signal);
        } catch {
          // That group is gone.
        }
      }
    };

    /**
     * Ends OpenCode, its server and everything they started, in whatever process group, within 2 s
     * and the time its ps runs take (seconds each on a busy Mac). They're frozen (SIGSTOP) while the
     * last scan runs: the run does nothing more from the moment it's stopped, and nothing they
     * started loses its parent before the scan has found it.
     */
    const stopAll = async () => {
      signalBoth('SIGSTOP');
      try {
        await scan();
      } finally {
        // Never left frozen: each is sent SIGTERM, and acts on it once it runs again.
        const ending = Promise.all([cli.stop(), server.stop()]);
        signalBoth('SIGCONT');
        await ending;
      }
      await kill();
    };

    const result = (async (): Promise<RunResult> => {
      try {
        return await pump();
      } finally {
        stopTracking();
        await scan();
        await server.end();
        // Whatever they left running ends with the run.
        await kill();
        queue.end();
        await done();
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
