import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { cliEnv, startCli } from '../cliProcess';
import {
  appProfilesPrefix, COMMAND_DOMAINS, commandCacheEnv, commandCacheFolder, credentialPaths, HISTORY_GLOB, personalPaths, PROTECTED_WORKSPACE_DIRS, PROTECTED_WORKSPACE_FILES,
  protectedWorkspacePaths,
} from '../commandRules';
import { codexModelsFile, readCodexModels } from '../models';
import { EventQueue } from '../queue';
import { resolveCli } from '../shellPath';
import { Adapter, AdapterErrorCode, AgentEvent, AgentRun, CheckResult, McpStdioServer, PermissionLevel, RunResult, StartOptions, askUserNote } from '../types';
import { CodexParser, UnsupportedOutput } from './parser';

const ID = 'codex';
const NAME = 'Codex';
const BINARY = 'codex';

/** The permission profile our app defines for each run; the person's own profiles are never read. */
export const PROFILE = 'unbiase_code';

/** Codex's reasoning efforts, which a step may name after the model, as Codex itself shows it: "gpt-5.6-sol low". */
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** The step's model, and the effort named after it, if any. */
export function modelAndEffort(model: string | null | undefined): { model?: string; effort?: string } {
  const words = (model ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return {};
  const last = words[words.length - 1].toLowerCase();
  if (words.length > 1 && EFFORTS.includes(last)) return { model: words.slice(0, -1).join(' '), effort: last };
  return { model: words.join(' ') };
}

/** A value for `-c key=value`, written as TOML: strings quoted, tables inline. */
export function toml(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}=${toml(item)}`).join(', ')}}`;
  }
  return String(value);
}

/**
 * Saved credentials, our app's profiles and personal folders, which no command reads at any level.
 * The profiles are globs, which Codex takes for denied reads only: one denies the folders
 * themselves, the other ("/**" after it) what is inside them. Each alone leaves the other open
 * (probed).
 */
const deniedReads = (home: string, appDirs: readonly string[] = []) => Object.fromEntries([
  ...credentialPaths(home), `${globLiteral(home)}/${HISTORY_GLOB}`,
  `${globLiteral(appProfilesPrefix(home))}*`, `${globLiteral(appProfilesPrefix(home))}*/**`,
  ...appDirs.flatMap((dir) => [dir, realPath(dir)]).flatMap((dir) => [dir, `${dir}/**`]),
  ...personalPaths(home),
].map((target) => [target, 'deny']));

/**
 * A literal path for a Codex glob: each glob character in a class of its own (probed: a folder
 * named "w{a,b}" otherwise reads as a choice of two, and its nested entries cover neither). Codex
 * refuses a run whose folder's own path holds `*`, `?` or `[` (it reads the exact entry as a glob
 * and allows a glob only a deny), so those never reach a glob here.
 */
export const globLiteral = (literal: string) => literal.replace(/[*?[\]{}]/g, (c) => `[${c}]`);

/**
 * The folder's protected folders and files (PROTECTED_WORKSPACE_DIRS and _FILES): at its top read
 * only inside the writable folder (the more specific entry wins), and below its top (`*` + `/**`:
 * one folder down or more) denied, as Codex takes a glob for a deny only. Codex matches them in any
 * case and on paths made during the run (probed).
 */
const protectedEntries = (folder: string): Record<string, string> => Object.fromEntries([
  ...protectedWorkspacePaths(folder).map((target) => [target, 'read']),
  ...[...new Set([folder, realPath(folder)])].map(globLiteral).flatMap((root) => [
    ...PROTECTED_WORKSPACE_DIRS.flatMap((dir) => [`${root}/*/**/${dir}`, `${root}/*/**/${dir}/**`]),
    ...PROTECTED_WORKSPACE_FILES.map((file) => `${root}/*/**/${file}`),
  ]).map((target) => [target, 'deny']),
]);

