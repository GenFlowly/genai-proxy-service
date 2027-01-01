import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { cliEnv, startCli } from '../cliProcess';
import {
  appProfilesPrefix, COMMAND_DOMAINS, commandCacheEnv, commandCacheFolder, credentialPaths, foldCase, HISTORY_GLOB, personalPaths, PROTECTED_WORKSPACE_DIRS, PROTECTED_WORKSPACE_FILES,
  protectedWorkspacePaths,
} from '../commandRules';
import { codexModelsFile, readCodexModels } from '../models';
import { EventQueue } from '../queue';
import { AGENT_HOME_ENV } from '../../agentHomes';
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

/** How far a run's start looks for the folder's protected folders and files below its top: folders read, entries kept. */
export const NESTED_LOOK = { folders: 2_000, entries: 64 };

/** Folders not looked in: installed packages' own copies, never the person's settings. */
const NOT_LOOKED_IN = new Set(['node_modules']);

/** A name the nested globs spell as it is (no glob syntax, no comma): what is under any other stays denied, as every nested entry was. */
const PLAIN_NAME = /^[A-Za-z0-9._ @+=~#%&()'-]+$/;

const PROTECTED_NAMES = [...PROTECTED_WORKSPACE_DIRS, ...PROTECTED_WORKSPACE_FILES];

/**
 * The folder's protected folders and files below its top that are there when the run starts (a
 * submodule's or a nested repository's .git, a package's .npmrc or .vscode), relative to the
 * folder, as named on disk: looked for breadth first within NESTED_LOOK, never inside a protected
 * folder, an installed package or a link, and never a link itself, whose read would reach past the
 * folder.
 */
export function nestedProtected(folder: string, look = NESTED_LOOK): string[] {
  const found: string[] = [];
  const queue = [''];
  for (let read = 0; queue.length && read < look.folders; read++) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(folder, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch {
      continue;
    }
    const foldedDir = foldCase(dir);
    for (const entry of entries.filter((item) => PLAIN_NAME.test(item.name))) {
      const relative = dir ? `${dir}/${entry.name}` : entry.name;
      const folded = dir ? `${foldedDir}/${foldCase(entry.name)}` : foldCase(entry.name);
      const name = PROTECTED_NAMES.find((protectedName) => folded === protectedName || folded.endsWith(`/${protectedName}`));
      if (name) {
        if (folded !== name && !entry.isSymbolicLink() && found.length < look.entries) found.push(relative);
      } else if (entry.isDirectory() && !NOT_LOOKED_IN.has(entry.name)) {
        queue.push(relative);
      }
    }
  }
  return found;
}

/**
 * A Codex glob class of any character but these (PLAIN_NAME characters), and the globs for what it
 * must leave out besides. The macOS sandbox ignores case and misreads a negated class that lists two
 * neighbouring letters or digits in any case (`[^fg]` and `[^bC]` take a g and a c; probed), so
 * letters go in lowercase and neighbours as a range (`[^f-g]`); `-`, which can't start one, goes
 * first, or into `,-.` beside a `.`, and a part starting with `,` then needs a glob of its own.
 */
function anyBut(chars: readonly string[]): { glob: string; besides: string[] } {
  const codes = [...new Set(chars.map((c) => c.toLowerCase()))].map((c) => c.codePointAt(0)!);
  const besides = codes.includes(0x2d) && codes.includes(0x2e) ? ['[,]*'] : [];
  if (besides.length) codes.push(0x2c);
  codes.sort((a, b) => a - b);
  const runs: [number, number][] = [];
  for (const code of codes) {
    const last = runs[runs.length - 1];
    if (last && code === last[1] + 1) last[1] = code;
    else runs.push([code, code]);
  }
  const lone = runs.filter(([from, to]) => from === 0x2d && to === 0x2d);
  const body = [...lone, ...runs.filter((run) => !lone.includes(run))]
    .map(([from, to]) => (from === to ? String.fromCodePoint(from) : `${String.fromCodePoint(from)}-${String.fromCodePoint(to)}`)).join('');
  return { glob: `[!${body}]*`, besides };
}

/** Every path part that is none of these names (each a PLAIN_NAME, in lowercase, as the sandbox ignores case), as Codex globs spelled out letter by letter. */
export function noneOf(names: readonly string[]): string[] {
  interface Letters { end: boolean; next: Map<string, Letters> }
  const first: Letters = { end: false, next: new Map() };
  for (const name of names) {
    let at = first;
    for (const c of name) {
      if (!at.next.has(c)) at.next.set(c, { end: false, next: new Map() });
      at = at.next.get(c)!;
    }
    at.end = true;
  }
  const choices: string[] = [];
  const spell = (at: Letters, start: string) => {
    const next = [...at.next.keys()].sort();
    if (start && !at.end) choices.push(start);
    if (next.length) {
      const { glob, besides } = anyBut(next);
      choices.push(`${start}${glob}`, ...besides.map((other) => `${start}${other}`));
    } else {
      choices.push(`${start}?*`);
    }
    for (const c of next) spell(at.next.get(c)!, start + c);
  };
  spell(first, '');
  return choices;
}

/** A Codex glob's choices, in braces when there is more than one. */
const choice = (items: readonly string[]) => (items.length === 1 ? items[0] : `{${items.join(',')}}`);

/** The longest a nested glob's regular expression may be: the macOS sandbox reads no string over 1,023 bytes (probed). */
const REGEX_BUDGET = 960;

/** How long Codex writes a glob out as a sandbox regular expression (seatbelt_regex_for_glob). */
function regexLength(glob: string): number {
  let length = 2;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      length += glob[i + 2] === '/' ? 6 : 2;
      i += glob[i + 2] === '/' ? 2 : 1;
    } else if (c === '*' || c === '?') {
      length += 5;
    } else if (c === '[') {
      length += glob.indexOf(']', i) - i + 1;
      i = glob.indexOf(']', i);
    } else {
      length += /[\\.+()|^$#&\-~]/.test(c) ? 2 : 1;
    }
  }
  return length;
}

