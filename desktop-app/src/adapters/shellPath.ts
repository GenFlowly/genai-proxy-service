import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** Where coding CLIs are usually installed, for when the login shell can't be asked. */
export function commonBinFolders(home = os.homedir()): string[] {
  return ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local/bin'), path.join(home, '.npm-global/bin'),
    path.join(home, '.bun/bin'), path.join(home, '.volta/bin'), path.join(home, '.claude/local'), '/usr/bin', '/bin'];
}

let cached: Promise<string> | null = null;

/**
 * The PATH a person's terminal has. An app opened from the Dock gets only /usr/bin:/bin:/usr/sbin:
 * /sbin, so a CLI in /opt/homebrew/bin wouldn't be found. Asked of the login shell once, as VS Code
 * does, with the usual install folders added; falls back to them when the shell doesn't answer.
 */
export function loginShellPath(): Promise<string> {
  if (!cached) {
    cached = new Promise((resolve) => {
      const shell = process.env.SHELL || '/bin/zsh';
      execFile(shell, ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'], { timeout: 5_000, env: process.env }, (error, stdout) => {
        const found = /__PATH__(.*?)__PATH__/s.exec(stdout ?? '');
        const folders = [...(found && !error ? found[1].split(':') : []), ...(process.env.PATH ?? '').split(':'), ...commonBinFolders()];
        resolve([...new Set(folders.filter(Boolean))].join(':'));
      });
    });
  }
  return cached;
}

/** The first executable called `name` on this PATH, or null. */
export function findOnPath(name: string, searchPath: string): string | null {
  for (const folder of searchPath.split(':')) {
    if (!folder) continue;
    const candidate = path.join(folder, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

/**
 * Where an adapter's CLI is. Tests point an unpackaged app at the fake CLI with
 * GENFLOWLY_CLI_PATH_<AGENT> (GENFLOWLY_CLI_PATH_CLAUDE_CODE); a packaged app never reads it.
 */
export async function resolveCli(agentId: string, binary: string, isPackaged: boolean): Promise<{ file: string | null; searchPath: string }> {
  const searchPath = await loginShellPath();
  const override = isPackaged ? undefined : process.env[`GENFLOWLY_CLI_PATH_${agentId.toUpperCase().replace(/-/g, '_')}`];
  if (override) return { file: fs.existsSync(override) ? override : null, searchPath };
  return { file: findOnPath(binary, searchPath), searchPath };
}
