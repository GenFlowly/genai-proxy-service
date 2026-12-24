import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** macOS's limit on a Unix socket's path (sun_path), terminator included. */
export const SOCKET_PATH_MAX = 104;

export interface SocketDir {
  dir: string;
  api: string;
  host: string;
}

/** The folder the engine's sockets and lock live in, under the profile. */
export function engineHome(userData: string): string {
  return path.join(userData, 'engine');
}

/** The fallback folder under the user's temporary folder, one per profile, so two builds never sweep each other's. */
function tmpHome(userData: string, tmp: string): string {
  return path.join(tmp, `unbiase-engine-${crypto.createHash('sha256').update(userData).digest('hex').slice(0, 8)}`);
}

function makePrivate(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${dir} is not a folder`);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error(`${dir} is not this user's`);
}

/**
 * A fresh folder for one launch's two sockets (I-9 rule 14): `s-<8 hex>` under the engine's home,
 * mode 0700, so only this user reaches the sockets and a path never repeats between launches. When
 * the profile's path is too long for a socket (104 bytes), the folder goes under the user's own
 * temporary folder instead, which is private to them too.
 */
export function newSocketDir(userData: string, random: () => string = () => crypto.randomBytes(4).toString('hex'), tmp: string = os.tmpdir()): SocketDir {
  const name = `s-${random()}`;
  for (const base of [engineHome(userData), tmpHome(userData, tmp)]) {
    const dir = path.join(base, name);
    const longest = path.join(dir, 'host.sock');
    if (Buffer.byteLength(longest) >= SOCKET_PATH_MAX) continue;
    makePrivate(base);
    makePrivate(dir);
    return { dir, api: path.join(dir, 'api.sock'), host: path.join(dir, 'host.sock') };
  }
  throw new Error('No folder for the engine sockets is short enough for a Unix socket path.');
}

/** Removes socket folders earlier launches left behind (a crash leaves them); how many. */
export function sweepSocketDirs(userData: string, keep: string | null = null, tmp: string = os.tmpdir()): number {
  let removed = 0;
  for (const base of [engineHome(userData), tmpHome(userData, tmp)]) {
    let names: string[];
    try {
      names = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names) {
      const dir = path.join(base, name);
      if (!/^s-[0-9a-f]{8}$/.test(name) || dir === keep) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}
