import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

/** The diff kept with a job's result; past it the diff is cut, with a note. */
export const MAX_DIFF_BYTES = 2 * 1024 * 1024;

export interface GitState {
  repo: true;
  branch: string | null;
  commit: string | null;
  dirty: boolean;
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

function git(folder: string, args: string[], maxBuffer = 64 * 1024 * 1024): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: folder, maxBuffer, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '' } },
      (error, stdout) => resolve(error ? null : stdout));
  });
}

/** Where the folder stands: its branch, commit and whether it has uncommitted changes. */
export async function snapshot(folder: string): Promise<GitSnapshot> {
  if ((await git(folder, ['rev-parse', '--is-inside-work-tree']))?.trim() !== 'true') return { repo: false };
  const branch = (await git(folder, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() ?? null;
  const commit = (await git(folder, ['rev-parse', 'HEAD']))?.trim() ?? null;
  const status = (await git(folder, ['status', '--porcelain'])) ?? '';
  return { repo: true, branch: branch === 'HEAD' ? null : branch, commit, dirty: status.trim() !== '' };
}

/** Cuts text to a number of bytes, on a whole character. */
export function cutBytes(text: string, max: number): { text: string; cut: boolean } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return { text, cut: false };
  return { text: bytes.subarray(0, max).toString('utf8').replace(/�+$/, ''), cut: true };
}

/**
 * What the run changed, against where the folder was before it: commits it made and uncommitted
 * changes alike, plus new files git doesn't track yet. The diff is capped at MAX_DIFF_BYTES.
 */
export async function outcome(folder: string, before: GitSnapshot, maxDiffBytes = MAX_DIFF_BYTES): Promise<GitOutcome> {
  const after = await snapshot(folder);
  if (!before.repo || !after.repo) return { git: { repo: false }, filesChanged: [], diff: '', diffTruncated: false };
  const base = before.commit ?? 'HEAD';
  const filesChanged: FileChange[] = [];
  for (const line of ((await git(folder, ['diff', '--numstat', base])) ?? '').split('\n')) {
    const [added, removed, file] = line.split('\t');
    if (file) filesChanged.push({ path: file, added: Number(added) || 0, removed: Number(removed) || 0 });
  }
  let diff = (await git(folder, ['diff', base])) ?? '';
  const untracked = ((await git(folder, ['ls-files', '--others', '--exclude-standard'])) ?? '').split('\n').filter(Boolean);
  for (const file of untracked) {
    const text = fs.readFileSync(path.join(folder, file), 'utf8');
    const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n');
    filesChanged.push({ path: file, added: lines.length, removed: 0 });
    diff += `diff --git a/${file} b/${file}\nnew file\n--- /dev/null\n+++ b/${file}\n${lines.map((l) => `+${l}`).join('\n')}\n`;
  }
  const { text, cut } = cutBytes(diff, maxDiffBytes);
  return {
    git: { repo: true, branch: after.branch, commitBefore: before.commit, commitAfter: after.commit, dirtyBefore: before.dirty, dirtyAfter: after.dirty },
    filesChanged,
    diff: cut ? `${text}\n[The diff was cut at ${Math.round(maxDiffBytes / 1024 / 1024)} MB.]\n` : text,
    diffTruncated: cut,
  };
}