/**
 * At Read only and in a review, commands read nothing in the home folder but the run's folder (and
 * the learned notes folder, when it has one): its entry, more specific, wins. git reads the
 * person's ~/.gitconfig, which this denies, so READ_ONLY_ENV points it at none.
 */
const homeDenied = (home: string) => Object.fromEntries([...new Set([home, realPath(home)])].map((target) => [target, 'deny']));

/** The environment of a run at Read only or a review: git starts without the person's global config, which it can't read there. */
export const READ_ONLY_ENV = { GIT_CONFIG_GLOBAL: '/dev/null' };

function realPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

/**
 * The folder itself, with the level's access. Many people keep code in Documents or on the
 * Desktop: in Codex's profiles a more specific path wins over a deny on a folder around it (probed),
 * so the folder stays readable, and writable where the level writes, while the rest of that
 * folder stays denied. If the folder is a denied folder itself, its own entry takes the deny's place.
 */
function folderEntries(folder: string, access: 'read' | 'write'): Record<string, string> {
  return Object.fromEntries([...new Set([folder, realPath(folder)])].map((target) => [target, access]));
}

/**
 * The permission profile for each level, in Codex's own sandbox (macOS Seatbelt). Commands at Read
 * only can't write anywhere or connect anywhere; at Edit files there are no commands at all; at Edit
 * files and run commands they write only in the folder (not its .git), the run's own temporary
 * folder and the commands' cache folder, and connect only to COMMAND_DOMAINS through Codex's network
 * proxy. No level reads saved credentials or personal folders (other than the folder itself, which
 * may be in one). Never `:danger-full-access`. (Codex starts the job's MCP servers outside this
 * sandbox, as Claude Code does, so their relays reach the runner's sockets.)
 */
export function permissionProfile(
  level: PermissionLevel, home: string, folder: string, learnedDir?: string, review = false, domains: readonly string[] = COMMAND_DOMAINS, appDirs: readonly string[] = [],
): Record<string, unknown> {
  const denied = deniedReads(home, appDirs);
  // A review pass (UA-404): read-only everywhere, except the learned notes folder, which it may write.
  if (review && learnedDir) return { extends: ':read-only', filesystem: { ...homeDenied(home), ...denied, ...folderEntries(folder, 'read'), ...folderEntries(learnedDir, 'write') } };
  if (level === 'read') return { extends: ':read-only', filesystem: { ...homeDenied(home), ...denied, ...folderEntries(folder, 'read') } };
  // The learned notes folder is inside the app's profile, which is denied; its own entry, more specific, wins.
  const filesystem = { ':slash_tmp': 'read', ...denied, ...folderEntries(folder, 'write'), ...protectedEntries(folder), ...(learnedDir && folderEntries(learnedDir, 'write')) };
  if (level === 'edit') return { extends: ':workspace', filesystem: { ...filesystem, ':tmpdir': 'read' } };
  return {
    extends: ':workspace',
    filesystem: { ...filesystem, [commandCacheFolder(home)]: 'write' },
    network: { enabled: true, domains: Object.fromEntries(domains.map((domain) => [domain, 'allow'])) },
  };
}

/**
 * The flags for each level: Edit files turns Codex's command tools off, so it edits only with its
 * patch tool; Edit files and run commands starts the network proxy, which enforces the allowed
 * domains. Never --dangerously-bypass-approvals-and-sandbox, and approvals are never asked for (no
 * one is at the keyboard): anything outside the profile is refused.
 */
export const LEVEL_FLAGS: Record<PermissionLevel, string[]> = {
  read: [],
  edit: ['--disable', 'shell_tool', '--disable', 'unified_exec'],
  edit_and_run: ['-c', 'features.network_proxy=true'],
};

