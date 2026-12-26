import fs from 'fs';
import path from 'path';

/**
 * What a command may reach at "Edit files and run commands", whichever CLI runs it (UA-163). Each
 * adapter turns these into its own CLI's sandbox settings.
 */

/**
 * Where a command may connect by default: package registries and GitHub. A deployment may name its
 * own list instead (readCommandDomains in main/buildTarget.ts); each adapter takes the list it runs with.
 */
export const COMMAND_DOMAINS: readonly string[] = [
  'registry.npmjs.org', 'registry.yarnpkg.com',
  'pypi.org', 'files.pythonhosted.org',
  'crates.io', 'index.crates.io', 'static.crates.io',
  'proxy.golang.org', 'sum.golang.org',
  'rubygems.org',
  'github.com', '*.github.com', '*.githubusercontent.com',
];

/** A host a command may reach, as the sandboxes take it: a lowercase name with a dot, or `*.` and one; never `*` alone, a port or a scheme. */
const DOMAIN = /^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * A deployment's command domains, a list or a comma-separated string: null when there is none or
 * any entry isn't a host (so the default stays), an empty list when it names none (commands reach
 * nothing).
 */
export function parseCommandDomains(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  const entries = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : null;
  if (!entries) return null;
  const domains = entries.map((entry) => (typeof entry === 'string' ? entry.trim().toLowerCase() : null));
  if (domains.some((domain) => domain === null)) return null;
  const named = (domains as string[]).filter(Boolean);
  if (typeof value === 'string' && !value.trim()) return [];
  return named.every((domain) => DOMAIN.test(domain)) ? [...new Set(named)] : null;
}

/**
 * Folders and files in a workspace folder that configure or run code outside a run (UA-689, UA-711):
 * git's own data and hooks (and the hook managers' folders), Claude Code's, Codex's, Cursor's and
 * the editor's settings, the CI workflows, the folder's MCP setup, direnv's file, the package
 * managers' settings and the pre-commit setup. What a run wrote there would run at the person's
 * next git, claude, codex, editor or package manager session in the folder, outside every sandbox,
 * so no run may write them, at the folder's top or below. A folder is protected itself as well as
 * what is in it, so a command can't rename it, delete it or put a link in its place. Paths are
 * relative to the folder.
 */
export const PROTECTED_WORKSPACE_DIRS = [
  '.git', '.claude', '.vscode', '.github/workflows', '.github/actions', '.husky', '.githooks', '.codex', '.cursor', '.opencode', '.idea',
  '.devcontainer', '.zed',
];
export const PROTECTED_WORKSPACE_FILES = [
  '.mcp.json', '.envrc', '.npmrc', '.yarnrc', '.yarnrc.yml', '.yarnrc.yaml', '.pre-commit-config.yaml', 'opencode.json', 'mise.toml', '.mise.toml',
];

/** Every protected path of a folder, for the sandboxes that take paths: its folders and its files at the top. */
export function protectedWorkspacePaths(folder: string): string[] {
  return folderPaths(folder).flatMap((root) => [...PROTECTED_WORKSPACE_DIRS, ...PROTECTED_WORKSPACE_FILES].map((name) => path.join(root, name)));
}

/**
 * The characters macOS's file system takes for a letter, or for two or three letters in a row,
 * besides their two cases: APFS compares names by Unicode's full case folding (probed on every code
 * point), so `ſ` is an s, the Kelvin sign a k, `ß` and `ẞ` are ss, and each Latin ligature is its
 * letters. Seatbelt compares paths the same way (probed); a matcher of our own or a CLI's does not.
 */
export const CASE_FOLDS: Readonly<Record<string, readonly string[]>> = {
  k: ['\u212A'], s: ['\u017F'],
  ss: ['\u00DF', '\u1E9E'], ff: ['\uFB00'], fi: ['\uFB01'], fl: ['\uFB02'], ffi: ['\uFB03'], ffl: ['\uFB04'], st: ['\uFB05', '\uFB06'],
};

const FOLDED_TO = new Map(Object.entries(CASE_FOLDS).flatMap(([letters, chars]) => chars.map((c) => [c, letters] as const)));

/** A name as macOS's file system compares it: lowercase, each character in CASE_FOLDS as its letters. */
export function foldCase(name: string): string {
  return [...name.toLowerCase()].map((c) => FOLDED_TO.get(c) ?? c).join('');
}

/** Whether a path inside the folder (relative to it) is one a run may not write: a protected folder, inside one, or a protected file, at any depth. Case is ignored, as macOS's file system does. */
export function isProtectedWorkspacePath(relative: string): boolean {
  const parts = relative.split(/[\\/]+/).filter((part) => part && part !== '.').map(foldCase);
  for (let i = 0; i < parts.length; i++) {
    const rest = parts.slice(i).join('/');
    if (PROTECTED_WORKSPACE_DIRS.some((dir) => rest === dir || rest.startsWith(`${dir}/`))) return true;
  }
  return parts.length > 0 && PROTECTED_WORKSPACE_FILES.includes(parts[parts.length - 1]);
}

