import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { appProfilesPrefix, credentialPaths as savedCredentials, personalPaths, PROTECTED_WORKSPACE_DIRS, PROTECTED_WORKSPACE_FILES, workspaceInPersonalFolder } from '../commandRules';

/** macOS's sandbox tool, which Claude Code's own sandbox is built on too. */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/**
 * Saved credentials OpenCode may not read: the app's list for every CLI (UA-163, UA-234), which
 * has OpenCode's own data, state and config folders (the person's provider sign-ins, and the
 * password of their own OpenCode server, which runs outside any sandbox), plus PyPI's token file.
 */
export function credentialPaths(home: string): string[] {
  return [...new Set([...savedCredentials(home), path.join(home, '.pypirc')])];
}

/** Every history file at the top of the home folder (`.<name>_history`), as a sandbox regular expression. */
export const historyFiles = (home: string) => `^${regexQuote(home)}/\\.[^/]*_history$`;

/**
 * The app's own profiles (its window's sign-in among them), as a regular expression: every folder
 * beside the app's whose name starts with "Unbiase ", "Unbiase Code E2E" and an older "Unbiase AI"
 * included.
 */
export function appProfiles(home: string): string {
  return `^${regexQuote(path.join(path.dirname(appProfilesPrefix(home)), 'Unbiase '))}`;
}

function realPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

