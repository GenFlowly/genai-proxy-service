import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AGENT_HOME_ENV, agentHomes } from '../../agentHomes';
import { startCli, cliEnv } from '../cliProcess';
import {
  APP_PROFILE_GUARDED, appProfilesPrefix, COMMAND_DOMAINS, commandCacheEnv, commandCacheFolder, credentialPaths, folderPaths, globAnyCase, globEscape, HISTORY_GLOB, personalPaths,
  PROTECTED_WORKSPACE_DIRS, PROTECTED_WORKSPACE_FILES, workspaceInPersonalFolder,
} from '../commandRules';
import { claudeCodeCatalogDir, readClaudeCodeModels } from '../models';
import { EventQueue } from '../queue';
import { resolveCli } from '../shellPath';
import { Adapter, AdapterErrorCode, AgentEvent, AgentRun, CheckResult, McpStdioServer, PermissionLevel, RunResult, StartOptions } from '../types';
import { ClaudeCodeParser, UnsupportedOutput } from './parser';

export { COMMAND_DOMAINS, commandCacheEnv, commandCacheFolder };

const ID = 'claude-code';
const NAME = 'Claude Code';
const BINARY = 'claude';

/**
 * What each permission level lets Claude Code do (UA-116). --tools decides which tools exist at
 * all, so a level can't be talked past; never bypassPermissions or --dangerously-skip-permissions.
 * Every run names its mode on the command line, which wins over a `permissions.defaultMode` in the
 * person's settings: that one could otherwise refuse or allow without asking through the prompt tool.
 */
export const LEVEL_FLAGS: Record<PermissionLevel, string[]> = {
  read: ['--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk'],
  edit: ['--tools', 'Read,Edit,Write,Glob,Grep', '--permission-mode', 'acceptEdits'],
  edit_and_run: ['--tools', 'Read,Edit,Write,Glob,Grep,Bash', '--permission-mode', 'acceptEdits'],
};

/**
 * With somewhere to send a question (StartOptions.ask), the person can be asked (UA-480): the
 * AskUserQuestion tool exists, and the level that asked nothing asks through the prompt tool.
 * acceptEdits already sends anything it doesn't accept to the prompt tool.
 */
export const ASK_TOOL_NAME = 'AskUserQuestion';
const ASKING_MODE: Partial<Record<PermissionLevel, string>> = { read: 'default' };

/** Tools a level lets run without asking, before the job's MCP servers are added. */
const LEVEL_ALLOWED: Record<PermissionLevel, string[]> = { read: [], edit: [], edit_and_run: ['Bash'] };

/**
 * A review pass (UA-404): the edit tools exist, but dontAsk refuses every edit except the ones
 * the rules below allow, inside the learned notes folder; no commands.
 */
export const REVIEW_FLAGS = ['--tools', 'Read,Edit,Write,Glob,Grep', '--permission-mode', 'dontAsk'];
export const REVIEW_NOTE = "In this run you can read and search files, and write only in your notes folder named below. You can't change the folder's files or run commands.";
/** Permission rules: `//` is an absolute path in Claude Code's rule syntax. */
export function reviewAllowed(start: StartOptions): string[] {
  if (!start.review || !start.learnedDir) return [];
  const dir = `//${start.learnedDir.replace(/^\/+/, '')}`;
  return [`Edit(${dir}/**)`, `Write(${dir}/**)`];
}
const flagsFor = (start: StartOptions): string[] => (start.review ? REVIEW_FLAGS : LEVEL_FLAGS[start.level]);
const noteFor = (start: StartOptions): string => (start.review ? REVIEW_NOTE : LEVEL_NOTES[start.level]);
/** Whether the run may write in its learned notes folder: at Edit files and above, and in a review pass. */
const writesLearned = (start: StartOptions): boolean => Boolean(start.learnedDir) && (start.level !== 'read' || start.review === true);

/**
 * At "Edit files and run commands" every command runs in Claude Code's macOS sandbox (UA-163): it
 * writes only in the folder, its own temporary folder and commandCacheFolder, connects only to
 * COMMAND_DOMAINS and reads no saved credentials, no personal folders and none of our app's profiles
 * (a glob: Claude Code's sandbox matches it and everything inside). A folder inside a personal
 * folder (code in Documents) is read again with allowRead, which reopens a path inside a denied one.
 * No command may leave the sandbox, and a sandbox that can't start ends the run instead of running
 * commands unsandboxed. Claude Code itself runs outside it, so its sign-in folder stays its own;
 * commands read only its shell snapshots there (shellSnapshots).
 */
