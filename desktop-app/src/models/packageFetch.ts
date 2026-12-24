import crypto from 'crypto';
import fs from 'fs';

/** The parts of a fetch response a package download reads. */
export interface FetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  body: AsyncIterable<Uint8Array> | null;
  text(): Promise<string>;
}

export type FeedFetch = (url: string, init: { signal?: AbortSignal; headers?: Record<string, string>; redirect?: 'manual' }) => Promise<FetchResponse>;

/** How many redirects a package download follows, each to an address it may go to (packageAddressAllowed). */
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Why a download stopped: the bytes didn't come (`failed`), or what came isn't what the feed says (`corrupt`). */
export class PackageFetchError extends Error {
  constructor(readonly kind: 'failed' | 'corrupt', message: string) {
    super(message);
  }
}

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

export async function sha256Of(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Fetches a package, following its redirects itself: at most MAX_REDIRECTS, each to an address the
 * package may come from (https, or the feed's origin), with the same headers.
 */
async function fetchFollowing(fetchImpl: FeedFetch, url: string, feedUrl: string, init: { signal: AbortSignal; headers?: Record<string, string> }): Promise<FetchResponse> {
  let current = url;
  for (let hop = 0; ; hop++) {
    const response = await fetchImpl(current, { ...init, redirect: 'manual' });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get('location');
    if (!location) throw new PackageFetchError('failed', 'The package download redirected nowhere.');
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new PackageFetchError('failed', 'The package download redirected to an address that is not one.');
    }
    if (!packageAddressAllowed(next, feedUrl)) throw new PackageFetchError('failed', 'The package download redirected off https.');
    if (hop >= MAX_REDIRECTS) throw new PackageFetchError('failed', 'The package download redirected too many times.');
    current = next.toString();
  }
}

export interface ResumableFetch {
  url: string;
  feedUrl: string;
  /** The zip's size and sha256, as the feed says. */
  bytes: number;
  sha256: string | null;
  /** Where the zip goes; a partial one there is resumed with a Range request. */
  zip: string;
  signal: AbortSignal;
  fetch: FeedFetch;
  onProgress(received: number): void;
}

/** The bytes of a cut-off download already in place. */
export function partialSize(zip: string): number {
  try {
    return fs.statSync(zip).size;
  } catch {
    return 0;
  }
}

/**
 * Downloads a package's zip, from where a cut-off download stopped when the server honours the
 * range, then checks its size and sha256 against the feed's (UA-475; the engine package reuses it,
 * UA-601). Throws PackageFetchError; a cancel throws whatever the signal's abort makes.
 */
export async function fetchResumable(options: ResumableFetch): Promise<void> {
  const { bytes, zip, signal } = options;
  let received = partialSize(zip);
  if (received >= bytes) {
    if (received === bytes && (!options.sha256 || (await sha256Of(zip)) === options.sha256)) return;
    fs.rmSync(zip, { force: true });
    received = 0;
  }
  options.onProgress(received);
  const response = await fetchFollowing(options.fetch, options.url, options.feedUrl, { signal, ...(received > 0 && { headers: { Range: `bytes=${received}-` } }) });
  let append = received > 0;
  if (response.status === 200) {
    append = false;
    received = 0;
  } else if (response.status === 206) {
    const range = /^bytes (\d+)-/.exec(response.headers.get('content-range') ?? '');
    if (!range || Number(range[1]) !== received) throw new PackageFetchError('failed', 'The server answered a different range.');
  } else {
    throw new PackageFetchError('failed', `The package download answered ${response.status}.`);
  }
  if (!response.body) throw new PackageFetchError('failed', 'The package download had no body.');
  const out = fs.createWriteStream(zip, { flags: append ? 'a' : 'w', mode: 0o600 });
  try {
    for await (const chunk of response.body) {
      if (signal.aborted) throw new Error('cancelled');
      received += chunk.byteLength;
      if (received > bytes) throw new PackageFetchError('corrupt', `the package is larger than the ${bytes} bytes the feed says`);
      if (!out.write(chunk)) await new Promise<void>((resolve) => out.once('drain', resolve));
      options.onProgress(received);
    }
  } finally {
    await new Promise<void>((resolve) => out.end(() => resolve()));
  }
  if (signal.aborted) throw new Error('cancelled');
  if (received !== bytes) throw new PackageFetchError('failed', `The download ended at ${received} of ${bytes} bytes.`);
  const size = fs.statSync(zip).size;
  if (size !== bytes) throw new PackageFetchError('corrupt', `the package is ${size} bytes, not the ${bytes} the feed says`);
  if (options.sha256 && (await sha256Of(zip)) !== options.sha256) throw new PackageFetchError('corrupt', 'the package\'s sha256 is not the one the feed says');
}
