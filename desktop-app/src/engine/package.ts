import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { LogFields } from '../runner/log';
import { FeedFetch, fetchResumable, FetchResponse, packageAddressAllowed, PackageFetchError, partialSize } from '../search/download/packageFetch';
import { extractEntry, listZip, safeEntryPath, ZipError } from '../search/download/zip';
import { EngineUnavailableError, PreparedEngine } from './supervisor';

/** The file the package lists itself in, at its root (scripts/engine/build.js writes it). */
export const ENGINE_MANIFEST = 'engine-manifest.json';
export const MANIFEST_FORMAT = 1;
const VERSION = /^\d+\.\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** A download needs the zip and the files unpacked from it. */
const DISK_HEADROOM = 2;
const FEED_TIMEOUT_MS = 20_000;
const HASH_PARALLEL = 8;

/**
 * The engine this app is paired with (I-9 rule 16): its version and its manifest's sha256, from
 * resources/engine/engine.json, inside the signed app. The pin is what every check at launch is held
 * to: a manifest with another sha256 is another package, whatever it says of itself.
 */
export interface EnginePin {
  version: string;
  manifestSha256: string;
}

export function parsePin(value: unknown): EnginePin | null {
  if (!value || typeof value !== 'object') return null;
  const { version, manifestSha256 } = value as Record<string, unknown>;
  if (typeof version !== 'string' || !VERSION.test(version) || typeof manifestSha256 !== 'string' || !SHA256.test(manifestSha256)) return null;
  return { version, manifestSha256 };
}

/** The pin in a file, or null when there is none (a build without an engine) or it doesn't read. */
export function readPin(file: string): EnginePin | null {
  try {
    return parsePin(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

export interface ManifestFile {
  path: string;
  size: number;
  sha256: string;
  executable?: boolean;
}

export interface EngineManifest {
  format: number;
  version: string;
  python: string;
  minimumMacOS: string;
  files: ManifestFile[];
}

export function parseManifest(text: string): EngineManifest | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const manifest = value as Partial<EngineManifest>;
  if (manifest.format !== MANIFEST_FORMAT || typeof manifest.version !== 'string' || !Array.isArray(manifest.files)) return null;
  for (const file of manifest.files) {
    if (!file || typeof file.path !== 'string' || !safeEntryPath(file.path) || file.path === ENGINE_MANIFEST || !Number.isInteger(file.size) || file.size < 0 || !SHA256.test(String(file.sha256))) return null;
  }
  return manifest as EngineManifest;
}

/** An `engines` entry of the release feed (scripts/manifest.js add-engine; the proxy adds `packageUrl`). */
export interface EnginePackage {
  version: string;
  packageUrl: string;
  bytes: number;
  sha256: string;
  manifestSha256: string;
  minimumMacOS: string | null;
}

export function parseEnginesFeed(body: unknown, feedUrl: string): EnginePackage[] {
  const engines = body && typeof body === 'object' ? (body as { engines?: unknown }).engines : undefined;
  if (!Array.isArray(engines)) return [];
  const out: EnginePackage[] = [];
  for (const entry of engines) {
    const { version, packageUrl, bytes, sha256, manifestSha256, minimumMacOS } = (entry ?? {}) as Record<string, unknown>;
    if (typeof version !== 'string' || !VERSION.test(version) || typeof packageUrl !== 'string' || !Number.isInteger(bytes) || (bytes as number) <= 0) continue;
    if (!SHA256.test(String(sha256)) || !SHA256.test(String(manifestSha256))) continue;
    let url: URL;
    try {
      url = new URL(packageUrl, feedUrl);
    } catch {
      continue;
    }
    if (!packageAddressAllowed(url, feedUrl)) continue;
    out.push({ version, packageUrl: url.toString(), bytes: bytes as number, sha256: String(sha256), manifestSha256: String(manifestSha256), minimumMacOS: typeof minimumMacOS === 'string' ? minimumMacOS : null });
  }
  return out;
}

async function sha256Of(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Every file under a folder, relative with forward slashes, and whether anything there isn't a plain file or folder. */
function filesUnder(root: string): { files: string[]; odd: string[] } {
  const files: string[] = [];
  const odd: string[] = [];
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.push(rel);
      else odd.push(rel);
    }
  };
  visit(root);
  return { files, odd };
}

/** Runs `work` over the items, `parallel` at a time; stops at the first rejection. */
async function eachLimited<T>(items: readonly T[], parallel: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

/** What a check of an engine tree found wrong; null when nothing. */
export type TreeProblem = { reason: 'no-manifest' | 'manifest-not-pinned' | 'manifest-malformed' | 'missing' | 'changed' | 'extra'; path?: string };

/**
 * Checks an engine tree against the pin, as before every launch (UA-601): the manifest's sha256 is
 * the pinned one, every file it lists is there with its size and sha256, and nothing else is there
 * (a stray .pth or .pyc would run code no one checked). Symlinks and other odd files are refused.
 */
export async function checkTree(root: string, pin: EnginePin): Promise<TreeProblem | null> {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, ENGINE_MANIFEST), 'utf8');
  } catch {
    return { reason: 'no-manifest' };
  }
  if (crypto.createHash('sha256').update(text).digest('hex') !== pin.manifestSha256) return { reason: 'manifest-not-pinned' };
  const manifest = parseManifest(text);
  if (!manifest || manifest.version !== pin.version) return { reason: 'manifest-malformed' };
  const { files, odd } = filesUnder(root);
  if (odd.length) return { reason: 'extra', path: odd[0] };
  const listed = new Set(manifest.files.map((f) => f.path));
  const extra = files.find((rel) => rel !== ENGINE_MANIFEST && !listed.has(rel));
  if (extra) return { reason: 'extra', path: extra };
  let problem: TreeProblem | null = null;
  await eachLimited(manifest.files, HASH_PARALLEL, async (file) => {
    if (problem) return;
    const full = path.join(root, ...file.path.split('/'));
    let size: number;
    try {
      size = fs.statSync(full).size;
    } catch {
      problem = { reason: 'missing', path: file.path };
      return;
    }
    if (size !== file.size || (await sha256Of(full)) !== file.sha256) problem = { reason: 'changed', path: file.path };
  });
  return problem;
}