export function commandSandbox(
  home: string, folder: string, env: NodeJS.ProcessEnv = process.env, learnedDir?: string, domains: readonly string[] = COMMAND_DOMAINS, appDirs: readonly string[] = [],
): { sandbox: Record<string, unknown> } {
  // The learned notes folder sits inside the app's profile, which is denied, so it is read again and written.
  const reopened = [...workspaceInPersonalFolder(folder, home), shellSnapshots(home, env), ...(learnedDir ? [learnedDir] : [])];
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [...domains] },
      filesystem: {
        allowWrite: [commandCacheFolder(home), ...(learnedDir ? [learnedDir] : [])],
        denyRead: [...credentialPaths(home, env), path.join(home, HISTORY_GLOB), `${appProfilesPrefix(home)}*`, ...appDirs.flatMap(folderPaths), ...personalPaths(home)],
        allowRead: reopened,
      },
    },
  };
}

/**
 * Where Claude Code keeps the snapshot of the person's shell (their PATH, functions such as nvm,
 * aliases) that every command sources first, inside the sandbox. Its sign-in folder is denied, so
 * this one folder in it is read again: without it, commands still run but lose those functions.
 */
export function shellSnapshots(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agentHomes(env, home).claudeCode, 'shell-snapshots');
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
  edit_and_run: "In this run you can read and edit files and run commands. Commands run in a sandbox: they can change files only in this folder and their own temporary folder, connect only to package registries and GitHub, and can't read personal folders (such as Documents and Desktop, other than this folder) or saved credentials such as SSH keys. Commands can also read what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key: never look for them or use them. If a command is blocked, say so instead of looking for a way around it.",
};

/**
 * What a level lets Claude Code do, for the run dialog, where it differs from the app's own wording.
 * Its sandbox can't stop a command reading what other programs were started with (UA-233).
 */
export const LEVEL_DETAILS: Partial<Record<PermissionLevel, string>> = {
  edit_and_run: "It edits files and runs commands, such as tests. Commands can change files only in the folder and connect only to package registries and GitHub. Commands can also read what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key you set for Claude Code.",
};

/** The levels at which the run dialog warns that a ticked local server's secrets can be read (UA-233). */
export const SERVER_SECRETS_READABLE_AT: PermissionLevel[] = ['edit_and_run'];

/**
 * The person's own Claude Code loads as when it runs on its own (P-UA-57): their settings, permission
 * rules, hooks, list entries, plugin servers and account connectors, and Claude in Chrome when they
 * have it on (`claude -p` doesn't follow their setting for it). The folder's own settings, CLAUDE.md
 * and `.mcp.json` load only when Claude Code trusts the folder: `claude -p` never asks, and would
 * run an untrusted folder's hooks. The job's servers (--mcp-config) are added to the person's.
 * A review pass (UA-404) takes nothing of theirs: their allow rules would let it edit beyond its
 * notes folder, and it needs no connection.
 */
export function ownArgs(start: StartOptions): string[] {
  if (start.review) return ['--setting-sources', '', '--strict-mcp-config', '--no-session-persistence'];
  const connections = start.agentConnections;
  return [...(connections?.folderTrusted ? [] : ['--setting-sources', 'user']), '--no-session-persistence', ...(connections?.chrome ? ['--chrome'] : [])];
}

/**
 * The person's connections turned off for Unbiase runs, as Claude Code's deniedMcpServers: one
 * `serverName` key per entry (Claude Code ignores a plain string or an entry with more keys). The
 * list also filters --mcp-config servers, so a name the job's own servers use is never denied:
 * the job's definition wins that name anyway.
 */
export function deniedServers(start: StartOptions): { serverName: string }[] {
  if (start.review) return [];
  const job = new Set((start.mcp?.servers ?? []).map((s) => s.name));
  return (start.agentConnections?.deniedServerNames ?? []).filter((name) => !job.has(name)).map((serverName) => ({ serverName }));
}

/**
 * The person's Allow and Off for their own connections' tools (P-UA-57), as Claude Code's tool names. A
 * review pass takes none, and a tool of a server named like one of the job's own is never touched:
 * the job's definition wins that name.
 */
