import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { CREDENTIAL_PATHS, personalPaths, workspaceInPersonalFolder } from '../commandRules';

/** macOS's sandbox tool, which Claude Code's own sandbox is built on too. */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** Where every run's OpenCode keeps what it downloads (its terminal helper, ripgrep), ours only. */
export function openCodeCacheFolder(home: string): string {
  return path.join(home, 'Library', 'Caches', 'Unbiase Code', 'opencode');
}

/**
 * Saved credentials OpenCode may not read: the app's list for every CLI (UA-163), plus OpenCode's
 * own data folder, where it keeps the person's provider sign-ins.
 */
export function credentialPaths(home: string): string[] {
  return [...CREDENTIAL_PATHS.map((name) => path.join(home, name)), path.join(home, '.local', 'share', 'opencode')];
}

function realPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

const quote = (value: string) => JSON.stringify(value);

/**
 * The folder's own git data, by its path and its real path, and where a .git file points
 * ("gitdir: …"). git runs commands its config and hooks name, and the runner and the person run git
 * in the folder outside any sandbox (UA-226), so OpenCode may write none of it. .git itself is
 * included, so it can't be renamed, replaced or made either.
 */
export function gitPaths(folder: string): string[] {
  const paths = [folder, realPath(folder)].map((root) => path.join(root, '.git'));
  try {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(path.join(folder, '.git'), 'utf8'));
    if (pointer) {
      const dir = path.resolve(folder, pointer[1]);
      paths.push(dir, realPath(dir));
    }
  } catch {
    // .git is a folder, or there's none: nothing more.
  }
  return [...new Set(paths)];
}

/**
 * The macOS sandbox the whole of OpenCode runs in, its server and every tool included. OpenCode's
 * own file tools follow a symlink in the folder to wherever it points, past OpenCode's check for
 * paths outside the folder (UA-127, found live); the sandbox checks the real path. So OpenCode
 * writes only in the folder (never its .git: gitPaths), its run's own folder (its config, data and
 * temporary files) and our cache folder for it; reads no saved credentials and no personal folders (the folder itself still
 * reads when it is in one); and can't ask another app (Terminal, Finder) to
 * do anything. It reaches the network itself: its model is there, and no tool it has at these
 * levels can use it.
 */
export function openCodeProfile(options: { folder: string; runDir: string; home: string; linkedOutside?: string[] }): string {
  const writable = [...new Set([options.folder, realPath(options.folder), options.runDir, realPath(options.runDir), openCodeCacheFolder(options.home)])];
  const linked = options.linkedOutside ?? [];
  // A folder inside a personal folder (code in Documents) is read again: the last rule that matches wins.
  const reopened = workspaceInPersonalFolder(options.folder, options.home);
  return `(version 1)
(allow default)
(deny file-write*
  (require-not (require-any
    ${writable.map((root) => `(subpath ${quote(root)})`).join('\n    ')}
    (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper")
    (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/"))))
(deny file-write*
  ${gitPaths(options.folder).map((target) => `(subpath ${quote(target)})`).join('\n  ')})
(deny file-read*
  ${[...credentialPaths(options.home), ...personalPaths(options.home)].map((target) => `(subpath ${quote(target)})`).join('\n  ')})
${reopened.length ? `(allow file-read*\n  ${reopened.map((target) => `(subpath ${quote(target)})`).join('\n  ')})\n` : ''}${linked.length ? `(deny file-read* file-write*\n  ${linked.map((target) => `(subpath ${quote(target)})`).join('\n  ')})\n` : ''}(deny appleevent-send)
(deny lsopen)
(deny mach-lookup
  (global-name "com.apple.coreservices.appleevents")
  (global-name "com.apple.coreservices.launchservicesd")
  (global-name "com.apple.CoreServices.coreservicesd"))
`;
}

/** Whether target is the folder or in it. */
export function inside(target: string, folder: string): boolean {
  const relative = path.relative(folder, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Where the links in the folder point, when that's outside it. OpenCode reads and writes through
 * a link as if it were the file in the folder (its check for paths outside the folder doesn't
 * resolve links), so a repo carrying a link to a file elsewhere would let it read that file: the
 * sandbox denies these places outright. Links are listed without being followed; .git is skipped.
 * The run can't make new links: no level has a shell.
 */
export function linksOutside(folder: string, timeoutMs = 10_000): Promise<string[]> {
  const root = realPath(folder);
  return new Promise((resolve) => {
    execFile('/usr/bin/find', [folder, '-path', path.join(folder, '.git'), '-prune', '-o', '-type', 'l', '-print0'],
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (_error, stdout) => {
        const targets = new Set<string>();
        for (const link of String(stdout ?? '').split('\0').filter(Boolean)) {
          let target: string;
          try {
            target = fs.realpathSync(link);
          } catch {
            // A link to nothing: where it would point, if made.
            try {
              target = path.resolve(path.dirname(link), fs.readlinkSync(link));
            } catch {
              continue;
            }
          }
          if (!inside(target, root) && !inside(target, folder)) targets.add(target);
        }
        resolve([...targets].sort());
      });
  });
}
