import fs from 'fs';
import path from 'path';
import { credentialPaths, isProtectedWorkspacePath } from '../adapters/commandRules';

/**
 * Where a coding run's file tools may go when the CLI asks first (UA-681, UA-689). A CLI asks
 * through the run's prompt tool for a path outside its working folders, and the question would go
 * to our cloud, whose answer must never let a run read or change anything outside the folder. So
 * the Mac decides these itself: the app's own data (the trust records among it) and saved
 * credentials are refused outright; any other path outside the folder is asked about on this Mac
 * with the exact path; the folder's protected files are refused for writing.
 */

/**
 * Claude Code's file tools: whether each reads or writes, the input fields that name its path, and
 * those that hold a glob pattern, whose fixed start (an absolute pattern's folder, or `..` out of
 * the search folder) is where it reads too.
 */
export const FILE_TOOLS: Readonly<Record<string, { access: 'read' | 'write'; fields: readonly string[]; patterns?: readonly string[] }>> = {
  Read: { access: 'read', fields: ['file_path'] },
  Glob: { access: 'read', fields: ['path'], patterns: ['pattern'] },
  Grep: { access: 'read', fields: ['path'] },
  LS: { access: 'read', fields: ['path'] },
  NotebookRead: { access: 'read', fields: ['notebook_path'] },
  Edit: { access: 'write', fields: ['file_path'] },
  MultiEdit: { access: 'write', fields: ['file_path'] },
  Write: { access: 'write', fields: ['file_path'] },
  NotebookEdit: { access: 'write', fields: ['notebook_path'] },
};

