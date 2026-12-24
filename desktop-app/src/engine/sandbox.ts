import { deniedReads, DEVICES, HIDDEN_ENVIRONMENTS, SANDBOX_EXEC, shutIn, spellings } from '../adapters/opencode/sandbox';
import type { SpawnSpec } from './supervisor';

export interface SidecarProfileOptions {
  home: string;
  /** The verified engine package: read and run, never written. */
  engineRoot: string;
  /** The sidecar's data folder: its database, blobs, temporary files. */
  dataDir: string;
  /** The embedding models, bundled and downloaded: read only. */
  modelsDirs: string[];
  /** This launch's socket folder: the api socket it listens on and Electron's host socket. */
  socketDir: string;
}

const quote = (value: string) => JSON.stringify(value);
const subpaths = (targets: string[]) => targets.map((target) => `(subpath ${quote(target)})`).join('\n  ');

/**
 * The Seatbelt profile the engine sidecar runs under (UA-608, I-9 rule 15), on the pattern of
 * OpenCode's (adapters/opencode/sandbox.ts). The sidecar holds no key and needs no network of its own:
 *
 * - it connects to nothing but the sockets in its launch's folder: Electron's host socket, through
 *   which every vendor, connector, coding and MCP call goes (no TCP, no DNS, no other local socket);
 *   and it listens only there;
 * - it writes only its data folder and the socket folder;
 * - it reads no saved credentials, no personal folders and none of the app's profiles, except, inside
 *   its own profile, the engine package, its data folder, the models and the socket folder;
 * - it can't signal or look into a process outside the sandbox, read another process's startup
 *   environment (KERN_PROCARGS2), write another app's preferences, or ask another app or system
 *   service to act for it.
 */
export function sidecarProfile(options: SidecarProfileOptions): string {
  const writable = [...spellings(options.dataDir), ...spellings(options.socketDir)];
  const readable = [options.engineRoot, options.dataDir, ...options.modelsDirs, options.socketDir].flatMap(spellings);
  const sockets = spellings(options.socketDir);
  return `(version 1)
(allow default)
(deny file-write*
  (require-not (require-any
    ${writable.map((root) => `(subpath ${quote(root)})`).join('\n    ')}
    ${DEVICES})))
${deniedReads(options.home)}(allow file-read*
  ${subpaths([...new Set(readable)])})
(deny network-outbound)
(allow network-outbound
  ${sockets.map((dir) => `(remote unix-socket (subpath ${quote(dir)}))`).join('\n  ')})
(deny network-bind)
(allow network-bind
  ${sockets.map((dir) => `(local unix-socket (subpath ${quote(dir)}))`).join('\n  ')})
${shutIn()}${HIDDEN_ENVIRONMENTS}`;
}

/** The launch wrapped in sandbox-exec with the sidecar's profile; the profile goes in argv, which holds nothing secret. */
export function sandboxed(spec: SpawnSpec, options: SidecarProfileOptions): SpawnSpec {
  return { ...spec, command: SANDBOX_EXEC, args: ['-p', sidecarProfile(options), spec.command, ...spec.args] };
}