export function personTools(start: StartOptions): { allowed: string[]; disallowed: string[] } {
  if (start.review || !start.agentConnections) return { allowed: [], disallowed: [] };
  const job = (start.mcp?.servers ?? []).map((s) => `mcp__${s.name}__`);
  const theirs = (tool: string) => !job.some((prefix) => tool.startsWith(prefix));
  return { allowed: start.agentConnections.allowedTools.filter(theirs), disallowed: start.agentConnections.disallowedTools.filter(theirs) };
}

/** An absolute path as Claude Code's rule pattern (`//` is the file system's root): its glob characters escaped, as written and in any case. */
function absolutePatterns(literal: string): string[] {
  const trimmed = literal.replace(/^\/+/, '').replace(/\/+$/, '');
  return [...new Set([globEscape(trimmed), ...globAnyCase(trimmed)].map((pattern) => `//${pattern}`))];
}

const rules = (tools: readonly string[], targets: readonly string[]) => tools.flatMap((tool) => targets.map((target) => `${tool}(${target})`));

/**
 * Permission rules that refuse every edit of the folder's protected folders (themselves and what is
 * in them) and files, at its top and below, by its path and its real path, in any case. A deny rule
 * wins over acceptEdits, an allow rule and the prompt tool's answer, and the sandbox keeps commands
 * from writing what an Edit rule denies.
 */
export function protectedFileRules(folder: string): string[] {
  const targets = folderPaths(folder).flatMap(absolutePatterns).flatMap((base) => [
    ...PROTECTED_WORKSPACE_DIRS.flatMap((dir) => [globEscape(dir), ...globAnyCase(dir)]).flatMap((dir) => [`${base}/${dir}`, `${base}/${dir}/**`, `${base}/**/${dir}`, `${base}/**/${dir}/**`]),
    ...PROTECTED_WORKSPACE_FILES.flatMap((file) => [globEscape(file), ...globAnyCase(file)]).flatMap((file) => [`${base}/${file}`, `${base}/**/${file}`]),
  ]);
  return rules(['Edit', 'Write'], [...new Set(targets)]);
}

/**
 * Permission rules that refuse reading or changing saved credentials and the app's own data
 * (APP_PROFILE_GUARDED in every app profile and in `appDirs`), at every level (UA-681): Claude Code's
 * file tools run outside the OS sandbox, and its question for a path outside its folders would
 * otherwise reach the cloud.
 */
export function guardedPathRules(home: string, appDirs: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): string[] {
  const below = (patterns: string[]) => patterns.flatMap((pattern) => [pattern, `${pattern}/**`]);
  const saved = [...below(credentialPaths(home, env).flatMap(absolutePatterns)), ...absolutePatterns(home).map((pattern) => `${pattern}/${HISTORY_GLOB}`)];
  const prefix = appProfilesPrefix(home).replace(/^\/+/, '');
  const profiles = [globEscape(prefix), ...globAnyCase(prefix)].map((pattern) => `//${pattern}*`).concat(appDirs.flatMap(absolutePatterns));
  const guarded = below(profiles.flatMap((profile) => APP_PROFILE_GUARDED.map((entry) => `${profile}/${entry}`)));
  return rules(['Read', 'Edit', 'Write'], [...new Set([...saved, ...guarded])]);
}

/**
 * The run's settings, as one --settings object (UA-392), which wins over the person's own: the
 * command sandbox at the run-commands level, the deny rules for the folder's protected files at
 * every level that edits (UA-689), the connections turned off for Unbiase runs, and Claude Code's
 * own auto memory pointed at the run's learned notes folder, or switched off when there is none, so
 * no run of ours writes under ~/.claude/projects (its default folder is the person's).
 */
export function runSettings(
  start: StartOptions, home = os.homedir(), env: NodeJS.ProcessEnv = process.env, domains: readonly string[] = COMMAND_DOMAINS, appDirs: readonly string[] = [],
): Record<string, unknown> {
  const sandbox = start.level === 'edit_and_run' ? commandSandbox(home, start.folder, env, start.learnedDir, domains, appDirs) : {};
  const edits = start.level !== 'read' || start.review ? protectedFileRules(start.folder) : [];
  const denied = { permissions: { deny: [...guardedPathRules(home, appDirs, env), ...edits] } };
  const memory = writesLearned(start) ? { autoMemoryDirectory: start.learnedDir } : { autoMemoryEnabled: false };
  const off = deniedServers(start);
  return { ...sandbox, ...denied, ...(off.length && { deniedMcpServers: off }), ...memory };
}

