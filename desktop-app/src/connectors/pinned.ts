import http from 'http';
import https from 'https';
import net from 'net';
import { pipeline, Readable, Transform, type TransformCallback } from 'stream';
import type { ReadableStream as NodeReadableStream } from 'stream/web';
import zlib from 'zlib';

/** A server's address once it was checked (mcpRemote.ts checkServer, safeClient.ts safeRequest): its URL, and the only addresses a connection to it may use. */
export interface PinnedServer {
  readonly url: URL;
  readonly addresses: readonly string[];
}

/** For tests: a certificate authority of their own, and where a connection to a checked address really goes. */
export interface PinnedTestOptions {
  ca?: string | Buffer;
  dial?: (address: string) => string;
}

export interface PinnedOptions extends PinnedTestOptions {
  /** How long the server may take until its answer begins. An answer that began has no time limit here: an event stream may be silent for hours. */
  answerWithinMs?: number;
  /** The most of an answer that is read, once decoded; of a successful event stream, the most of one event. */
  maxBytes?: number;
  /** The app and its version, for the server's logs. */
  userAgent?: string;
}

export const DEFAULT_USER_AGENT = 'UnbiaseCode';

/**
 * The name lookup of a connection that may use only `addresses`: whatever DNS says by then, the
 * socket opens to one that was checked. TLS still verifies the certificate against the host name.
 */
export function pinnedLookup(addresses: readonly string[], dial: (address: string) => string = (address) => address): net.LookupFunction {
  return (hostname, options, callback) => {
    const all = addresses.map(dial).map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }));
    const wanted = options.family === 4 || options.family === 6 ? all.filter((a) => a.family === options.family) : all;
    if (!wanted.length) return callback(Object.assign(new Error(`${hostname} has no checked address of that kind`), { code: 'ENOTFOUND' }), '', 0);
    if (options.all) return callback(null, wanted);
    return callback(null, wanted[0].address, wanted[0].family);
  };
}

/** Statuses whose Response may have no body. */
const BODYLESS = new Set([101, 204, 205, 304]);

/** What undoes each content coding; a server asked for `identity` may compress all the same. An answer that ends early is read as far as it goes, as browsers do: an empty one may name a coding too. */
const ZLIB = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
const BROTLI = { flush: zlib.constants.BROTLI_OPERATION_FLUSH, finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH };
const DECODERS: Readonly<Record<string, () => Transform>> = {
  gzip: () => zlib.createGunzip(ZLIB), 'x-gzip': () => zlib.createGunzip(ZLIB), deflate: () => zlib.createInflate(ZLIB), br: () => zlib.createBrotliDecompress(BROTLI),
};

/** A blank line, which ends an event: two line ends in a row, each CRLF, LF or CR. */
const EVENT_END = /(?:\r\n|\n|\r(?!\n)){2}/g;

/** Ends the answer once more than `max` bytes came: in all or, of an event stream, in one event. */
class SizeLimit extends Transform {
  private size = 0;
  /** The last characters that came: the end of an event may be cut in two. */
  private tail = '';

  constructor(private readonly max: number, private readonly events: boolean) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    done(this.fits(chunk) ? null : new Error('The server answered with more than is read.'), chunk);
  }

  private fits(chunk: Buffer): boolean {
    if (this.events) {
      const text = this.tail + chunk.toString('latin1');
      let start = this.tail.length - this.size;
      for (const end of text.matchAll(EVENT_END)) {
        const next = end.index + end[0].length;
        if (next - start > this.max) return false;
        start = next;
      }
      this.size = text.length - start;
      this.tail = text.slice(-3);
    } else {
      this.size += chunk.length;
    }
    return this.size <= this.max;
  }
}

/**
 * An answer's body: decoded, and ended with an error past `maxBytes` of what it decodes to. With
 * `decoded`, its content-encoding and content-length no longer describe it. Throws for a coding it
 * can't undo, unless there is nothing to undo.
 */