const quote = (value: string) => JSON.stringify(value);
const regexQuote = (value: string) => value.replace(/[\\^$.*+?()[\]{}|"#]/g, '\\$&');
/** A path, and its real path when that differs (/var and /private/var). */
export const spellings = (target: string) => [...new Set([target, realPath(target)])];
const subpaths = (targets: string[]) => targets.map((target) => `(subpath ${quote(target)})`).join('\n  ');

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
 * The system services a sandboxed process may ask for: those Claude Code's own sandbox allows
 * (logging, fonts, directory lookups, certificate checks, preference reads), nothing else. The
 * Keychain, the clipboard, Spotlight, Shortcuts, Launch Services and Apple events stay out of
 * reach: each would act outside the sandbox on its behalf (UA-215, probed).
 */
export const SYSTEM_SERVICES = [
  'com.apple.audio.systemsoundserver',
  'com.apple.distributed_notifications@Uv3',
  'com.apple.FontObjectsServer',
  'com.apple.fonts',
  'com.apple.logd',
  'com.apple.lsd.mapdb',
  'com.apple.PowerManagement.control',
  'com.apple.system.logger',
  'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.opendirectoryd.membership',
  'com.apple.bsd.dirhelper',
  'com.apple.trustd.agent',
  'com.apple.cfprefsd.agent',
  'com.apple.cfprefsd.daemon',
];

/** What no process in either sandbox may do: reach other apps, their processes or system services. */
export function shutIn(): string {
  return `(deny signal)
(allow signal (target same-sandbox))
(deny process-info*)
(allow process-info* (target same-sandbox))
(deny user-preference-write)
(deny appleevent-send)
(deny lsopen)
(deny mach-lookup)
(allow mach-lookup
  ${SYSTEM_SERVICES.map((name) => `(global-name ${quote(name)})`).join('\n  ')})
`;
}

/** Reads denied in both sandboxes: saved credentials, the app's profiles and the person's own folders. */
export function deniedReads(home: string): string {
  return `(deny file-read*
  ${subpaths([...credentialPaths(home), ...personalPaths(home)])}
  (regex #"${historyFiles(home)}")
  (regex #"${appProfiles(home)}"))
`;
}

/**
 * No process in the sandbox reads another's startup environment (KERN_PROCARGS2): not the
 * person's other programs' (their tokens, a local MCP server's secret), and not OpenCode's own
 * server's, which holds its password (UA-233). Only this pair of rules stops it; neither does
 * alone. It hides the environment of every process outside the reader's own terminal session:
 * OpenCode runs each command in a session of its own, so a command reads only its own children's.
 * Its cost: ps and top can't start in the sandbox. The run's own process tracking runs in the
 * app, outside it.
 */
export const HIDDEN_ENVIRONMENTS = `(deny process-info-pidinfo (target others))
(deny sysctl-read (sysctl-name-prefix "kern.procargs"))
`;

export const DEVICES = `(literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper")
    (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/")`;

export interface ProfileOptions {
  folder: string;
  runDir: string;
  home: string;
  /** Where the folder's links point outside it (linksOutside). */
  linkedOutside?: string[];
  /** Our proxy for the run: the only place on the network OpenCode and its commands may connect to. */
  proxyPort: number;
  /** The port OpenCode's server listens on: the only one anything in the sandbox may listen on. */
  serverPort: number;
  /** Folders of sockets the run's MCP servers listen on (the runner's, outside the sandbox). */
  socketDirs?: string[];
  /** The commands' shared cache folder (commandCacheFolder). */
  commandCache: string;
  /** The app's own data folders, by their path: never read or written, wherever they are (UA-681). */
  appDirs?: string[];
}

/** A name as a sandbox regular expression that matches it in any case, as macOS's file system does. */
function anyCase(name: string): string {
  return [...name].map((c) => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : regexQuote(c))).join('');
}

/**
 * The folder's protected folders and files (commandRules' PROTECTED_WORKSPACE_DIRS and _FILES), at
 * its top and below, by its path and its real path, in any case, as sandbox regular expressions:
 * OpenCode may write none of them, nor make, rename or replace one (UA-689, UA-711).
 */
export function protectedWorkspaceRegexes(folder: string): string[] {
  return spellings(folder).flatMap((root) => [
    ...PROTECTED_WORKSPACE_DIRS.map((dir) => `^${regexQuote(root)}(/.*)?/${anyCase(dir)}(/|$)`),
    ...PROTECTED_WORKSPACE_FILES.map((file) => `^${regexQuote(root)}(/.*)?/${anyCase(file)}$`),
  ]);
}

/** The folders in a run's own folder OpenCode writes: not its config, the agent's note or the profiles. */
export const RUN_WRITABLE = ['data', 'state', 'tmp', 'cache'];

/**
 * The macOS sandbox the whole of OpenCode runs in: its server, every tool, and at Edit files and
 * run commands every command (UA-215). OpenCode's own file tools follow a symlink in the folder to
 * wherever it points, past OpenCode's check for paths outside the folder (UA-127, found live); the
 * sandbox checks the real path. So, at every level:
 *
 * - it writes only in the folder (never its .git: gitPaths), its run's data, state, temporary and
 *   cache folders, and the commands' cache folder;
 * - it reads no saved credentials, no personal folders (the folder itself still reads when it is in
 *   one), not the app's own profiles, and nothing the folder's links point to outside it;
 * - it connects only to our proxy on this Mac (which goes on only to the allowed hosts) and the
 *   run's MCP sockets: no other port here, no other host, no DNS, no local socket such as
 *   Docker's; and it listens only on its server's port;
 * - it can't signal or look into a process outside the sandbox, read any other process's startup
 *   environment (HIDDEN_ENVIRONMENTS), write another app's preferences, or ask another app or
 *   system service (Keychain, clipboard, Terminal, Finder) to do anything.
 *
 * OpenCode's client, which prints the run's events, runs apart, in clientProfile: so nothing in
 * this sandbox can connect to the server's port, whatever it knows.
 */
export function openCodeProfile(options: ProfileOptions): string {
  const { folder, runDir, home } = options;
  const writable = [...spellings(folder), ...RUN_WRITABLE.flatMap((name) => spellings(path.join(runDir, name))), options.commandCache];
  const linked = options.linkedOutside ?? [];
  // A folder inside a personal folder (code in Documents) is read again: the last rule that matches wins.
  const reopened = workspaceInPersonalFolder(folder, home);
  const sockets = [...spellings(runDir), ...(options.socketDirs ?? []).flatMap(spellings)];
  return `(version 1)
(allow default)
(deny file-write*
  (require-not (require-any
    ${writable.map((root) => `(subpath ${quote(root)})`).join('\n    ')}
    ${DEVICES})))
(deny file-write*
  ${subpaths(gitPaths(folder))}
  ${protectedWorkspaceRegexes(folder).map((pattern) => `(regex #"${pattern}")`).join('\n  ')})
${deniedReads(home)}${(options.appDirs ?? []).length ? `(deny file-read* file-write*\n  ${subpaths((options.appDirs ?? []).flatMap(spellings))})\n` : ''}${reopened.length ? `(allow file-read*\n  ${subpaths(reopened)})\n` : ''}${linked.length ? `(deny file-read* file-write*\n  ${subpaths(linked)})\n` : ''}(deny network-outbound)
(allow network-outbound
  (remote ip ${quote(`localhost:${options.proxyPort}`)})
  ${sockets.map((dir) => `(remote unix-socket (subpath ${quote(dir)}))`).join('\n  ')})
(deny network-bind)
(allow network-bind
  (local ip ${quote(`localhost:${options.serverPort}`)})
  ${spellings(runDir).map((dir) => `(local unix-socket (subpath ${quote(dir)}))`).join('\n  ')})
${shutIn()}${HIDDEN_ENVIRONMENTS}`;
}

/**
 * The sandbox OpenCode's client runs in: it asks the server to run the prompt and prints what
 * happens. It writes only its own folder, reads what the server's sandbox may, connects only to
 * the server's port, and is shut in the same way.
 */
export function clientProfile(options: { clientDir: string; home: string; serverPort: number }): string {
  return `(version 1)
(allow default)
(deny file-write*
  (require-not (require-any
    ${spellings(options.clientDir).map((root) => `(subpath ${quote(root)})`).join('\n    ')}
    ${DEVICES})))
${deniedReads(options.home)}(deny network-outbound)
(allow network-outbound (remote ip ${quote(`localhost:${options.serverPort}`)}))
(deny network-bind)
${shutIn()}`;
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