/** Characters a gitignore-style pattern reads as syntax; a path's own are escaped so they match only themselves. */
const GLOB_SYNTAX = /[\\[\]*]/g;

/**
 * A literal path as a gitignore-style pattern. `\\`, `[`, `]` and `*` are escaped; a `?` stays the
 * one-character wildcard, which matches a `?` too: neither `\\?` nor `[?]` matches one in every
 * version of node-ignore (the matcher Claude Code's rules use), and a deny rule that also covers a
 * neighbour one letter apart is still safe.
 */
export function globEscape(literal: string): string {
  return literal.replace(GLOB_SYNTAX, (c) => `\\${c}`);
}

/** How many spellings globAnyCase writes out for one path before it takes one loose pattern instead. */
export const MAX_SPELLINGS = 4;

/**
 * A literal path as gitignore-style patterns that match it in any case, as macOS's file system
 * does: each letter a class of both cases and the characters CASE_FOLDS takes for it, and where two
 * or three letters in a row have a character of their own (`fl`, `ss`, ...) a spelling with that
 * character too. A path with more than MAX_SPELLINGS of them gets one loose pattern instead, with
 * any run of characters in each such place: a deny rule that also covers a neighbour is still safe.
 */
export function globAnyCase(literal: string): string[] {
  // Each character as the letters it folds to, one by one, or, escaped, as itself when it folds to anything else.
  const tokens = [...literal].flatMap((c): (string | { raw: string })[] => (/^[a-z]+$/.test(foldCase(c)) ? [...foldCase(c)] : [{ raw: globEscape(c) }]));
  const piece = (token: string | { raw: string }) => (typeof token === 'string' ? `[${token}${token.toUpperCase()}${(CASE_FOLDS[token] ?? []).join('')}]` : token.raw);
  // The runs of letters that start at each token and have a character of their own.
  const runs = tokens.map((_, at) => Object.keys(CASE_FOLDS).filter((run) => {
    const next = tokens.slice(at, at + run.length);
    return run.length > 1 && next.every((token) => typeof token === 'string') && next.join('') === run;
  }));
  const counts: number[] = [];
  for (let at = tokens.length; at >= 0; at--) {
    counts[at] = at === tokens.length ? 1 : Math.min(MAX_SPELLINGS + 1, counts[at + 1] + runs[at].reduce((sum, run) => sum + counts[at + run.length], 0));
  }
  const spell = (at: number): string[] => (at === tokens.length ? [''] : [
    ...spell(at + 1).map((rest) => piece(tokens[at]) + rest),
    ...runs[at].flatMap((run) => spell(at + run.length).map((rest) => `[${CASE_FOLDS[run].join('')}]${rest}`)),
  ]);
  if (counts[0] <= MAX_SPELLINGS) return spell(0);
  const inRun = tokens.map((_, i) => runs.some((starting, at) => starting.some((run) => at <= i && i < at + run.length)));
  return [tokens.map(piece).join(''), tokens.map((token, i) => (!inRun[i] ? piece(token) : i > 0 && inRun[i - 1] ? '' : '*')).join('')];
}

/** The folder by its path and by its real path, the one a tool's check may see. */
export function folderPaths(folder: string): string[] {
  return [...new Set([folder, realPath(folder)])];
}

/**
 * Saved credentials in the home folder that a command may not read (UA-234): keys and tokens; the
 * login Keychain's files, without which a command can't open the Keychain at all (probed: the
 * `security` tool then finds nothing in it, and TLS still works); npm's and git's saved tokens
 * (`.npmrcs` is where the npmrc tool keeps the files `.npmrc` links to); and the sign-ins of the
 * coding CLIs, Claude Code's, Codex's and OpenCode's data, state and settings.
 */
export const CREDENTIAL_PATHS = [
  '.ssh', '.aws', '.config/gh', '.gnupg', '.netrc', '.docker', '.kube',
  '.config/gcloud', '.azure', '.fly', '.pypirc', '.cargo/credentials', '.cargo/credentials.toml', '.terraform.d',
  'Library/Keychains',
  '.npmrc', '.npmrcs', '.git-credentials',
  '.claude', '.codex', '.local/share/opencode', '.local/state/opencode', '.config/opencode',
  // Shells' and REPLs' histories: commands typed with a token in them.
  '.bash_history', '.zsh_history', '.sh_history', '.zsh_sessions', '.bash_sessions', '.python_history', '.node_repl_history',
  '.psql_history', '.mysql_history', '.sqlite_history', '.irb_history', '.lesshst', '.local/share/fish/fish_history',
];

/** Every other history file at the top of the home folder (`.<name>_history`), as a glob, for the sandboxes that take one. */
export const HISTORY_GLOB = '.*_history';