function defaultFreeBytes(dir: string): number {
  const stat = fs.statfsSync(dir);
  return Number(stat.bavail) * Number(stat.bsize);
}

export interface EnginePackagesOptions {
  /** `<userData>/engine/packages`: one folder per version, 0700. */
  dir: string;
  feedUrl: string;
  log(event: string, fields?: LogFields): void;
  fetch?: FeedFetch;
  freeBytes?(dir: string): number;
  /** The tree a sidecar runs from now, if any: it is never removed or replaced. */
  inUse?(): string | null;
}

/**
 * The engine packages on this Mac (UA-601), shipped like a model: the feed's `engines` entry names
 * the zip with its size and sha256 and the manifest's sha256; the zip is downloaded with the model
 * downloader's resumable fetch into `<version>.partial/`, every file is unpacked and checked, and the
 * folder is renamed into place. Before each launch the tree is checked again, against the app's pin.
 */
export class EnginePackages {
  private readonly fetchImpl: FeedFetch;
  private readonly running = new Map<string, Promise<string>>();

  constructor(private readonly options: EnginePackagesOptions) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init) as unknown as Promise<FetchResponse>);
  }

  root(version: string): string {
    return path.join(this.options.dir, version);
  }

  private ensureDir(): void {
    fs.mkdirSync(this.options.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.options.dir, 0o700);
  }

  /** The feed's engine packages; empty when it can't be read. */
  async available(): Promise<EnginePackage[]> {
    let response: FetchResponse;
    try {
      response = await this.fetchImpl(this.options.feedUrl, { signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
    } catch {
      this.options.log('engine feed unreachable');
      return [];
    }
    if (response.status !== 200) {
      this.options.log(`engine feed: ${response.status}`);
      return [];
    }
    try {
      return parseEnginesFeed(JSON.parse(await response.text()), this.options.feedUrl);
    } catch {
      this.options.log('engine feed malformed');
      return [];
    }
  }

  /**
   * The pinned engine, ready to launch: checked in place, or downloaded first (and checked) when it
   * isn't there or doesn't match. Throws EngineUnavailableError: ENGINE_DOWNLOAD_FAILED when it can't
   * be fetched, ENGINE_CORRUPT when what came isn't the pinned package.
   */
  async prepare(pin: EnginePin, progress: (received: number, total: number | null) => void = () => undefined): Promise<PreparedEngine> {
    const root = this.root(pin.version);
    const started = Date.now();
    const problem = fs.existsSync(root) ? await checkTree(root, pin) : { reason: 'missing' as const };
    if (!problem) {
      this.options.log('engine checked', { version: pin.version, ms: Date.now() - started });
      return { root, packaged: true };
    }
    this.options.log('engine not in place', { version: pin.version, reason: problem.reason, ...(problem.path && { path: problem.path }) });
    await this.download(pin.version, pin.manifestSha256, progress);
    const again = await checkTree(root, pin);
    if (again) {
      this.options.log('engine refused', { version: pin.version, reason: again.reason, ...(again.path && { path: again.path }) });
      throw new EngineUnavailableError('ENGINE_CORRUPT', `The engine package ${pin.version} doesn't match the app's pin.`);
    }
    return { root, packaged: true };
  }

  /**
   * Downloads an engine version into place, for this app or, ahead of an app update, for the next one
   * (`manifestSha256` from the feed, which the next app's own pin then holds it to). Joins a download
   * of the same version already running.
   */
  download(version: string, manifestSha256: string | null, progress: (received: number, total: number | null) => void = () => undefined): Promise<string> {
    const running = this.running.get(version);
    if (running) return running;
    const done = this.run(version, manifestSha256, progress).finally(() => this.running.delete(version));
    this.running.set(version, done);
    return done;
  }

  /** The engine versions unpacked on this Mac. */
  versions(): string[] {
    try {
      return fs.readdirSync(this.options.dir).filter((name) => VERSION.test(name));
    } catch {
      return [];
    }
  }

  /** Removes every engine version but these, and any partial download of another. */
  prune(keep: string[]): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.options.dir);
    } catch {
      return [];
    }
    const inUse = this.options.inUse?.() ?? null;
    const removed = names.filter((name) => !keep.includes(name.replace(/\.partial$/, '')) && !this.running.has(name.replace(/\.partial$/, '')) && path.join(this.options.dir, name) !== inUse);
    for (const name of removed) fs.rmSync(path.join(this.options.dir, name), { recursive: true, force: true });
    if (removed.length) this.options.log('engine versions removed', { removed: removed.join(', ') });
    return removed;
  }

  private async run(version: string, manifestSha256: string | null, progress: (received: number, total: number | null) => void): Promise<string> {
    this.ensureDir();
    const entry = (await this.available()).find((e) => e.version === version);
    if (!entry) throw new EngineUnavailableError('ENGINE_DOWNLOAD_FAILED', `The feed offers no engine ${version}.`);
    if (manifestSha256 && entry.manifestSha256 !== manifestSha256) throw new EngineUnavailableError('ENGINE_CORRUPT', `The feed's engine ${version} isn't the pinned one.`);
    const root = this.root(version);
    // Already here and whole (an update paired with the engine this app runs, or a download that ran before): nothing to fetch.
    if (fs.existsSync(root) && !(await checkTree(root, { version, manifestSha256: entry.manifestSha256 }))) {
      this.options.log('engine already in place', { version });
      return root;
    }
    if (this.options.inUse?.() === root) throw new EngineUnavailableError('ENGINE_CORRUPT', `The engine ${version} a sidecar runs from doesn't match its manifest; it is replaced at the next start.`);
    const partial = `${root}.partial`;
    const zip = path.join(partial, 'package.zip');
    fs.mkdirSync(partial, { recursive: true, mode: 0o700 });
    const have = partialSize(zip);
    const free = (this.options.freeBytes ?? defaultFreeBytes)(this.options.dir);
    if (free < (entry.bytes - have) + entry.bytes * (DISK_HEADROOM - 1)) {
      this.options.log('engine download refused: disk full', { free, needed: entry.bytes * DISK_HEADROOM });
      throw new EngineUnavailableError('ENGINE_DOWNLOAD_FAILED', 'Not enough disk space for the engine.');
    }
    this.options.log('engine download started', { version, bytes: entry.bytes, resumedFrom: have });
    try {
      await fetchResumable({
        url: entry.packageUrl, feedUrl: this.options.feedUrl, bytes: entry.bytes, sha256: entry.sha256, zip,
        signal: new AbortController().signal, fetch: this.fetchImpl, onProgress: (received) => progress(received, entry.bytes),
      });
    } catch (error) {
      if (error instanceof PackageFetchError && error.kind === 'corrupt') fs.rmSync(partial, { recursive: true, force: true });
      this.options.log('engine download failed', { version, message: (error as Error).message.slice(0, 200) });
      throw new EngineUnavailableError(error instanceof PackageFetchError && error.kind === 'corrupt' ? 'ENGINE_CORRUPT' : 'ENGINE_DOWNLOAD_FAILED', (error as Error).message);
    }
    const unpacked = path.join(partial, 'unpacked');
    try {
      await this.unpack(zip, unpacked, entry.manifestSha256);
    } catch (error) {
      fs.rmSync(partial, { recursive: true, force: true });
      this.options.log('engine package refused', { version, message: (error as Error).message.slice(0, 200) });
      throw new EngineUnavailableError('ENGINE_CORRUPT', `The engine package ${version} is not what the feed describes.`);
    }
    if (this.options.inUse?.() === root) throw new EngineUnavailableError('ENGINE_DOWNLOAD_FAILED', `The engine ${version} is in use; it is replaced at the next start.`);
    fs.rmSync(root, { recursive: true, force: true });
    fs.renameSync(unpacked, root);
    fs.chmodSync(root, 0o700);
    fs.rmSync(partial, { recursive: true, force: true });
    this.options.log('engine installed', { version });
    return root;
  }

  /** Unpacks the manifest and the files it lists, only those, each checked, read-only, the executables executable. */
  private async unpack(zip: string, unpacked: string, manifestSha256: string): Promise<void> {
    fs.rmSync(unpacked, { recursive: true, force: true });
    fs.mkdirSync(unpacked, { recursive: true, mode: 0o700 });
    const entries = new Map(listZip(zip).filter((e) => !e.path.endsWith('/')).map((e) => [e.path, e]));
    const manifestEntry = entries.get(ENGINE_MANIFEST);
    if (!manifestEntry) throw new ZipError('no engine-manifest.json');
    const manifestFile = path.join(unpacked, ENGINE_MANIFEST);
    await extractEntry(zip, manifestEntry, manifestFile);
    const text = fs.readFileSync(manifestFile, 'utf8');
    if (crypto.createHash('sha256').update(text).digest('hex') !== manifestSha256) throw new ZipError('the manifest is not the one the feed names');
    const manifest = parseManifest(text);
    if (!manifest) throw new ZipError('the manifest does not read');
    const dirs = new Set<string>();
    for (const file of manifest.files) {
      const entry = entries.get(file.path);
      if (!entry) throw new ZipError(`${file.path} is missing from the package`);
      const target = path.join(unpacked, ...file.path.split('/'));
      const dir = path.dirname(target);
      if (!dirs.has(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        dirs.add(dir);
      }
      await extractEntry(zip, entry, target);
      if (fs.statSync(target).size !== file.size || (await sha256Of(target)) !== file.sha256) throw new ZipError(`${file.path} does not match the manifest`);
      fs.chmodSync(target, file.executable ? 0o555 : 0o444);
    }
    fs.chmodSync(manifestFile, 0o444);
  }
}