/** Each level in words, for the agent, so it answers within it instead of trying what it won't get. */
export const LEVEL_NOTES: Record<PermissionLevel, string> = {
  read: "In this run you can only read. Your commands run in a read-only sandbox: they can't change any file, connect anywhere, or read anything in the home folder other than this folder (so no personal folders, saved credentials or git's global config). Commands can also read what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key: never look for them or use them. If the task needs an edit, say what you would change instead of trying.",
  edit: "In this run you can edit files with apply_patch, but you can't run commands, so you can't list, read or test files with them. If the task needs a command, say which one instead of trying.",
  edit_and_run: "In this run you can edit files and run commands. Commands run in a sandbox: they can change files only in this folder (not its .git folder) and their own temporary folder, connect only to package registries and GitHub, and can't read personal folders (such as Documents and Desktop, other than this folder) or saved credentials such as SSH keys. Commands can also read what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key: never look for them or use them. If a command is blocked, say so instead of looking for a way around it.",
};

/**
 * What each level lets Codex do, for the run dialog, as its sandbox was probed (UA-128): reading
 * happens through commands, so at Edit files, with no commands, Codex edits without reading first.
 */
export const LEVEL_DETAILS: Record<PermissionLevel, string> = {
  read: "It reads files in the folder, and nothing else in your home folder, and answers. Nothing is changed: its commands can't change files or connect anywhere. Commands can also read what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key you set for Codex.",
  edit: 'It edits files in the folder with patches. It runs no commands, so it can\'t read or test files first.',
  edit_and_run: "It edits files and runs commands, such as tests. Commands can change files only in the folder (not its .git folder) and connect only to package registries and GitHub. Commands can also read what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key you set for Codex.",
};

/**
 * The levels at which the run dialog warns that a ticked local server's secrets can be read
 * (UA-233): the two with commands. At Edit files Codex runs none.
 */
export const SERVER_SECRETS_READABLE_AT: PermissionLevel[] = ['read', 'edit_and_run'];

/**
 * Codex features that would reach past what our app allows or what we report: plugins, apps and
 * connectors, hooks, the browser, computer use, image generation and memories.
 */
export const DISABLED_FEATURES = ['plugins', 'remote_plugin', 'apps', 'hooks', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation', 'memories'];

/**
 * None of the person's own Codex settings: not their config.toml (model, MCP servers, sandbox,
 * profiles, hooks, trusted projects), not their command rules, and no session kept. Their sign-in
 * stays where Codex keeps it.
 */
const ISOLATED = ['--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check'];

/**
 * The job's MCP servers, as one -c override: Codex's own list is never read (--ignore-user-config),
 * so these are all it has.
 */
/** How long a call to our own server may take: a question to the person waits as long as the step does (UA-490). */
export const ASK_TOOL_TIMEOUT_SEC = 7_200;

export function mcpOverride(servers: McpStdioServer[]): string[] {
  if (!servers.length) return [];
  return ['-c', `mcp_servers=${toml(Object.fromEntries(servers.map((s) => [s.name, {
    command: s.command, args: s.args, ...(s.env && { env: s.env }),
    // The job's servers were chosen in our app, so their tools run without asking, at any level.
    default_tools_approval_mode: 'approve',
    ...(s.kind === 'app' && { tool_timeout_sec: ASK_TOOL_TIMEOUT_SEC }),
  }])))}`];
}

/** How much skill text Codex gets inlined; it has no way to read a skill at Edit files. */
export const SKILLS_TEXT_CAP = 8_000;

/**
 * The run's skills as text in the developer instructions (UA-393): Codex only reads a SKILL.md
 * with a shell command, which Edit files hasn't, and its skill folders can't be pointed elsewhere.
 */
export function skillsText(start: StartOptions): string {
  if (!start.skills?.names.length) return '';
  const parts = ['## Skills for this run', 'Each skill below says when it applies and what to do. Use one when the task matches it.'];
  let used = parts.join('\n').length;
  for (const name of start.skills.names) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(start.skills.dir, name, 'SKILL.md'), 'utf8').trim();
    } catch {
      continue;
    }
    const piece = `### ${name}\n${text}`;
    if (used + piece.length > SKILLS_TEXT_CAP) break;
    parts.push(piece);
    used += piece.length;
  }
  return parts.length > 2 ? parts.join('\n\n') : '';
}