/**
 * Our app's own profiles (UA-234), by the start of their folder's name: "Unbiase Code", "Unbiase
 * Code E2E" and any other. They hold the person's sign-in to Unbiase AI and the local MCP servers'
 * encrypted secrets. Each adapter matches every folder whose name starts with it.
 */
export const APP_PROFILES = 'Library/Application Support/Unbiase Code';

/**
 * What in an app profile a run must never read or change (UA-681), for a CLI whose own file tools
 * run outside the OS sandbox: the trust records and secrets (every JSON at its top), the agent data
 * folder's index and store, the engine's data, and the window's storage, cookies and sign-ins. The
 * agent data folder's workspaces stay out of it, as a run's learned notes folder is in one; anything
 * else outside the run's folders is refused by the app's own check (runner/pathPolicy.ts).
 */
export const APP_PROFILE_GUARDED = [
  '*.json', '*.json.tmp', 'agent-data/*.json', 'agent-data/*.sqlite*', 'engine-data', 'engine', 'updates', 'opened', 'models',
  'Cookies*', 'Local Storage', 'Local State', 'Session Storage', 'IndexedDB', 'WebStorage', 'Network Persistent State', 'Preferences',
  'Partitions', 'Service Worker', 'blob_storage', 'Trust Tokens*', 'TransportSecurity', '*.log', '*.log.*',
];

/** The start of the app's profile folders' paths in this home folder. */
export function appProfilesPrefix(home: string): string {
  return path.join(home, APP_PROFILES);
}

/**
 * The coding CLIs' own variables that move their sign-in folders elsewhere (the adapters pass them
 * on to their CLI): those folders are denied too.
 */
export const SIGN_IN_FOLDER_ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'];

/**
 * The saved credentials, as full paths in this home folder, plus a CLI's sign-in folder moved with
 * SIGN_IN_FOLDER_ENV (never the home folder or one around it), each followed by the real path a
 * link leads to (`.npmrc` is often a link): the sandboxes check the path a file is opened by.
 */
export function credentialPaths(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const moved = SIGN_IN_FOLDER_ENV.map((name) => env[name])
    .filter((folder): folder is string => !!folder && path.isAbsolute(folder) && !within(home, folder));
  return [...new Set([...CREDENTIAL_PATHS.map((name) => path.join(home, name)), ...moved].flatMap((target) => [target, realPath(target)]))];
}

/**
 * Folders in the home folder that hold the person's own files and data, which a command may not
 * read either: documents, downloads and media, iCloud Drive, and the Mail, Messages, Safari,
 * Contacts, Calendar and Photos data in Library. git, node, npm, python and pip read none of them
 * (probed with the sandbox's denial log, UA-126). A workspace folder inside one stays usable: each
 * adapter lets the folder itself through.
 */
export const PERSONAL_PATHS = [
  'Documents', 'Desktop', 'Downloads', 'Pictures', 'Movies', 'Music',
  'Library/Mobile Documents',
  'Library/Mail', 'Library/Messages', 'Library/Safari',
  'Library/Application Support/AddressBook', 'Library/Calendars', 'Library/Photos',
];

/** The personal folders, as full paths in this home folder. */
export function personalPaths(home: string): string[] {
  return PERSONAL_PATHS.map((name) => path.join(home, name));
}

function realPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

/** Whether target is folder or inside it. */
function within(target: string, folder: string): boolean {
  const relative = path.relative(folder, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * The workspace folder, by its path and its real path, when it is in a personal folder (or is
 * one): the sandbox then lets it through, after denying the personal folders. Empty otherwise, so
 * nothing around a folder elsewhere is ever opened up.
 */
export function workspaceInPersonalFolder(folder: string, home: string): string[] {
  const names = [...new Set([folder, realPath(folder)])];
  const denied = personalPaths(home).flatMap((target) => [target, realPath(target)]);
  return names.some((name) => denied.some((target) => within(name, target))) ? names : [];
}

/**
 * The cache folder sandboxed commands share: package managers download into it instead of the
 * person's own caches, so nothing a command writes reaches their work outside our app.
 */
export function commandCacheFolder(home: string): string {
  return path.join(home, 'Library', 'Caches', 'Unbiase Code', 'commands');
}

/**
 * The package managers' cache settings, pointed into commandCacheFolder. npm's own settings file is
 * an empty one: ~/.npmrc may hold tokens and is denied (UA-234). /dev/null is always empty, so a
 * command can't leave settings there for the next run.
 */
export function commandCacheEnv(home: string): Record<string, string> {
  const at = (name: string) => path.join(commandCacheFolder(home), name);
  return {
    NPM_CONFIG_USERCONFIG: '/dev/null',
    npm_config_cache: at('npm'),
    npm_config_store_dir: at('pnpm'),
    YARN_CACHE_FOLDER: at('yarn'),
    PIP_CACHE_DIR: at('pip'),
    GOCACHE: at('go-build'),
    GOMODCACHE: at('go-mod'),
  };
}