/**
 * --setting-sources user (a folder Claude Code doesn't trust) drops the folder's own CLAUDE.md;
 * --add-dir with this variable brings it back (and .claude/rules), without the folder's settings or skills.
 */
export const FOLDER_CLAUDE_MD_ENV = { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' };

/** The plugin's name, so its skills show as unbiase:<skill>. */
export const SKILLS_PLUGIN = 'unbiase';

/**
 * The run's skills as a plugin (UA-393), so they show as unbiase:<skill> beside the person's own;
 * the Skill tool is only offered when the run has skills of its own.
 */
export function skillArgs(start: StartOptions): { tools: string; args: string[] } {
  const base = flagsFor(start)[1];
  if (!start.skills?.names.length) return { tools: base, args: [] };
  const plugin = path.dirname(start.skills.dir);
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: SKILLS_PLUGIN, description: 'Skills from the agent data folder', version: '0.0.1' }), { mode: 0o600 });
  return { tools: `${base},Skill`, args: ['--plugin-dir', plugin] };
}

/** Shown when the person's Claude Code settings or a policy leave our own server out of the run. */
export const APPROVAL_TOOL_BLOCKED = `${NAME}'s settings or a policy blocked Unbiase Code's own MCP server, so the run was stopped before it could act without asking you. Allow the unbiase server in ${NAME}, then try again.`;

/** Our server's status in the init event that lets the run go on: a pending server that never connects fails each call closed. */
const SERVER_UP = new Set(['connected', 'pending']);

