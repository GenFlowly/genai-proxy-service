import fs from 'fs';
import path from 'path';
import type { Vendor } from './model';

/**
 * What no importer may open, per vendor: sign-ins, caches and the vendor's own bookkeeping. Paths
 * are relative to the vendor's folder; a name without a slash is refused at any depth.
 */
export const NEVER_READ: Record<Vendor, { paths: string[]; names: string[]; tables: string[] }> = {
  'claude-code': {
    paths: ['paste-cache', 'file-history', 'shell-snapshots', 'session-env', 'plugins/cache', 'plugins/marketplaces', 'cache', 'debug', 'backups', 'sessions', 'state', 'daemon', 'bridge-spawn', 'ssh', 'chrome', 'settings.json', 'settings.local.json', 'stats-cache.json', '.credentials.json'],
    names: ['.credentials.json'],
    tables: [],
  },
  codex: {
    paths: ['auth.json', 'auth.json.lock', 'auth.lock', 'logs_2.sqlite', 'logs_2.sqlite-wal', 'logs_2.sqlite-shm', 'models_cache.json', 'bits-and-bolts', 'version.json', 'slash_command_usage.json', 'slash_command_usage.lock', '.tmp', 'tmp', 'shell_snapshots', 'thread-writer-locks', 'tui-thread-reference-capabilities', 'installation_id', '.sandbox_migration', 'skills/.system'],
    names: ['auth.json', 'auth.json.lock'],
    tables: [],
  },
  opencode: {
    paths: ['log', 'shell', 'snapshot', 'repos'],
    names: [],
    tables: ['credential', 'env_secret', 'account', 'account_state', 'control_account', 'codemode_repl_blob', 'codemode_repl_blob_ref', 'codemode_repl_session', 'blob', 'blob_ref', 'blob_v2'],
  },
  cursor: {
    paths: ['globalStorage/state.vscdb'],
    names: [],
    tables: [],
  },
};

/** File names that are a sign-in or a key wherever they are, for every vendor. */
const SECRET_NAMES = new Set(['.credentials.json', 'auth.json', 'credentials.json', 'id_rsa', 'id_ed25519', '.npmrc', '.netrc']);
const SECRET_SUFFIXES = ['.pem', '.key', '.p12', '.keychain', '.keychain-db'];

export class NeverReadError extends Error {
  constructor(readonly target: string) {
    super(`Refused: ${target} is never read.`);
  }
}

function within(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Whether an importer for this vendor may open the target, which lives under the vendor's home. */
export function mayRead(vendor: Vendor, home: string, target: string): boolean {
  const rules = NEVER_READ[vendor];
  const base = path.basename(target);
  if (SECRET_NAMES.has(base) || SECRET_SUFFIXES.some((suffix) => base.endsWith(suffix)) || rules.names.includes(base)) return false;
  for (const relative of rules.paths) {
    if (within(path.join(home, relative), target)) return false;
  }
  return true;
}

export function mayQuery(vendor: Vendor, table: string): boolean {
  return !NEVER_READ[vendor].tables.includes(table);
}

/** The file system an importer reads a vendor's folder through: every open is checked first. */
export interface GuardedFs {
  exists(target: string): boolean;
  stat(target: string): fs.Stats | null;
  readdir(target: string): string[];
  readFile(target: string): string;
  createReadStream(target: string): fs.ReadStream;
  /** Copies a file, streaming, and gives its SHA-256. */
  copyFile(target: string, destination: string): Promise<{ sha256: string; bytes: number }>;
}

export function guardedFs(vendor: Vendor, home: string): GuardedFs {
  const check = (target: string) => {
    if (!mayRead(vendor, home, target)) throw new NeverReadError(target);
    return target;
  };
  return {
    exists: (target) => mayRead(vendor, home, target) && fs.existsSync(target),
    stat: (target) => {
      check(target);
      try {
        return fs.statSync(target);
      } catch {
        return null;
      }
    },
    readdir: (target) => {
      check(target);
      try {
        return fs.readdirSync(target).filter((name) => mayRead(vendor, home, path.join(target, name)));
      } catch {
        return [];
      }
    },
    readFile: (target) => fs.readFileSync(check(target), 'utf8'),
    createReadStream: (target) => fs.createReadStream(check(target)),
    copyFile: (target, destination) => copyHashed(check(target), destination),
  };
}

/** Copies a file through a temporary name, hashing as it goes, so a half-written copy is never left under the final name. */
export async function copyHashed(source: string, destination: string): Promise<{ sha256: string; bytes: number }> {
  const { createHash } = await import('crypto');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.tmp`;
  const hash = createHash('sha256');
  let bytes = 0;
  await new Promise<void>((resolve, reject) => {
    const input = fs.createReadStream(source);
    const output = fs.createWriteStream(temporary, { mode: 0o600 });
    input.on('data', (chunk: Buffer | string) => {
      hash.update(chunk);
      bytes += chunk.length;
    });
    input.on('error', reject);
    output.on('error', reject);
    output.on('finish', () => resolve());
    input.pipe(output);
  });
  fs.renameSync(temporary, destination);
  return { sha256: hash.digest('hex'), bytes };
}
