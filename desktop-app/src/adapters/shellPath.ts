import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** Where coding CLIs are usually installed, for when the login shell can't be asked. */
export function commonBinFolders(home = os.homedir()): string[] {
  return ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local/bin'), path.join(home, '.npm-global/bin'),
    path.join(home, '.bun/bin'), path.join(home, '.volta/bin'), path.join(home, '.claude/local'), '/usr/bin', '/bin'];
}

/** How long the login shell gets to give its PATH. */
export const LOGIN_SHELL_LIMIT_MS = 5_000;

/**
 * The PATH the login shell prints, or null when it fails or takes longer than `limitMs`. The shell
 * runs in a process group of its own, and the whole group gets SIGKILL: at the limit, because an
 * interactive zsh ignores SIGTERM, and when the shell is done, so nothing its startup files started
 * is left running.
 */
export function askLoginShell(shell: string, env: NodeJS.ProcessEnv, limitMs = LOGIN_SHELL_LIMIT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    let stdout = '';
    let exitCode: number | null = null;
    let done = false;
    const child = spawn(shell, ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'], { env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Nothing of it is left.
      }
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killGroup();
      const found = /__PATH__(.*?)__PATH__/s.exec(stdout);
      resolve(found && exitCode === 0 ? found[1] : null);
    };
    const timer = setTimeout(finish, limitMs);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => (stdout += chunk));
    child.on('exit', (code) => {
      exitCode = code;
      if (!done) killGroup();
    });
    child.on('close', finish);
    child.on('error', finish);
  });
}

/** The shell's PATH when it gave one, then this app's own PATH and the usual install folders, each once. */
export function withUsualFolders(shellPath: string | null, appPath = process.env.PATH ?? ''): string {
  const folders = [...(shellPath ? shellPath.split(':') : []), ...appPath.split(':'), ...commonBinFolders()];
  return [...new Set(folders.filter(Boolean))].join(':');
}

let cached: Promise<string> | null = null;

/**
 * The PATH a person's terminal has. An app opened from the Dock gets only /usr/bin:/bin:/usr/sbin:
 * /sbin, so a CLI in /opt/homebrew/bin wouldn't be found. Asked of the login shell once, as VS Code
 * does, with the usual install folders added; falls back to them when the shell doesn't answer.
 */
export function loginShellPath(): Promise<string> {
  if (!cached) cached = askLoginShell(process.env.SHELL || '/bin/zsh', process.env).then((found) => withUsualFolders(found));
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