export function readAnswer(answer: http.IncomingMessage, maxBytes: number): { body: Readable; decoded: boolean } {
  const { 'content-encoding': coding = '', 'content-length': length, 'content-type': type = '' } = answer.headers;
  const status = answer.statusCode ?? 0;
  const codings = coding.split(',').map((c) => c.trim().toLowerCase()).filter((c) => c && c !== 'identity');
  const empty = BODYLESS.has(status) || length === '0';
  const decoders = (empty ? [] : codings.reverse()).map((name) => {
    if (!Object.hasOwn(DECODERS, name)) throw new TypeError(`The server compressed its answer in a way that can't be read: ${name.slice(0, 40)}`);
    return DECODERS[name]();
  });
  // Only an answer that is what was asked for is a stream of events, without end: an error is read whole.
  const events = status >= 200 && status < 300 && /^\s*text\/event-stream\b/i.test(type);
  const limit = new SizeLimit(maxBytes, events);
  pipeline([answer, ...decoders, limit], () => undefined);
  return { body: limit, decoded: codings.length > 0 };
}

function responseOf(answer: http.IncomingMessage, maxBytes: number): Response {
  const status = answer.statusCode ?? 502;
  const headers = new Headers();
  for (const [name, value] of Object.entries(answer.headers)) for (const one of Array.isArray(value) ? value : [value ?? '']) headers.append(name, one);
  const init = { status, statusText: answer.statusMessage, headers };
  if (BODYLESS.has(status)) {
    answer.resume();
    return new Response(null, init);
  }
  const { body, decoded } = readAnswer(answer, maxBytes);
  if (decoded) for (const name of ['content-encoding', 'content-length']) headers.delete(name);
  return new Response(Readable.toWeb(body) as NodeReadableStream<Uint8Array> as unknown as BodyInit, init);
}

/**
 * A fetch for one checked server: requests to any other origin are refused, every connection opens
 * to a checked address, and a redirect is handed back, never followed. Each request has a
 * connection of its own, so none is ever sent over one that was opened to an address checked for
 * something else. The global fetch can't do this: it resolves the name again itself and takes no
 * lookup.
 */
export function pinnedFetch(server: PinnedServer, options: PinnedOptions = {}): (input: string | URL, init?: RequestInit) => Promise<Response> {
  const lookup = pinnedLookup(server.addresses, options.dial);
  return (input, init = {}) => new Promise<Response>((resolve, reject) => {
    const url = new URL(input);
    if (url.origin !== server.url.origin || url.username || url.password) {
      reject(new TypeError(`Not the server that was checked: ${url.origin}`));
      return;
    }
    const { body } = init;
    if (body !== undefined && body !== null && typeof body !== 'string' && !(body instanceof Uint8Array)) {
      reject(new TypeError('The request body must be text or bytes.'));
      return;
    }
    const headers: Record<string, string> = { accept: '*/*', 'user-agent': options.userAgent ?? DEFAULT_USER_AGENT };
    new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
    headers['accept-encoding'] = 'identity';
    // Said outright: Node leaves it out for a DELETE that has a body, which then has no end.
    if (body !== undefined && body !== null) headers['content-length'] = String(Buffer.byteLength(body));
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method: init.method ?? 'GET',
      headers,
      agent: false,
      lookup,
      ...(options.ca && { ca: options.ca }),
      ...(init.signal && { signal: init.signal }),
    }, (answer) => {
      clearTimeout(waiting);
      try {
        resolve(responseOf(answer, options.maxBytes ?? Number.POSITIVE_INFINITY));
      } catch (error) {
        // A status, a header or a coding no Response can have: thrown from here it would end the app.
        answer.destroy();
        reject(error);
      }
    });
    const waiting = options.answerWithinMs === undefined ? undefined : setTimeout(() => request.destroy(new Error('The server timed out.')), options.answerWithinMs);
    request.on('close', () => clearTimeout(waiting));
    request.on('error', reject);
    // Nothing here asks for another protocol; the answer would never come as one.
    request.on('upgrade', (_answer, socket) => {
      socket.destroy();
      reject(new Error('The server changed the protocol.'));
    });
    request.end(body ?? undefined);
  });
}
