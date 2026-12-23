import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { LogFields } from '../../runner/log';
import { readInstalled } from '../embedding/registry';
import type { InstalledModel, ModelManifest, Pooling } from '../embedding/types';
import { extractEntry, listZip, safeEntryPath, ZipError } from './zip';

/** A file of a model package, as the feed and the package's manifest list it. */
export interface PackageFile {
  path: string;
  size: number;
  sha256: string;
}

/**
 * A downloadable model, as the release feed's `models` lists it (scripts/manifest.js writes the
 * entries; the proxy adds `packageUrl`, a link to the package through its download route).
 */
export interface ModelPackage {
  id: string;
  version: string;
  name: string;
  dims: number;
  maxTokens: number;
  pooling: Pooling;
  license: string | null;
  documentPrefix: string;
  queryPrefix: string;
  variants: Record<string, string>;
  files: PackageFile[];
  /** Absolute: a relative one in the feed is resolved against the feed's address. */
  packageUrl: string;
  /** The zip's size. */
  bytes: number;
  /** The zip's sha256, when the feed gives one. */
  sha256: string | null;
}

export type ModelDownloadCode =
  | 'MODEL_UNKNOWN'
  | 'MODEL_FEED_UNAVAILABLE'
  | 'MODEL_ALREADY_INSTALLED'
  | 'MODEL_BUSY'
  | 'MODEL_DISK_FULL'
  | 'MODEL_DOWNLOAD_FAILED'
  | 'MODEL_PACKAGE_CORRUPT'
  | 'MODEL_IN_USE'
  | 'MODEL_NOT_INSTALLED';

export class ModelDownloadError extends Error {
  constructor(readonly code: ModelDownloadCode, message: string) {
    super(message);
  }
}

/** Where a model's download stands, as the page hears it. Never a URL or a path. */
export type ModelDownloadState =
  | { id: string; phase: 'downloading'; received: number; total: number }
  | { id: string; phase: 'verifying'; received: number; total: number }
  | { id: string; phase: 'installed' }
  | { id: string; phase: 'cancelled'; received: number; total: number }
  | { id: string; phase: 'failed'; code: ModelDownloadCode }
  | { id: string; phase: 'removed' };

export type FeedFetch = (url: string, init: { signal?: AbortSignal; headers?: Record<string, string>; redirect?: 'manual' }) => Promise<FetchResponse>;

/** The parts of a fetch response the downloader reads. */
export interface FetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  body: AsyncIterable<Uint8Array> | null;
  text(): Promise<string>;
}

export interface ModelDownloaderOptions {
  /** Where the packages are unpacked: one folder per model id, the registry's downloadedDir. */
  dir: string;
  /** The release feed, `<apiOrigin>/api/v1/desktop/releases`; `models` entries name their package relative to it. */
  feedUrl: string;
  log(event: string, fields?: LogFields): void;
  fetch?: FeedFetch;
  /** The bytes free where the packages go; the file system's answer by default. */
  freeBytes?(dir: string): number;
  /** Whether a model may be removed now: false while it is the active one. Always true by default. */
  removable?(id: string): boolean;
  /** How long a feed read may take. */
  feedTimeoutMs?: number;
}