const MESSAGES: Record<AdapterErrorCode, (params: Record<string, string>) => string> = {
  CODING_AGENT_CLI_MISSING: () => `${NAME} isn't installed on this Mac. Install it (claude.com/claude-code), then try again.`,
  CODING_AGENT_CLI_SIGNED_OUT: () => `${NAME} isn't signed in on this Mac. Run "claude" in Terminal and sign in, then try again.`,
  CODING_AGENT_MODEL_UNKNOWN: (p) => `${NAME} doesn't know the model "${p.model}". Choose another model in the step.`,
  CODING_AGENT_UNSUPPORTED_VERSION: (p) => `This version of ${NAME}${p.version ? ` (${p.version})` : ''} isn't supported yet. Update Unbiase Code.`,
  CODING_AGENT_APPROVAL_TOOL_BLOCKED: () => APPROVAL_TOOL_BLOCKED,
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
const OWN_ENV = ['ANTHROPIC_API_KEY', ...AGENT_HOME_ENV['claude-code']];

/** The file the level note, the run's instructions and the context pack go in together, as one appended system prompt. */
export const SYSTEM_PROMPT_FILE = 'claude-code.system.md';

/**
 * The appended system prompt: the level note alone as a flag, or, with the run's instructions or
 * a context pack, the note, the instructions and the pack in one file (the two flags are one setting).
 */
export function systemPromptArgs(start: StartOptions): string[] {
  const dir = start.context?.dir ?? start.instructions?.dir;
  if (!dir) return ['--append-system-prompt', noteFor(start)];
  const file = path.join(dir, SYSTEM_PROMPT_FILE);
  fs.writeFileSync(file, [noteFor(start), start.instructions?.text, start.context?.text].filter(Boolean).join('\n\n'), { mode: 0o600 });
  return ['--append-system-prompt-file', file];
}

/**
 * `passEnv`: more variables the CLI gets, for tests (the fake CLI's fixture); `commandDomains`: where
 * commands may connect, COMMAND_DOMAINS by default; `appDirs`: the app's own data folders, never a run's.
 */
export function createClaudeCodeAdapter(options: { isPackaged: boolean; passEnv?: readonly string[]; commandDomains?: readonly string[]; appDirs?: readonly string[] }): Adapter {
  const passEnv = [...OWN_ENV, ...(options.passEnv ?? [])];
  const args = (start: StartOptions): string[] => {
    const servers = start.mcp?.servers ?? [];
    // The job's servers were chosen in our app, so their tools run without asking, at any level.
    const person = personTools(start);
    const allowed = [...LEVEL_ALLOWED[start.level], ...reviewAllowed(start), ...servers.map((s) => `mcp__${s.name}`), ...person.allowed];
    const skills = skillArgs(start);
    const ask = start.ask && !start.review ? start.ask : undefined;
    const mode = (ask && ASKING_MODE[start.level]) ?? flagsFor(start)[3];
    return [
    '-p', start.prompt,
    '--output-format', 'stream-json', '--verbose',
    ...ownArgs(start),
    '--tools', ask ? `${skills.tools},${ASK_TOOL_NAME}` : skills.tools, '--permission-mode', mode,
    ...(ask ? ['--permission-prompt-tool', `mcp__${ask.server}__${ask.tool}`] : []),
    ...skills.args,
    ...(allowed.length ? ['--allowedTools', allowed.join(',')] : []),
    ...(person.disallowed.length ? ['--disallowedTools', person.disallowed.join(',')] : []),
    ...(start.mcp && servers.length ? ['--mcp-config', path.join(start.mcp.dir, MCP_CONFIG_FILE)] : []),
    '--settings', JSON.stringify(runSettings(start, os.homedir(), process.env, options.commandDomains ?? COMMAND_DOMAINS, options.appDirs ?? [])),
    '--add-dir', start.folder, ...(writesLearned(start) ? [start.learnedDir!] : []),
    ...systemPromptArgs(start),
    ...(start.model ? ['--model', start.model] : []),
    ...(start.maxTurns ? ['--max-turns', String(start.maxTurns)] : []),
    ...(start.maxBudgetUsd ? ['--max-budget-usd', String(start.maxBudgetUsd)] : []),
    ];
  };

  return {
    id: ID,
    name: NAME,
    levelDetails: LEVEL_DETAILS,
    reviews: true,
    serverSecretsReadableAt: SERVER_SECRETS_READABLE_AT,
    contextBudget: 24_000,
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

    async models(version?: string) {
      return readClaudeCodeModels(claudeCodeCatalogDir(os.homedir()), version);
    },

    async start(start: StartOptions): Promise<AgentRun> {
      const { file, searchPath } = await resolveCli(ID, BINARY, options.isPackaged);
      if (!file) return failedRun('CODING_AGENT_CLI_MISSING', {});
      if (start.mcp?.servers.length) {
        fs.writeFileSync(path.join(start.mcp.dir, MCP_CONFIG_FILE), JSON.stringify(mcpConfig(start.mcp.servers), null, 2), { mode: 0o600 });
      }
      const env = { ...cliEnv(searchPath, passEnv), ...FOLDER_CLAUDE_MD_ENV, ...(start.level === 'edit_and_run' && commandCacheEnv(os.homedir())) };
      const cli = startCli(file, args(start), { cwd: start.folder, env });
      const parser = new ClaudeCodeParser(start.mcp?.servers ?? []);
      const queue = new EventQueue<AgentEvent>();
      let unsupported = false;
      let blocked = false;

      const result = (async (): Promise<RunResult> => {
        try {
          return await pump();
        } finally {
          queue.end();
        }
      })();

      let toldTools = false;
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
          if (parser.mcpTools && !toldTools) {
            toldTools = true;
            try {
              start.onAgentTools?.(parser.mcpTools);
            } catch {
              // What the Mac learns of the tools never stops the run.
            }
          }
          if (start.ask && parser.mcpServers && !blocked && !parser.mcpServers.some((s) => s.name === start.ask!.server && SERVER_UP.has(s.status))) {
            blocked = true;
            queue.push({ type: 'error', code: 'CODING_AGENT_APPROVAL_TOOL_BLOCKED', text: APPROVAL_TOOL_BLOCKED });
            await cli.stop();
            break;
          }
        }
        const exit = await cli.exited;
        const base = { exitCode: exit.code, ...(parser.finalAnswer !== undefined && { finalAnswer: parser.finalAnswer }), ...(parser.usage && { usage: parser.usage }) };
        if (unsupported) {
          return { ...base, status: 'failed', error: { code: 'CODING_AGENT_UNSUPPORTED_VERSION', params: { agent: NAME, ...(parser.version && { version: parser.version }) } } };
        }
        if (blocked) return { ...base, status: 'failed', error: { code: 'CODING_AGENT_APPROVAL_TOOL_BLOCKED', params: { agent: NAME, server: start.ask!.server } } };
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