/** The review pass in words (UA-404). */
export const REVIEW_NOTE = "In this run you can read files, and write only in your notes folder named below. You can't change the folder's files or run commands.";

export function codexArgs(start: StartOptions, home = os.homedir(), domains: readonly string[] = COMMAND_DOMAINS, appDirs: readonly string[] = []): string[] {
  const { model, effort } = modelAndEffort(start.model);
  const instructions = [
    start.review ? REVIEW_NOTE : LEVEL_NOTES[start.level],
    ...(start.ask && !start.review ? [askUserNote(`${start.ask.server} ${start.ask.tool}`)] : []),
    start.instructions?.text, start.context?.text, skillsText(start),
  ].filter(Boolean).join('\n\n');
  return [
    'exec', '--json',
    ...ISOLATED,
    ...DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
    '-c', 'approval_policy="never"',
    '-c', 'web_search="disabled"',
    '-c', 'agents.enabled=false',
    '-c', 'skills.include_instructions=false',
    '-c', `default_permissions=${toml(PROFILE)}`,
    '-c', `permissions.${PROFILE}=${toml(permissionProfile(start.level, home, start.folder, start.learnedDir, start.review, domains, appDirs))}`,
    ...(start.review ? LEVEL_FLAGS.edit : LEVEL_FLAGS[start.level]),
    ...mcpOverride(start.mcp?.servers ?? []),
    '-c', `developer_instructions=${toml(instructions)}`,
    ...(model ? ['-m', model] : []),
    ...(effort ? ['-c', `model_reasoning_effort=${toml(effort)}`] : []),
    '-C', start.folder,
    '--', start.prompt,
  ];
}

