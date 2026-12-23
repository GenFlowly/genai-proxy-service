import fs from 'fs';
import path from 'path';
import { golden } from './golden';

/** A canned response, as generate.py serves it to the Python side. */
export interface CannedResponse {
  status?: number;
  headers?: Record<string, string>;
  text?: string;
  encoding?: string;
  file?: string;
  repeat?: string;
  count?: number;
  /** Spaces after `text`. */
  pad?: number;
  base64?: string;
  fail?: boolean;
}

/** The request the code under test sent, in generate.py's `captured` form. */
export interface SentRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

const dns = golden<Record<string, string[]>[]>('dns.json')[0];

/** The fixtures' DNS: the same table the Python resolver was given. */
export async function lookup(host: string): Promise<string[]> {
  if (!Object.hasOwn(dns, host)) throw new Error('ENOTFOUND');
  return dns[host];
}

function bytesOf(response: CannedResponse): Uint8Array<ArrayBuffer> {
  return new Uint8Array(rawBytes(response));
}

function rawBytes(response: CannedResponse): Buffer {
  if (response.file) return fs.readFileSync(path.join(__dirname, 'fixtures', response.file));
  if (response.repeat !== undefined) return Buffer.from(response.repeat.repeat(response.count!));
  if (response.base64 !== undefined) return Buffer.from(response.base64, 'base64');
  return Buffer.concat([Buffer.from(response.text ?? '', response.encoding === 'latin-1' ? 'latin1' : 'utf8'), Buffer.alloc(response.pad ?? 0, ' ')]);
}

/** A fetch that answers every call with `response` and records what was sent. */
export function fakeFetch(response: CannedResponse) {
  const sent: SentRequest[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    for (const [name, value] of (init.headers ?? []) as [string, string][]) headers[name.toLowerCase()] = value;
    const body = init.body ? Buffer.from(init.body as Uint8Array).toString('base64') : '';
    sent.push({ method: init.method ?? 'GET', url, headers, body });
    if (response.fail) throw new TypeError('fetch failed');
    const bytes = bytesOf(response);
    return new Response(bytes.length ? bytes : null, { status: response.status ?? 200, headers: response.headers ?? {} });
  };
  return { fetch, sent };
}
