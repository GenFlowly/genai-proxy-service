import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { pipeline } from 'stream/promises';
import { Readable, Transform } from 'stream';
import { describeError, LogFields } from '../runner/log';
import { APP_NAME } from './config';

/** Bytes as they land, and the whole when the server said how much there is. */
export type ProgressReport = (received: number, total: number | null) => void;

/** What the download needs of fetch: the status, the headers and a body to stream. */
export type FileFetch = (url: string, init: { signal?: AbortSignal }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}>;

/** A downloaded release, as the local feed serves it to Squirrel. */
export interface DownloadedRelease {
  version: string;
  notes: string;
  file: string;
}

/**
 * The downloads and the local feed the updater works with: a release's zip comes down to a file
 * of its own, with progress, and is then served to Squirrel from this Mac.
 */
export interface UpdateFiles {
  /**
   * Downloads the zip at `url` to a file for this version, reporting bytes as they land, and checks
   * it against `sha256` (the feed's, lowercase hex); the file's path. A zip that doesn't match is
   * deleted and refused.
   */
  download(url: string, version: string, onProgress: ProgressReport, sha256: string): Promise<string>;
  /** Serves the downloaded zip to Squirrel from this Mac; the feed URL to hand it. */
  offer(release: DownloadedRelease): Promise<string>;
  /** The zip is Squirrel's now, or isn't wanted after all: it is served no more and deleted. */
  discard(): Promise<void>;
}

const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

/** The whole, from Content-Length; null when the server didn't say, or said nonsense. */
export function contentLength(headers: { get(name: string): string | null }): number | null {
  const value = Number(headers.get('content-length'));
  return Number.isInteger(value) && value > 0 ? value : null;
}

/** What a download whose bytes don't hash to the feed's SHA-256 fails with. */
export class DigestMismatch extends Error {
  constructor() {
    super("The download's SHA-256 doesn't match the feed's");
    this.name = 'DigestMismatch';
  }
}

/**
 * Downloads `url` to `file`, reporting the bytes so far as each piece lands. Anything but a 200
 * with a body, a short body, a body longer than announced, or, with `sha256`, bytes that hash to
 * anything else, is an error, and leaves no file.
 */
export async function downloadFile(url: string, file: string, onProgress: ProgressReport, options: { fetch: FileFetch; signal?: AbortSignal; sha256?: string }): Promise<void> {
  const signal = options.signal ?? AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const response = await options.fetch(url, { signal });
  if (response.status !== 200) throw new Error(`The download answered ${response.status}`);
  if (!response.body) throw new Error('The download has no body');
  const total = contentLength(response.headers);
  let received = 0;
  const hash = createHash('sha256');
  onProgress(0, total);
  const count = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (total !== null && received > total) return callback(new Error(`The download is longer than its ${total} bytes`));
      hash.update(chunk);
      onProgress(received, total);
      callback(null, chunk);
    },
  });
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  try {
    await pipeline(Readable.fromWeb(response.body as import('stream/web').ReadableStream<Uint8Array>), count, fs.createWriteStream(file), { signal });
    if (total !== null && received < total) throw new Error(`The download stopped at ${received} of ${total} bytes`);
    if (options.sha256 !== undefined && hash.digest('hex') !== options.sha256.toLowerCase()) throw new DigestMismatch();
  } catch (error) {
    await fs.promises.rm(file, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * The feed Squirrel reads from this Mac, on 127.0.0.1 at a port of the system's choosing and under
 * a path nothing else knows: `feed.json` in Squirrel's JSON format, pointing at `update.zip`, the
 * downloaded file. 404 for everything else, and for everything once the offer is withdrawn.
 */
export class UpdateServer {
  private server: http.Server | null = null;
  private base: string | null = null;
  private release: DownloadedRelease | null = null;
  private readonly token = randomBytes(16).toString('hex');

  constructor(private readonly log: (event: string, fields?: LogFields) => void) {}

  /** Serves this release; the feed URL to hand Squirrel. */
  async offer(release: DownloadedRelease): Promise<string> {
    this.release = release;
    return `${await this.start()}/feed.json`;
  }

  withdraw(): void {
    this.release = null;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.base = null;
    this.release = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private start(): Promise<string> {
    if (this.base) return Promise.resolve(this.base);
    return new Promise((resolve, reject) => {
      const server = http.createServer((request, response) => this.handle(request, response));
      server.unref();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') return reject(new Error('The update server has no port'));
        this.server = server;
        this.base = `http://127.0.0.1:${address.port}/${this.token}`;
        resolve(this.base);
      });
    });
  }

  private handle(request: http.IncomingMessage, response: http.ServerResponse): void {
    const release = this.release;
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const name = url.pathname.startsWith(`/${this.token}/`) ? url.pathname.slice(this.token.length + 2) : null;
    if (!release || request.method !== 'GET' || (name !== 'feed.json' && name !== 'update.zip')) {
      response.writeHead(404);
      response.end();
      return;
    }
    if (name === 'feed.json') {
      const updateTo = { version: release.version, name: `${APP_NAME} ${release.version}`, notes: release.notes, pub_date: new Date().toISOString(), url: `${this.base}/update.zip` };
      const body = JSON.stringify({ currentRelease: release.version, releases: [{ version: release.version, updateTo }] });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(body);
      return;
    }
    fs.promises.stat(release.file).then((stat) => {
      response.writeHead(200, { 'content-type': 'application/zip', 'content-length': stat.size });
      const stream = fs.createReadStream(release.file);
      stream.on('error', (error) => {
        this.log('update server: the zip could not be read', { error: describeError(error) });
        response.destroy();
      });
      stream.pipe(response);
    }, () => {
      response.writeHead(404);
      response.end();
    });
  }
}

export interface LocalUpdateFilesOptions {
  /** The folder the zips download to; emptied before each download. */
  dir: string;
  fetch: FileFetch;
  log: (event: string, fields?: LogFields) => void;
}

/** The downloads in a folder of the app's own, and the local feed that serves them. */
export class LocalUpdateFiles implements UpdateFiles {
  private readonly server: UpdateServer;
  private cleaning: Promise<void> = Promise.resolve();

  constructor(private readonly options: LocalUpdateFilesOptions) {
    this.server = new UpdateServer(options.log);
  }

  async download(url: string, version: string, onProgress: ProgressReport, sha256: string): Promise<string> {
    await this.discard();
    const file = path.join(this.options.dir, `${APP_NAME} ${version}.zip`);
    await downloadFile(url, file, onProgress, { fetch: this.options.fetch, sha256 });
    return file;
  }

  offer(release: DownloadedRelease): Promise<string> {
    return this.server.offer(release);
  }

  discard(): Promise<void> {
    this.server.withdraw();
    this.cleaning = this.cleaning.then(() => fs.promises.rm(this.options.dir, { recursive: true, force: true })).catch(() => undefined);
    return this.cleaning;
  }

  close(): Promise<void> {
    return this.server.close();
  }
}
