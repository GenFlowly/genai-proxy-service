import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AgentConnectionsForRun } from '../types';

/** The largest `.claude.json` read; a bigger one counts as unreadable. */
const MAX_CLAUDE_JSON_BYTES = 16 * 1024 * 1024;

/** Claude Code's global config: `.claude.json` inside CLAUDE_CONFIG_DIR when that is an absolute path, else in the home folder. */
export function claudeJsonPath(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const dir = env.CLAUDE_CONFIG_DIR && path.isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : home;
  return path.join(dir, '.claude.json');
}

function readClaudeJson(file: string): Record<string, unknown> {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_CLAUDE_JSON_BYTES) return {};
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The folder and every folder above it, by the path given and by its real path. */
function folderAndParents(folder: string): string[] {
  const starts = [path.resolve(folder)];
  try {
    starts.push(fs.realpathSync(folder));
  } catch {
    // A folder that is gone is looked up by its path alone.
  }
  const found = new Set<string>();
  for (const start of starts) {
    for (let dir = start; ; dir = path.dirname(dir)) {
      found.add(dir);
      if (path.dirname(dir) === dir) break;
    }
  }
  return [...found];
}

/**
 * Whether the person told Claude Code to trust this folder (its "trust this folder" question,
 * answered for it or a folder above it). `claude -p` never asks, and would run an untrusted folder's
 * own hooks, settings and `.mcp.json` servers.
 */
export function folderTrusted(root: Record<string, unknown>, folder: string): boolean {
  const projects = root.projects && typeof root.projects === 'object' ? (root.projects as Record<string, unknown>) : {};
  return folderAndParents(folder).some((dir) => {
    const project = projects[dir];
    return !!project && typeof project === 'object' && (project as Record<string, unknown>).hasTrustDialogAccepted === true;
  });
}

/**
 * What a run in `folder` takes from the person's own Claude Code: every connection it has but the
 * ones turned off for Unbiase runs (`off`, by the names Claude Code lists them under), Claude in
 * Chrome when the person has it on, and the folder's own settings only when Claude Code trusts it.
 * Only `claudeInChromeDefaultEnabled` and the projects' `hasTrustDialogAccepted` are read; nothing
 * of the file is kept or logged.
 */
export function claudeCodeConnections(folder: string, off: readonly string[], claudeJson: string = claudeJsonPath()): AgentConnectionsForRun {
  const root = readClaudeJson(claudeJson);
  return {
    deniedServerNames: [...new Set(off.filter((name) => name.length > 0))],
    chrome: root.claudeInChromeDefaultEnabled === true,
    folderTrusted: folderTrusted(root, folder),
  };
}
