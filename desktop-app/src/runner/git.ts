import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** The diff kept with a job's result; past it the diff is cut, with a note. */
export const MAX_DIFF_BYTES = 2 * 1024 * 1024;

export interface GitState {
  repo: true;
  branch: string | null;
  commit: string | null;
  dirty: boolean;
  /** The folder's whole contents as a git tree, uncommitted changes and new files included. */
  tree: string | null;
}

export type GitSnapshot = GitState | { repo: false };

export interface FileChange {
  path: string;
  added: number;
  removed: number;
}

export interface GitOutcome {
  git: { repo: false } | {
    repo: true;
    branch: string | null;
    commitBefore: string | null;
    commitAfter: string | null;
    dirtyBefore: boolean;
    dirtyAfter: boolean;
  };
  filesChanged: FileChange[];
  diff: string;
  diffTruncated: boolean;
}

/**
 * Settings for every git call the runner makes. The folder's own git config is written by whoever
 * worked in it, the coding agent included, and git runs commands named there: an fsmonitor on
 * status and add, hooks, filter drivers on add, external diff and textconv on diff (UA-226). The
 * runner's git runs outside every sandbox, as the person, so these turn every one of them off.
 * Settings given this way win over every config file.
 */
export const SAFE_SETTINGS: readonly [string, string][] = [
  ['core.fsmonitor', 'false'],
  ['core.useBuiltinFSMonitor', 'false'],
  // No hook can be found under a file.
  ['core.hooksPath', '/dev/null'],
  ['core.sshCommand', 'false'],
  ['core.askPass', ''],
  ['core.gitProxy', ''],
  ['core.pager', 'cat'],
  ['core.editor', 'false'],
  ['sequence.editor', 'false'],
  ['core.alternateRefsCommand', ''],
  ['credential.helper', ''],
  ['diff.external', ''],
  ['gpg.program', 'false'],
  ['gpg.openpgp.program', 'false'],
  ['gpg.ssh.program', 'false'],
  ['gpg.x509.program', 'false'],
  ['gpg.ssh.defaultKeyCommand', 'false'],
  ['protocol.allow', 'never'],
  ['submodule.recurse', 'false'],
  ['diff.submodule', 'short'],
  ['status.submoduleSummary', 'false'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
];

/**
 * Settings with a name of the config's own choosing that name a command (a filter driver, a diff
 * or merge driver, a tool, a pager), and what turns each off. An empty command is no command.
 */
const NAMED_COMMANDS: [RegExp, string][] = [
  [/^filter\..+\.(clean|smudge|process)$/i, ''],
  [/^filter\..+\.required$/i, 'false'],
  [/^diff\..+\.(command|textconv)$/i, ''],
  [/^merge\..+\.driver$/i, ''],
  [/^(diff|merge)tool\..+\.cmd$/i, ''],
  [/^pager\..+$/i, 'false'],
  [/^submodule\..+\.update$/i, 'none'],
  [/^credential\..+\.helper$/i, ''],
  [/^gpg\..+\.program$/i, 'false'],
];

/**
 * git's environment: only what it needs, never the app's own (a GIT_DIR, GIT_EXTERNAL_DIFF or
 * GIT_CONFIG_* there would reach it). No system config, no prompts, no pager or editor, and status
 * doesn't write the folder's index.
 */
function gitEnv(settings: readonly [string, string][]): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_EDITOR: 'false',
    GIT_OPTIONAL_LOCKS: '0',
    // Settings as name and value, so a name with "=" in it can't be misread as -c would.
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
  };
}

function git(folder: string, args: string[], options: { settings?: readonly [string, string][]; env?: Record<string, string>; maxBuffer?: number } = {}): Promise<string | null> {
  const { settings = SAFE_SETTINGS, env = {}, maxBuffer = 64 * 1024 * 1024 } = options;
  return new Promise((resolve) => {
    execFile('git', args, { cwd: folder, maxBuffer, env: { ...gitEnv(settings), ...env } }, (error, stdout) => resolve(error ? null : stdout));
  });
}

/**
 * SAFE_SETTINGS plus, for each named command the folder's repo config sets (its .git/config, the
 * files that includes and the worktree's own config), the setting that turns it off. The person's
 * own global config is theirs, and is left as it is (Git LFS's filter, for one).
 */
export async function folderSettings(folder: string): Promise<[string, string][]> {
  const listed = (await git(folder, ['config', '--list', '--includes', '--name-only', '--show-scope', '-z'])) ?? '';
  const fields = listed.split('\0');
  const named = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [scope, key] = [fields[i], fields[i + 1]];
    if (scope !== 'local' && scope !== 'worktree') continue;
    const off = NAMED_COMMANDS.find(([pattern]) => pattern.test(key));
    if (off) named.set(key, off[1]);
  }
  return [...SAFE_SETTINGS, ...named];
}

