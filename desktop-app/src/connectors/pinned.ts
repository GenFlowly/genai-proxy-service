import http from 'http';
import https from 'https';
import net from 'net';
import { Readable } from 'stream';
import type { ReadableStream as NodeReadableStream } from 'stream/web';

/** A server's address once it was checked (mcpRemote.ts checkServer): its URL, and the only addresses a connection to it may use. */
export interface PinnedServer {
  readonly url: URL;
  readonly addresses: readonly string[];
}

/** For tests: a certificate authority of their own, and where a connection to a checked address really goes. */
export interface PinnedTestOptions {
  ca?: string | Buffer;
  dial?: (address: string) => string;
}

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

function responseOf(answer: http.IncomingMessage): Response {
  const status = answer.statusCode ?? 502;
  const headers = new Headers();
  for (const [name, value] of Object.entries(answer.headers)) for (const one of Array.isArray(value) ? value : [value ?? '']) headers.append(name, one);
  const init = { status, statusText: answer.statusMessage, headers };
  if (!BODYLESS.has(status)) return new Response(Readable.toWeb(answer) as NodeReadableStream<Uint8Array> as unknown as BodyInit, init);
  answer.resume();
  return new Response(null, init);
}

/**
 * A fetch for one checked server: requests to any other origin are refused, every connection opens
 * to a checked address, and a redirect is handed back, never followed. Each request has a
 * connection of its own. The global fetch can't do this: it resolves the name again itself and
 * takes no lookup.
 */
export function pinnedFetch(server: PinnedServer, test: PinnedTestOptions = {}): (input: string | URL, init?: RequestInit) => Promise<Response> {
  const lookup = pinnedLookup(server.addresses, test.dial);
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
    // Nothing here decodes a compressed answer.
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
    headers['accept-encoding'] = 'identity';
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method: init.method ?? 'GET',
      headers,
      agent: false,
      lookup,
      ...(test.ca && { ca: test.ca }),
      ...(init.signal && { signal: init.signal }),
    }, (answer) => {
      try {
        resolve(responseOf(answer));
      } catch (error) {
        // A status or a header no Response can have: thrown from here it would end the app.
        answer.destroy();
        reject(error);
      }
    });
    request.on('error', reject);
    request.end(body ?? undefined);
  });
}