/** A download needs twice the package: the zip, and the files unpacked from it. */
export const DISK_HEADROOM = 2;
const FEED_TIMEOUT_MS = 20_000;
const MANIFEST_FILE = 'manifest.json';
const PARTIAL_SUFFIX = '.partial';
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** How many redirects a package download follows, each to an address it may go to (packageAddressAllowed). */
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Where a package may come from (UA-465): https anywhere (the releases bucket's presigned link),
 * or the feed's own origin, which is the API's. Nothing is fetched from an address that is neither,
 * whether the feed names it or a redirect leads there.
 */
export function packageAddressAllowed(url: URL, feedUrl: string): boolean {
  if (url.protocol === 'https:') return true;
  try {
    return url.origin === new URL(feedUrl).origin;
  } catch {
    return false;
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function parseFile(value: unknown): PackageFile | null {
  if (!value || typeof value !== 'object') return null;
  const { path: name, size, sha256 } = value as Record<string, unknown>;
  if (!str(name) || !safeEntryPath(name as string) || count(size) === null || !SHA256.test(String(sha256))) return null;
  return { path: name as string, size: size as number, sha256: String(sha256) };
}

/** One `models` entry of the feed as a package, or null when it isn't one. */
export function parseModelPackage(value: unknown, feedUrl: string): ModelPackage | null {
  if (!value || typeof value !== 'object') return null;
  const entry = value as Record<string, unknown>;
  const id = str(entry.id);
  const version = str(entry.version);
  const packageUrl = str(entry.packageUrl);
  const bytes = count(entry.bytes);
  const dims = count(entry.dims);
  const maxTokens = count(entry.maxTokens);
  if (!id || !MODEL_ID.test(id) || !version || !packageUrl || bytes === null || bytes === 0 || !dims || !maxTokens) return null;
  if (!Array.isArray(entry.files) || !entry.files.length) return null;
  const files = entry.files.map(parseFile);
  if (files.some((f) => f === null)) return null;
  const pooling = entry.pooling === 'mean' || entry.pooling === 'last' ? entry.pooling : 'cls';
  const variants = entry.variants && typeof entry.variants === 'object' ? Object.fromEntries(Object.entries(entry.variants as Record<string, unknown>).filter(([, v]) => typeof v === 'string')) as Record<string, string> : {};
  let url: string;
  try {
    const resolved = new URL(packageUrl, feedUrl);
    if (!packageAddressAllowed(resolved, feedUrl)) return null;
    url = resolved.toString();
  } catch {
    return null;
  }
  return {
    id, version, name: str(entry.name) ?? id, dims, maxTokens, pooling, license: str(entry.license),
    documentPrefix: typeof entry.documentPrefix === 'string' ? entry.documentPrefix : '',
    queryPrefix: typeof entry.queryPrefix === 'string' ? entry.queryPrefix : '',
    variants, files: files as PackageFile[], packageUrl: url, bytes,
    sha256: SHA256.test(String(entry.sha256)) ? String(entry.sha256) : null,
  };
}

/** The feed's downloadable models; none when the feed has no `models` or they don't parse. */
export function parseModelsFeed(body: unknown, feedUrl: string): ModelPackage[] {
  const models = body && typeof body === 'object' ? (body as { models?: unknown }).models : undefined;
  if (!Array.isArray(models)) return [];
  return models.map((m) => parseModelPackage(m, feedUrl)).filter((m): m is ModelPackage => !!m);
}

/** The manifest.json a package carries, as the registry reads it. */
export function manifestOf(model: ModelPackage): ModelManifest {
  return {
    id: model.id, name: model.name, version: model.version, dims: model.dims, maxTokens: model.maxTokens,
    ...(model.license && { license: model.license }),
    documentPrefix: model.documentPrefix, queryPrefix: model.queryPrefix, pooling: model.pooling,
    variants: model.variants, files: model.files,
  };
}

async function sha256Of(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function defaultFreeBytes(dir: string): number {
  const stat = fs.statfsSync(dir);
  return Number(stat.bavail) * Number(stat.bsize);
}

interface Running {
  controller: AbortController;
  done: Promise<InstalledModel>;
}

/**
 * Downloads a model package from the release feed into `dir/<id>/`, the registry's downloaded
 * models folder: the zip goes to `dir/<id>.partial/`, resumed with a Range request when a
 * download was cut off, then every file is unpacked and checked against the feed's size and
 * sha256 before the folder is renamed into place. A package that doesn't match is deleted, and
 * nothing of it is ever loaded. One download at a time per model; cancel keeps the partial zip.
 */
export class ModelDownloader {
  private readonly running = new Map<string, Running>();
  private readonly states = new Map<string, ModelDownloadState>();
  private readonly listeners: ((state: ModelDownloadState) => void)[] = [];
  private readonly fetchImpl: FeedFetch;

  constructor(private readonly options: ModelDownloaderOptions) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init) as unknown as Promise<FetchResponse>);
  }

  onChange(listener: (state: ModelDownloadState) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  /** Where each model's download stands, for a page that loads after the events. */
  status(): ModelDownloadState[] {
    return [...this.states.values()];
  }

  /** The models the feed offers; empty when the feed can't be read or has none. */
  async available(): Promise<ModelPackage[]> {
    let response: FetchResponse;
    try {
      response = await this.fetchImpl(this.options.feedUrl, { signal: AbortSignal.timeout(this.options.feedTimeoutMs ?? FEED_TIMEOUT_MS) });
    } catch {
      this.options.log('model feed unreachable');
      return [];
    }
    if (response.status !== 200) {
      this.options.log(`model feed: ${response.status}`);
      return [];
    }
    let body: unknown;
    try {
      body = JSON.parse(await response.text());
    } catch {
      this.options.log('model feed malformed');
      return [];
    }
    return parseModelsFeed(body, this.options.feedUrl);
  }

  /** The folder of an installed model, or null. */
  installed(id: string): InstalledModel | null {
    return MODEL_ID.test(id) ? readInstalled(path.join(this.options.dir, id), 'downloaded') : null;
  }

  /** Whether a cut-off download of this model is waiting to be resumed, and how much of it is there. */
  partialBytes(id: string): number {
    if (!MODEL_ID.test(id)) return 0;
    try {
      return fs.statSync(this.zipPath(id)).size;
    } catch {
      return 0;
    }
  }

  /** Starts a download, or joins the one running; the installed model once it is in place. */
  download(id: string): Promise<InstalledModel> {
    const running = this.running.get(id);
    if (running) return running.done;
    if (!MODEL_ID.test(id)) return Promise.reject(new ModelDownloadError('MODEL_UNKNOWN', `No model is called ${id}.`));
    const controller = new AbortController();
    const done = this.run(id, controller.signal).finally(() => this.running.delete(id));
    this.running.set(id, { controller, done });
    done.catch(() => undefined);
    return done;
  }

  /** Stops a running download; the partial zip stays for a resume. */
  cancel(id: string): boolean {
    const running = this.running.get(id);
    if (!running) return false;
    running.controller.abort();
    return true;
  }

  /** Deletes a downloaded model and any partial download of it; refused while it is the active model. */
  async remove(id: string): Promise<void> {
    if (!MODEL_ID.test(id)) throw new ModelDownloadError('MODEL_UNKNOWN', `No model is called ${id}.`);
    if (this.running.has(id)) throw new ModelDownloadError('MODEL_BUSY', `${id} is being downloaded.`);
    const dir = path.join(this.options.dir, id);
    const partial = `${dir}${PARTIAL_SUFFIX}`;
    if (!fs.existsSync(dir) && !fs.existsSync(partial)) throw new ModelDownloadError('MODEL_NOT_INSTALLED', `${id} is not downloaded.`);
    if (fs.existsSync(dir) && this.options.removable && !this.options.removable(id)) throw new ModelDownloadError('MODEL_IN_USE', `${id} is the model in use.`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(partial, { recursive: true, force: true });
    this.options.log('model removed', { model: id });
    this.emit({ id, phase: 'removed' });
  }

  private zipPath(id: string): string {
    return path.join(`${path.join(this.options.dir, id)}${PARTIAL_SUFFIX}`, 'package.zip');
  }

  private emit(state: ModelDownloadState): void {
    if (state.phase === 'removed') this.states.delete(state.id);
    else this.states.set(state.id, state);
    for (const listener of this.listeners) listener(state);
  }

  private fail(id: string, code: ModelDownloadCode, message: string, fields: LogFields = {}): never {
    this.options.log('model download failed', { model: id, code, ...fields });
    this.emit({ id, phase: 'failed', code });
    throw new ModelDownloadError(code, message);
  }

  private async run(id: string, signal: AbortSignal): Promise<InstalledModel> {
    const already = this.installed(id);
    if (already) this.fail(id, 'MODEL_ALREADY_INSTALLED', `${id} is already downloaded.`);
    const model = (await this.available()).find((m) => m.id === id);
    if (!model) this.fail(id, 'MODEL_UNKNOWN', `The feed offers no model called ${id}.`);
    const target = path.join(this.options.dir, id);
    const partialDir = `${target}${PARTIAL_SUFFIX}`;
    const zip = this.zipPath(id);
    fs.mkdirSync(partialDir, { recursive: true });
    const have = this.partialBytes(id);
    const free = (this.options.freeBytes ?? defaultFreeBytes)(this.options.dir);
    if (free < (model.bytes - have) + model.bytes * (DISK_HEADROOM - 1)) {
      this.fail(id, 'MODEL_DISK_FULL', `Downloading ${id} needs ${DISK_HEADROOM} × ${model.bytes} bytes free.`, { free, needed: model.bytes * DISK_HEADROOM });
    }
    this.options.log('model download started', { model: id, version: model.version, bytes: model.bytes, resumedFrom: have });
    try {
      await this.fetchZip(model, zip, have, signal);
    } catch (error) {
      if (signal.aborted) {
        this.options.log('model download cancelled', { model: id, received: this.partialBytes(id) });
        this.emit({ id, phase: 'cancelled', received: this.partialBytes(id), total: model.bytes });
        throw new ModelDownloadError('MODEL_DOWNLOAD_FAILED', 'The download was cancelled.');
      }
      if (error instanceof ModelDownloadError) {
        if (error.code === 'MODEL_PACKAGE_CORRUPT') fs.rmSync(partialDir, { recursive: true, force: true });
        this.fail(id, error.code, error.message);
      }
      this.fail(id, 'MODEL_DOWNLOAD_FAILED', `The download of ${id} failed.`, { message: (error as Error).message.slice(0, 200) });
    }
    this.emit({ id, phase: 'verifying', received: model.bytes, total: model.bytes });
    const unpacked = path.join(partialDir, 'unpacked');
    try {
      await this.unpackAndVerify(model, zip, unpacked);
    } catch (error) {
      fs.rmSync(partialDir, { recursive: true, force: true });
      const reason = error instanceof ModelDownloadError ? error.message : error instanceof ZipError ? error.message : 'unpacking failed';
      this.fail(id, 'MODEL_PACKAGE_CORRUPT', `The package of ${id} is not what the feed describes: ${reason}`, { reason: reason.slice(0, 200) });
    }
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(unpacked, target);
    fs.rmSync(partialDir, { recursive: true, force: true });
    const installed = readInstalled(target, 'downloaded');
    if (!installed) {
      fs.rmSync(target, { recursive: true, force: true });
      this.fail(id, 'MODEL_PACKAGE_CORRUPT', `The package of ${id} doesn't read back as a model.`);
    }
    this.options.log('model installed', { model: id, version: model.version });
    this.emit({ id, phase: 'installed' });
    return installed;
  }

  /**
   * Fetches the package, following its redirects itself: at most MAX_REDIRECTS, each to an
   * address the package may come from (https, or the feed's origin), with the same headers.
   */
  private async fetchPackage(url: string, init: { signal: AbortSignal; headers?: Record<string, string> }): Promise<FetchResponse> {
    let current = url;
    for (let hop = 0; ; hop++) {
      const response = await this.fetchImpl(current, { ...init, redirect: 'manual' });
      if (!REDIRECT_STATUSES.has(response.status)) return response;
      const location = response.headers.get('location');
      if (!location) throw new ModelDownloadError('MODEL_DOWNLOAD_FAILED', 'The package download redirected nowhere.');
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new ModelDownloadError('MODEL_DOWNLOAD_FAILED', 'The package download redirected to an address that is not one.');
      }
      if (!packageAddressAllowed(next, this.options.feedUrl)) throw new ModelDownloadError('MODEL_DOWNLOAD_FAILED', 'The package download redirected off https.');
      if (hop >= MAX_REDIRECTS) throw new ModelDownloadError('MODEL_DOWNLOAD_FAILED', 'The package download redirected too many times.');
      current = next.toString();
    }
  }

  /** Downloads the zip, from where a cut-off download stopped when the server honours the range. */
  private async fetchZip(model: ModelPackage, zip: string, have: number, signal: AbortSignal): Promise<void> {
    let received = have;
    if (have >= model.bytes) {
      if (have === model.bytes) return;
      fs.rmSync(zip, { force: true });
      received = 0;
    }
    this.emit({ id: model.id, phase: 'downloading', received, total: model.bytes });
    const response = await this.fetchPackage(model.packageUrl, { signal, ...(received > 0 && { headers: { Range: `bytes=${received}-` } }) });
    let append = received > 0;
    if (response.status === 200) {
      append = false;
      received = 0;
    } else if (response.status === 206) {
      const range = /^bytes (\d+)-/.exec(response.headers.get('content-range') ?? '');
      if (!range || Number(range[1]) !== received) throw new ModelDownloadError('MODEL_DOWNLOAD_FAILED', 'The server answered a different range.');
    } else {
      throw new ModelDownloadError('MODEL_DOWNLOAD_FAILED', `The package download answered ${response.status}.`);
    }
    if (!response.body) throw new ModelDownloadError('MODEL_DOWNLOAD_FAILED', 'The package download had no body.');
    const out = fs.createWriteStream(zip, { flags: append ? 'a' : 'w', mode: 0o600 });
    try {
      for await (const chunk of response.body) {
        if (signal.aborted) throw new Error('cancelled');
        received += chunk.byteLength;
        if (received > model.bytes) throw new ModelDownloadError('MODEL_PACKAGE_CORRUPT', `the package is larger than the ${model.bytes} bytes the feed says`);
        if (!out.write(chunk)) await new Promise<void>((resolve) => out.once('drain', resolve));
        this.emit({ id: model.id, phase: 'downloading', received, total: model.bytes });
      }
    } finally {
      await new Promise<void>((resolve) => out.end(() => resolve()));
    }
    if (signal.aborted) throw new Error('cancelled');
    if (received !== model.bytes) throw new ModelDownloadError('MODEL_DOWNLOAD_FAILED', `The download ended at ${received} of ${model.bytes} bytes.`);
    const size = fs.statSync(zip).size;
    if (size !== model.bytes) throw new ModelDownloadError('MODEL_PACKAGE_CORRUPT', `the package is ${size} bytes, not the ${model.bytes} the feed says`);
    if (model.sha256) {
      const sum = await sha256Of(zip);
      if (sum !== model.sha256) throw new ModelDownloadError('MODEL_PACKAGE_CORRUPT', 'the package\'s sha256 is not the one the feed says');
    }
  }

  /** Unpacks the files the feed lists, and only those, checking each one's size and sha256; writes the manifest. */
  private async unpackAndVerify(model: ModelPackage, zip: string, unpacked: string): Promise<void> {
    fs.rmSync(unpacked, { recursive: true, force: true });
    fs.mkdirSync(unpacked, { recursive: true });
    const entries = new Map(listZip(zip).filter((e) => !e.path.endsWith('/')).map((e) => [e.path, e]));
    for (const file of model.files) {
      const entry = entries.get(file.path);
      if (!entry) throw new ModelDownloadError('MODEL_PACKAGE_CORRUPT', `${file.path} is missing from the package`);
      if (!safeEntryPath(entry.path)) throw new ModelDownloadError('MODEL_PACKAGE_CORRUPT', `${entry.path} is not a path inside the package`);
      const target = path.join(unpacked, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      await extractEntry(zip, entry, target);
      const size = fs.statSync(target).size;
      if (size !== file.size) throw new ModelDownloadError('MODEL_PACKAGE_CORRUPT', `${file.path} is ${size} bytes, not ${file.size}`);
      const sum = await sha256Of(target);
      if (sum !== file.sha256) throw new ModelDownloadError('MODEL_PACKAGE_CORRUPT', `${file.path} does not match its sha256`);
    }
    const manifest = manifestOf(model);
    const packaged = entries.get(MANIFEST_FILE);
    if (packaged) {
      const file = path.join(unpacked, MANIFEST_FILE);
      await extractEntry(zip, packaged, file);
      let inside: Partial<ModelManifest>;
      try {
        inside = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ModelManifest>;
      } catch {
        throw new ModelDownloadError('MODEL_PACKAGE_CORRUPT', 'its manifest.json is not JSON');
      }
      if (inside.id !== model.id || inside.dims !== model.dims) throw new ModelDownloadError('MODEL_PACKAGE_CORRUPT', 'its manifest.json names another model');
    }
    fs.writeFileSync(path.join(unpacked, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  }
}
