import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * The coding tools' own settings and sign-ins on this Mac, which no probe may touch (UA-465, as
 * UA-128 and UA-398 checked): Claude Code's, Codex's and OpenCode's. Only the stable files are
 * watched: a live Claude Code session writes its history, projects and `~/.claude.json` all the
 * time, so those would make the guard cry wolf on the Mac the tests run on.
 */
export function guardedVendorFiles(home = os.homedir()): string[] {
  return [
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude', 'settings.local.json'),
    path.join(home, '.claude', 'CLAUDE.md'),
    path.join(home, '.claude', '.credentials.json'),
    path.join(home, '.codex', 'config.toml'),
    path.join(home, '.codex', 'auth.json'),
    path.join(home, '.codex', 'AGENTS.md'),
    path.join(home, '.config', 'opencode', 'opencode.json'),
    path.join(home, '.config', 'opencode', 'opencode.jsonc'),
    path.join(home, '.local', 'share', 'opencode', 'auth.json'),
    path.join(home, '.local', 'share', 'opencode', 'opencode.db'),
  ];
}

/** A file's fingerprint: absent, or its size, mtime and content hash. */
function fingerprint(file: string): string {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return `not-a-file`;
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
    return `${stat.size}:${Math.floor(stat.mtimeMs)}:${hash}`;
  } catch {
    return 'absent';
  }
}

export interface VendorGuard {
  /** The files that differ from when the guard was taken, each with before and after. */
  changed(): { file: string; before: string; after: string }[];
}

/** Takes the vendor files as they are now; `changed()` later says which moved. */
export function vendorGuard(home = os.homedir()): VendorGuard {
  const before = new Map(guardedVendorFiles(home).map((file) => [file, fingerprint(file)]));
  return {
    changed: () => [...before.entries()]
      .map(([file, was]) => ({ file, before: was, after: fingerprint(file) }))
      .filter((entry) => entry.before !== entry.after),
  };
}