const MESSAGES: Record<AdapterErrorCode, (params: Record<string, string>) => string> = {
  CODING_AGENT_CLI_MISSING: () => `${NAME} isn't installed on this Mac. Install it (brew install codex), then try again.`,
  CODING_AGENT_CLI_SIGNED_OUT: () => `${NAME} isn't signed in on this Mac. Run "codex login" in Terminal and sign in, then try again.`,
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

/** A run that never started: the CLI isn't there. */
function failedRun(code: AdapterErrorCode, params: Record<string, string>): AgentRun {
  const queue = new EventQueue<AgentEvent>();
  queue.push({ type: 'error', code, text: MESSAGES[code](params) });
  queue.end();
  return { events: queue, result: Promise.resolve({ status: 'failed', exitCode: null, error: { code, params: { agent: NAME, ...params } } }), stop: async () => undefined };
}

/**
 * Codex's own variables, which a person may set for it: where it keeps its settings and sign-in,
 * and the API key `codex exec` reads instead of a saved sign-in.
 */
const OWN_ENV = ['CODEX_HOME', 'CODEX_API_KEY'];

/** `passEnv`: more variables the CLI gets, for tests (the fake CLI's fixture); `commandDomains`: where commands may connect, COMMAND_DOMAINS by default. */
export function createCodexAdapter(options: { isPackaged: boolean; passEnv?: readonly string[]; commandDomains?: readonly string[]; appDirs?: readonly string[] }): Adapter {
  const domains = options.commandDomains ?? COMMAND_DOMAINS;
  const appDirs = options.appDirs ?? [];
  const passEnv = [...OWN_ENV, ...(options.passEnv ?? [])];

  return {
    id: ID,
    name: NAME,
    levelDetails: LEVEL_DETAILS,
    reviews: true,
    serverSecretsReadableAt: SERVER_SECRETS_READABLE_AT,
    contextBudget: 24_000,
    args: (start) => codexArgs(start, os.homedir(), domains, appDirs),

    async check(): Promise<CheckResult> {
      const { file, searchPath } = await resolveCli(ID, BINARY, options.isPackaged);
      if (!file) return { installed: false, problem: problem('CODING_AGENT_CLI_MISSING') };
      const env = cliEnv(searchPath, passEnv);
      const version = /(\d+\.\d+\.\d+)/.exec((await run(file, ['--version'], env)).stdout)?.[1];
      // `codex login status` exits 1 when signed out. Signed in, it prints part of the key on stderr,
      // which isn't kept. `codex exec` also takes a key from CODEX_API_KEY, without a saved sign-in.
      const signedIn = (await run(file, ['login', 'status'], env)).code === 0 || !!env.CODEX_API_KEY;
      return { installed: true, version, signedIn, ...(!signedIn && { problem: problem('CODING_AGENT_CLI_SIGNED_OUT') }) };
    },

    async models() {
      return readCodexModels(codexModelsFile(os.homedir()), EFFORTS);
    },

    async start(start: StartOptions): Promise<AgentRun> {
      const { file, searchPath } = await resolveCli(ID, BINARY, options.isPackaged);
      if (!file) return failedRun('CODING_AGENT_CLI_MISSING', {});
      const home = os.homedir();
      const env = cliEnv(searchPath, passEnv);
      if (start.level === 'read' || start.review) Object.assign(env, READ_ONLY_ENV);
      // Commands write temporary files only in this run's own folder, which goes with the run.
      let runTmp: string | null = null;
      if (start.level === 'edit_and_run') {
        runTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-codex-'));
        fs.mkdirSync(commandCacheFolder(home), { recursive: true });
        Object.assign(env, commandCacheEnv(home), { TMPDIR: `${fs.realpathSync(runTmp)}/` });
      }
      const cli = startCli(file, codexArgs(start, home, domains, appDirs), { cwd: start.folder, env });
      const parser = new CodexParser(start.mcp?.servers ?? []);
      const queue = new EventQueue<AgentEvent>();
      let unsupported = false;

      const result = (async (): Promise<RunResult> => {
        try {
          return await pump();
        } finally {
          queue.end();
          if (runTmp) fs.rmSync(runTmp, { recursive: true, force: true });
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
            const params = { agent: NAME };
            queue.push({ type: 'error', code: 'CODING_AGENT_UNSUPPORTED_VERSION', text: MESSAGES.CODING_AGENT_UNSUPPORTED_VERSION(params) });
            await cli.stop();
            break;
          }
          for (const event of events) queue.push(event);
        }
        const exit = await cli.exited;
        const base = { exitCode: exit.code, ...(parser.finalAnswer !== undefined && { finalAnswer: parser.finalAnswer }), ...(parser.usage && { usage: parser.usage }) };
        if (unsupported) return { ...base, status: 'failed', error: { code: 'CODING_AGENT_UNSUPPORTED_VERSION', params: { agent: NAME } } };
        if (cli.stopping) return { ...base, status: 'stopped' };
        if (parser.error) {
          const { model } = modelAndEffort(start.model);
          const params: Record<string, string> = { agent: NAME, ...(parser.error.code === 'CODING_AGENT_MODEL_UNKNOWN' && model && { model }) };
          return { ...base, status: 'failed', error: { code: parser.error.code, params } };
        }
        if (parser.sawResult && exit.code === 0) return { ...base, status: 'finished' };
        // Before any turn, Codex says what went wrong on stderr only: "Error: Not logged in…".
        if (/not logged in/i.test(cli.stderr())) {
          queue.push({ type: 'error', code: 'CODING_AGENT_CLI_SIGNED_OUT', text: MESSAGES.CODING_AGENT_CLI_SIGNED_OUT({}) });
          return { ...base, status: 'failed', error: { code: 'CODING_AGENT_CLI_SIGNED_OUT', params: { agent: NAME } } };
        }
        return { ...base, status: 'failed', error: { code: 'CODING_AGENT_FAILED', params: { agent: NAME, exitCode: String(exit.code ?? exit.signal ?? '') } } };
      }

      return { events: queue, result, stop: () => cli.stop() };
    },
  };
}