/**
 * The protected names as the nested globs name them: all of them, and the folders, each in one
 * choice. Codex takes a path for a glob only when it holds `*`, `?`, `[` or `]` (braces alone
 * are a name), so in a glob of their own each name's first letter is a class.
 */
function nameChoices(names: readonly string[], ownGlob = false): { all: string; dirs: string | null } {
  const spelled = (name: string) => (ownGlob ? `[${name[0]}]${name.slice(1)}` : name);
  const dirs = names.filter((name) => PROTECTED_WORKSPACE_DIRS.includes(name));
  return { all: choice(names.map(spelled)), dirs: dirs.length ? choice(dirs.map(spelled)) : null };
}

/**
 * Codex globs, each for a deny, of the folder's protected folders and files below its top (one
 * folder down or more), but for those that were there at the start (nestedProtected): along the
 * way to each, every other name is denied, so none of those is in any glob. The choices go in as
 * few globs as REGEX_BUDGET allows.
 */
export function nestedDenies(root: string, nested: readonly string[]): string[] {
  // Each folder on the way by its name in lowercase, as the sandbox ignores case, and as named on disk.
  interface Way { named: string; here: Set<string>; under: Map<string, Way> }
  const top: Way = { named: '', here: new Set(), under: new Map() };
  for (const entry of nested) {
    const name = PROTECTED_NAMES.find((protectedName) => foldCase(entry).endsWith(`/${protectedName}`));
    if (!name) continue;
    let at = top;
    for (const part of entry.split('/').slice(0, -name.split('/').length)) {
      if (!at.under.has(part.toLowerCase())) at.under.set(part.toLowerCase(), { named: part, here: new Set(), under: new Map() });
      at = at.under.get(part.toLowerCase())!;
    }
    at.here.add(name);
  }
  const globs: string[] = [];
  const add = (start: string, names: { all: string; dirs: string | null }) => globs.push(`${start}${names.all}`, ...(names.dirs ? [`${start}${names.dirs}/**`] : []));
  const every = nameChoices(PROTECTED_NAMES);
  const visit = (start: string, at: Way, depth: number) => {
    const parts = at.under.size ? noneOf([...at.under.keys()]) : ['*'];
    const room = REGEX_BUDGET - Math.max(regexLength(`${start}//**/${every.all}`), regexLength(`${start}//**/${every.dirs}/**`));
    for (let i = 0; i < parts.length;) {
      const pack = [parts[i++]];
      while (i < parts.length && regexLength(`{${[...pack, parts[i]].join(',')}}`) <= room) pack.push(parts[i++]);
      add(`${start}/${choice(pack)}/**/`, every);
    }
    const missing = PROTECTED_NAMES.filter((name) => !at.here.has(name));
    if (depth > 0 && missing.length) add(`${start}/`, nameChoices(missing, true));
    for (const below of at.under.values()) visit(`${start}/${below.named}`, below, depth + 1);
  };
  visit(root, top, 0);
  return globs;
}