/**
 * The folder as it is, as a git tree: tracked files with their uncommitted changes, and new files
 * git doesn't ignore. Built in a copy of the index, so the folder, its index and its branches stay
 * as they were; only the objects git stores for the files are added.
 */
async function workTree(folder: string, settings: readonly [string, string][]): Promise<string | null> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-git-'));
  const index = path.join(scratch, 'index');
  try {
    const real = (await git(folder, ['rev-parse', '--git-path', 'index'], { settings }))?.trim();
    if (real && fs.existsSync(path.resolve(folder, real))) fs.copyFileSync(path.resolve(folder, real), index);
    const env = { GIT_INDEX_FILE: index };
    // git add looks into a nested repo it already has an entry for, by running git there under
    // that repo's own config. Without the entry it reads only the commit the repo is at.
    const nested = ((await git(folder, ['ls-files', '-s', '-z'], { settings, env })) ?? '').split('\0')
      .filter((entry) => entry.startsWith('160000 ')).map((entry) => entry.slice(entry.indexOf('\t') + 1))
      .filter((entry) => fs.existsSync(path.join(folder, entry, '.git')));
    for (let i = 0; i < nested.length; i += 200) {
      if ((await git(folder, ['update-index', '--force-remove', '--', ...nested.slice(i, i + 200)], { settings, env })) === null) return null;
    }
    if ((await git(folder, ['add', '-A'], { settings, env })) === null) return null;
    return (await git(folder, ['write-tree'], { settings, env }))?.trim() || null;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Where the folder stands: its branch, commit and whether it has uncommitted changes. A repo nested
 * in the folder counts by the commit it is at, not by its own changes: looking into those would
 * run git there, by that repo's own config.
 */
export async function snapshot(folder: string): Promise<GitSnapshot> {
  return snapshotWith(folder, await folderSettings(folder));
}

async function snapshotWith(folder: string, settings: readonly [string, string][]): Promise<GitSnapshot> {
  if ((await git(folder, ['rev-parse', '--is-inside-work-tree'], { settings }))?.trim() !== 'true') return { repo: false };
  const branch = (await git(folder, ['rev-parse', '--abbrev-ref', 'HEAD'], { settings }))?.trim() ?? null;
  const commit = (await git(folder, ['rev-parse', 'HEAD'], { settings }))?.trim() ?? null;
  const status = (await git(folder, ['status', '--porcelain', '--ignore-submodules=dirty'], { settings })) ?? '';
  return { repo: true, branch: branch === 'HEAD' ? null : branch, commit, dirty: status.trim() !== '', tree: await workTree(folder, settings) };
}

/** Cuts text to a number of bytes, on a whole character. */
export function cutBytes(text: string, max: number): { text: string; cut: boolean } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return { text, cut: false };
  return { text: bytes.subarray(0, max).toString('utf8').replace(/�+$/, ''), cut: true };
}

/**
 * What the run changed: the folder after it against the folder before it, so changes it found
 * there aren't counted as its own. Commits it made, uncommitted changes and new files alike, binary
 * files as git lists them. The diff is capped at MAX_DIFF_BYTES.
 */
export async function outcome(folder: string, before: GitSnapshot, maxDiffBytes = MAX_DIFF_BYTES): Promise<GitOutcome> {
  const settings = await folderSettings(folder);
  const after = await snapshotWith(folder, settings);
  if (!before.repo || !after.repo) return { git: { repo: false }, filesChanged: [], diff: '', diffTruncated: false };
  const from = before.tree ?? before.commit ?? 'HEAD';
  const to = after.tree;
  const range = to ? [from, to] : [from];
  const filesChanged: FileChange[] = [];
  for (const line of ((await git(folder, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', ...range], { settings })) ?? '').split('\n')) {
    const [added, removed, file] = line.split('\t');
    if (file) filesChanged.push({ path: file, added: Number(added) || 0, removed: Number(removed) || 0 });
  }
  const diff = (await git(folder, ['diff', '--no-ext-diff', '--no-textconv', ...range], { settings })) ?? '';
  const { text, cut } = cutBytes(diff, maxDiffBytes);
  return {
    git: { repo: true, branch: after.branch, commitBefore: before.commit, commitAfter: after.commit, dirtyBefore: before.dirty, dirtyAfter: after.dirty },
    filesChanged,
    diff: cut ? `${text}\n[The diff was cut at ${Math.round(maxDiffBytes / 1024 / 1024)} MB.]\n` : text,
    diffTruncated: cut,
  };
}