export interface PathScope {
  folder: string;
  /** Folders the run may use besides the folder: its learned notes folder, which is inside the app's data. */
  extra: readonly string[];
  home: string;
  /** The app's own data folders (its profile): never a run's, at any level. */
  appDirs: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export type PathVerdict =
  | { kind: 'inside' }
  | { kind: 'refused'; path: string; why: 'app' | 'credentials' | 'workspace' }
  | { kind: 'outside'; path: string; access: 'read' | 'write' };

/** The path as the file system finds it: the deepest part that exists by its real path (links followed, its case as on disk), the rest as given. */
export function realTarget(target: string): string {
  const rest: string[] = [];
  let existing = path.resolve(target);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(existing), ...rest.reverse());
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(target);
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

function within(target: string, dir: string): boolean {
  const relative = path.relative(dir, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Containment for what is refused: case ignored, so a differently cased path can't slip past on macOS. */
const withinAnyCase = (target: string, dir: string) => within(target.toLowerCase(), dir.toLowerCase());

/** The app's profiles by the start of their folder's name ("Unbiase Code", "Unbiase Code E2E", ...), beside the app's own. */
function inAppProfile(target: string, home: string): boolean {
  const support = path.join(home, 'Library', 'Application Support');
  if (!withinAnyCase(target, support)) return false;
  const first = path.relative(support.toLowerCase(), target.toLowerCase()).split(path.sep)[0] ?? '';
  return first.startsWith('unbiase ');
}

const expand = (value: string, base: string, home: string) => (value === '~' || value.startsWith('~/') ? path.join(home, value.slice(1)) : path.resolve(base, value));

/** A glob pattern's fixed start: its parts before the first that holds a glob character. */
export function globBase(pattern: string): string {
  const parts = pattern.split('/');
  const fixed: string[] = [];
  for (const part of parts) {
    if (/[*?[\]{}]/.test(part)) break;
    fixed.push(part);
  }
  return fixed.length === parts.length ? path.dirname(pattern) || '.' : fixed.join('/') || (pattern.startsWith('/') ? '/' : '.');
}

/**
 * The paths a request names, resolved against the folder, and the folders its glob patterns start
 * in, resolved against its search folder; a tool that names none works in the folder.
 */
function pathsOf(input: Record<string, unknown>, tool: (typeof FILE_TOOLS)[string], folder: string, home: string): string[] {
  // Claude Code trims a path before it expands it, so the judge reads the same path it will use.
  const text = (field: string) => (typeof input[field] === 'string' && (input[field] as string).trim() !== '' ? (input[field] as string).trim() : null);
  const named = tool.fields.map(text).filter((value): value is string => value !== null).map((value) => expand(value, folder, home));
  const searched = named[0] ?? folder;
  const patterns = (tool.patterns ?? []).map(text).filter((value): value is string => value !== null).map((value) => expand(globBase(value), searched, home));
  return [...(named.length ? named : [folder]), ...patterns];
}

/** The folders no run may read or change, by their path and real path: the app's data and saved credentials. */
function guardedFolders(scope: PathScope): { dir: string; why: 'app' | 'credentials' }[] {
  const both = (dir: string) => [...new Set([path.resolve(dir), realTarget(dir)])];
  return [
    ...scope.appDirs.flatMap(both).map((dir) => ({ dir, why: 'app' as const })),
    // Every app profile is in this folder: one that holds it holds them all.
    ...both(path.join(scope.home, 'Library', 'Application Support')).map((dir) => ({ dir, why: 'app' as const })),
    ...credentialPaths(scope.home, scope.env).flatMap(both).map((dir) => ({ dir, why: 'credentials' as const })),
  ];
}

/** Why a folder a run would read or work in holds something no run may read (the app's data, saved credentials), or null when it holds none. */
export function holdsGuarded(target: string, scope: PathScope): 'app' | 'credentials' | null {
  const spellings = [...new Set([path.resolve(target), realTarget(target)])];
  const extra = scope.extra.flatMap((dir) => [path.resolve(dir), realTarget(dir)]);
  for (const { dir, why } of guardedFolders(scope)) {
    // The run's own learned notes folder may be read; a folder around the app's data may not.
    if (spellings.some((p) => withinAnyCase(dir, p)) && !extra.some((own) => spellings.some((p) => within(p, own)))) return why;
  }
  return null;
}

/** Why a folder can't be a run's workspace: it holds, or is inside, the app's data or saved credentials; null when it is neither. */
export function guardedWorkspace(folder: string, scope: Omit<PathScope, 'folder' | 'extra'>): 'app' | 'credentials' | null {
  const full: PathScope = { ...scope, folder, extra: [] };
  const holds = holdsGuarded(folder, full);
  if (holds) return holds;
  const spellings = [...new Set([path.resolve(folder), realTarget(folder)])];
  for (const { dir, why } of guardedFolders(full)) {
    if (why === 'app' && dir.toLowerCase() === path.join(scope.home, 'Library', 'Application Support').toLowerCase()) continue;
    if (spellings.some((p) => withinAnyCase(p, dir))) return why;
  }
  return spellings.some((p) => inAppProfile(p, scope.home)) ? 'app' : null;
}

function judgeOne(given: string, access: 'read' | 'write', scope: PathScope): PathVerdict {
  const real = realTarget(given);
  const spellings = [...new Set([given, real])];
  const inExtra = scope.extra.some((dir) => spellings.every((p) => within(p, realTarget(dir)) || within(p, path.resolve(dir))));
  if (!inExtra) {
    const appDirs = scope.appDirs.flatMap((dir) => [path.resolve(dir), realTarget(dir)]);
    if (spellings.some((p) => inAppProfile(p, scope.home) || appDirs.some((dir) => withinAnyCase(p, dir)))) return { kind: 'refused', path: given, why: 'app' };
    const saved = credentialPaths(scope.home, scope.env).map(realTarget);
    if (spellings.some((p) => saved.some((dir) => withinAnyCase(p, dir)) || credentialPaths(scope.home, scope.env).some((dir) => withinAnyCase(p, dir)))) {
      return { kind: 'refused', path: given, why: 'credentials' };
    }
  }
  if (inExtra) return { kind: 'inside' };
  // A folder that holds the app's data or saved credentials (the home folder, Library) reads them too.
  const holds = holdsGuarded(given, scope);
  if (holds) return { kind: 'refused', path: given, why: holds };
  const folder = realTarget(scope.folder);
  if (!within(real, folder)) return { kind: 'outside', path: real, access };
  if (access === 'write' && (isProtectedWorkspacePath(path.relative(folder, real)) || isProtectedWorkspacePath(path.relative(path.resolve(scope.folder), given)))) {
    return { kind: 'refused', path: given, why: 'workspace' };
  }
  return { kind: 'inside' };
}

const SEVERITY: Record<PathVerdict['kind'], number> = { inside: 0, outside: 1, refused: 2 };

/** Where a request of one of FILE_TOOLS goes, its most guarded path deciding; null for a tool that isn't one. */
export function judgePaths(request: { toolName: string; input: Record<string, unknown> }, scope: PathScope): PathVerdict | null {
  const tool = FILE_TOOLS[request.toolName];
  if (!tool) return null;
  let verdict: PathVerdict = { kind: 'inside' };
  for (const target of pathsOf(request.input, tool, scope.folder, scope.home)) {
    const next = judgeOne(target, tool.access, scope);
    if (SEVERITY[next.kind] > SEVERITY[verdict.kind]) verdict = next;
  }
  return verdict;
}