/**
 * About how much of the sandbox policy Codex writes for one deny glob (seatbelt.rs): a read and a
 * write deny of its regular expression, and a rule against moving each folder above it.
 */
function policyCost(glob: string): number {
  let cost = 2 * (regexLength(glob) + 40);
  for (let at = glob; path.dirname(at) !== at; at = path.dirname(at)) cost += regexLength(path.dirname(at)) + 70;
  return cost;
}

/**
 * How much policy the nested denies may cost (policyCost). Codex hands the whole sandbox policy to
 * sandbox-exec as one argument, and the sandbox takes a profile only so large: past about 600,000
 * here every command stops (probed). Entries past it stay denied, as all were before.
 */
export const NESTED_POLICY = 300_000;

/** The nested entries the profile keeps readable: a submodule's or nested repository's .git first, then the rest, nearer the top first, as many as NESTED_POLICY holds. */
function readableNested(roots: readonly string[], nested: readonly string[]): string[] {
  const depth = (entry: string) => entry.split('/').length;
  const order = [...nested].sort((a, b) => Number(!foldCase(a).endsWith('/.git')) - Number(!foldCase(b).endsWith('/.git')) || depth(a) - depth(b));
  const kept: string[] = [];
  for (const entry of order) {
    const cost = roots.map(globLiteral).flatMap((root) => nestedDenies(root, [...kept, entry])).reduce((sum, glob) => sum + policyCost(glob), 0);
    if (cost <= NESTED_POLICY) kept.push(entry);
  }
  return kept;
}

/**
 * The folder's protected folders and files (PROTECTED_WORKSPACE_DIRS and _FILES), read only inside
 * the writable folder (the more specific entry wins): at its top, and below it those there when the
 * run starts (readableNested), so git still reads a submodule's .git and tools a package's .npmrc.
 * Every other one below the top is denied by glob (nestedDenies), as Codex takes a glob for a deny
 * only; so none can be made during the run. Codex matches them in any case and on paths made during
 * the run (probed).
 */
const protectedEntries = (folder: string): Record<string, string> => {
  const roots = [...new Set([folder, realPath(folder)])];
  const nested = readableNested(roots, nestedProtected(folder));
  return Object.fromEntries([
    ...protectedWorkspacePaths(folder).map((target) => [target, 'read']),
    ...roots.flatMap((root) => nested.map((entry) => [path.join(root, entry), 'read'])),
    ...roots.map(globLiteral).flatMap((root) => nestedDenies(root, nested)).map((target) => [target, 'deny']),
  ]);
};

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
const OWN_ENV = [...AGENT_HOME_ENV.codex, 'CODEX_API_KEY'];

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
