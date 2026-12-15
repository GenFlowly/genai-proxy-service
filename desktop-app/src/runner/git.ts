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

function git(folder: string, args: string[], env: Record<string, string> = {}, maxBuffer = 64 * 1024 * 1024): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: folder, maxBuffer, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '', ...env } },
      (error, stdout) => resolve(error ? null : stdout));
  });
}

/**
 * The folder as it is, as a git tree: tracked files with their uncommitted changes, and new files
 * git doesn't ignore. Built in a copy of the index, so the folder, its index and its branches stay
 * as they were; only the objects git stores for the files are added.
 */
async function workTree(folder: string): Promise<string | null> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-git-'));
  const index = path.join(scratch, 'index');
  try {
    const real = (await git(folder, ['rev-parse', '--git-path', 'index']))?.trim();
    if (real && fs.existsSync(path.resolve(folder, real))) fs.copyFileSync(path.resolve(folder, real), index);
    const env = { GIT_INDEX_FILE: index };
    if ((await git(folder, ['add', '-A'], env)) === null) return null;
    return (await git(folder, ['write-tree'], env))?.trim() || null;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Where the folder stands: its branch, commit and whether it has uncommitted changes. */
export async function snapshot(folder: string): Promise<GitSnapshot> {
  if ((await git(folder, ['rev-parse', '--is-inside-work-tree']))?.trim() !== 'true') return { repo: false };
  const branch = (await git(folder, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() ?? null;
  const commit = (await git(folder, ['rev-parse', 'HEAD']))?.trim() ?? null;
  const status = (await git(folder, ['status', '--porcelain'])) ?? '';
  return { repo: true, branch: branch === 'HEAD' ? null : branch, commit, dirty: status.trim() !== '', tree: await workTree(folder) };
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
  const after = await snapshot(folder);
  if (!before.repo || !after.repo) return { git: { repo: false }, filesChanged: [], diff: '', diffTruncated: false };
  const from = before.tree ?? before.commit ?? 'HEAD';
  const to = after.tree;
  const range = to ? [from, to] : [from];
  const filesChanged: FileChange[] = [];
  for (const line of ((await git(folder, ['diff', '--numstat', ...range])) ?? '').split('\n')) {
    const [added, removed, file] = line.split('\t');
    if (file) filesChanged.push({ path: file, added: Number(added) || 0, removed: Number(removed) || 0 });
  }
  const diff = (await git(folder, ['diff', ...range])) ?? '';
  const { text, cut } = cutBytes(diff, maxDiffBytes);
  return {
    git: { repo: true, branch: after.branch, commitBefore: before.commit, commitAfter: after.commit, dirtyBefore: before.dirty, dirtyAfter: after.dirty },
    filesChanged,
    diff: cut ? `${text}\n[The diff was cut at ${Math.round(maxDiffBytes / 1024 / 1024)} MB.]\n` : text,
    diffTruncated: cut,
  };
}
