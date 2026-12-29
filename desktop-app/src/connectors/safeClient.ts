import dns from 'dns';
import net from 'net';
import { domainToASCII } from 'url';
import { ConnectorError } from './messages';
import { pinnedFetch, type PinnedOptions } from './pinned';
import { lstrip, parseInt10, rstrip, str, strip } from './py';
import type { PyValue } from './py';
import { dumps } from './pyJson';

/**
 * The cloud's hardened client for addresses a person typed (genai-engine
 * graph_tools/providers/safe_client.py), with the URL rules of the httpx it sends through:
 * https only, no name that only means something inside a private network, every address the
 * host resolves to public, no redirects followed, 20 seconds without progress and 256 KiB of
 * response at most, and no transport headers from the caller.
 */

export const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;

const RESERVED_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'upgrade', 'expect',
]);

/** Refused before anything left the app. */
export class UnsafeRequestError extends ConnectorError {}

/** Python raised something other than a coded refusal: a ValueError from the URL parser, say. */
export class RequestFailed extends Error {}

export interface FetchDeps extends Pick<PinnedOptions, 'ca' | 'dial' | 'userAgent'> {
  /** Tests only: a stand-in for the network. Without it a request goes over a connection to the addresses that were checked, and to no other. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Every address `host` resolves to; the system resolver when left out. */
  lookup?: (host: string) => Promise<string[]>;
  /** Asked once its addresses were checked and before anything is sent, with the origin the request goes to: what it throws ends the request as it is. */
  permit?: (origin: string) => Promise<void>;
}

export const systemLookup = async (host: string): Promise<string[]> => (await dns.promises.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

// urllib.parse.urlsplit, as Python 3.11 splits.

export interface SplitUrl {
  scheme: string;
  netloc: string;
  path: string;
  query: string;
  fragment: string;
}

const isAscii = (text: string) => /^\p{ASCII}*$/u.test(text);
const SCHEME_CHARS = /^[A-Za-z0-9+\-.]+$/;
const C0_OR_SPACE = Array.from({ length: 33 }, (_, i) => String.fromCharCode(i)).join('');

export function urlsplit(input: string): SplitUrl {
  let url = lstrip(input, C0_OR_SPACE).replace(/[\t\r\n]/g, '');
  let scheme = '';
  let netloc = '';
  let query = '';
  let fragment = '';
  const colon = url.indexOf(':');
  if (colon > 0 && /^[A-Za-z]/.test(url) && SCHEME_CHARS.test(url.slice(0, colon))) {
    scheme = url.slice(0, colon).toLowerCase();
    url = url.slice(colon + 1);
  }
  if (url.startsWith('//')) {
    let end = url.length;
    for (const c of '/?#') {
      const at = url.indexOf(c, 2);
      if (at >= 0) end = Math.min(end, at);
    }
    netloc = url.slice(2, end);
    url = url.slice(end);
    if (netloc.includes('[') !== netloc.includes(']')) throw new RequestFailed('Invalid IPv6 URL');
    if (netloc.includes('[') && netloc.includes(']')) checkBracketedNetloc(netloc);
  }
  const hash = url.indexOf('#');
  if (hash >= 0) {
    fragment = url.slice(hash + 1);
    url = url.slice(0, hash);
  }
  const question = url.indexOf('?');
  if (question >= 0) {
    query = url.slice(question + 1);
    url = url.slice(0, question);
  }
  checkNetloc(netloc);
  return { scheme, netloc, path: url, query, fragment };
}

function checkBracketedNetloc(netloc: string): void {
  const hostAndPort = netloc.slice(netloc.lastIndexOf('@') + 1);
  const open = hostAndPort.indexOf('[');
  let hostname: string;
  if (open >= 0) {
    if (open > 0) throw new RequestFailed('Invalid IPv6 URL');
    const bracketed = hostAndPort.slice(open + 1);
    const close = bracketed.indexOf(']');
    hostname = close >= 0 ? bracketed.slice(0, close) : bracketed;
    const port = close >= 0 ? bracketed.slice(close + 1) : '';
    if (port && !port.startsWith(':')) throw new RequestFailed('Invalid IPv6 URL');
  } else hostname = hostAndPort.split(':')[0];
  if (hostname.startsWith('v')) {
    if (!/^v[a-fA-F0-9]+\..+$/s.test(hostname)) throw new RequestFailed('IPvFuture address is invalid');
  } else {
    const kind = ipKind(hostname);
    if (kind === 0) throw new RequestFailed(`'${hostname}' does not appear to be an IPv4 or IPv6 address`);
    if (kind === 4) throw new RequestFailed('An IPv4 address cannot be in brackets');
  }
}

function checkNetloc(netloc: string): void {
  if (isAscii(netloc)) return;
  const n = netloc.replace(/[@:#?]/g, '');
  const normalized = n.normalize('NFKC');
  if (n === normalized) return;
  for (const c of '/?#@:') if (normalized.includes(c)) throw new RequestFailed(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
}

/** SplitResult.hostname and .port. */
function hostOf(netloc: string): { hostname: string | null; port: string | null } {
  const info = netloc.slice(netloc.lastIndexOf('@') + 1);
  let hostname: string;
  let port: string;
  const open = info.indexOf('[');
  if (open >= 0) {
    const bracketed = info.slice(open + 1);
    const close = bracketed.indexOf(']');
    hostname = close >= 0 ? bracketed.slice(0, close) : bracketed;
    const rest = close >= 0 ? bracketed.slice(close + 1) : '';
    port = rest.includes(':') ? rest.slice(rest.indexOf(':') + 1) : '';
  } else {
    const colon = info.indexOf(':');
    hostname = colon >= 0 ? info.slice(0, colon) : info;
    port = colon >= 0 ? info.slice(colon + 1) : '';
  }
  if (!hostname) return { hostname: null, port: port || null };
  const percent = hostname.indexOf('%');
  const lowered = percent >= 0 ? hostname.slice(0, percent).toLowerCase() + hostname.slice(percent) : hostname.toLowerCase();
  return { hostname: lowered, port: port || null };
}

// ipaddress, as Python 3.11.18 classifies addresses.

/** 4 or 6 when `text` is an address Python's ipaddress.ip_address accepts, else 0. */
function ipKind(text: string): 0 | 4 | 6 {
  if (/^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$/.test(text)) return 4;
  const bare = text.split('%')[0];
  if (text.includes('%') && !text.split('%')[1]) return 0;
  return net.isIPv6(bare) ? 6 : 0;
}

function v4(text: string): bigint {
  return text.split('.').reduce((n, part) => (n << 8n) | BigInt(Number(part)), 0n);
}

function v6(text: string): bigint {
  let address = text.split('%')[0];
  const embedded = /(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (embedded) {
    const n = v4(embedded[1]);
    address = `${address.slice(0, -embedded[1].length)}${(n >> 16n).toString(16)}:${(n & 0xffffn).toString(16)}`;
  }
  const [left, right] = address.includes('::') ? address.split('::') : [address, null];
  const head = left ? left.split(':') : [];
  const tail = right === null ? [] : right ? right.split(':') : [];
  const groups = right === null ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  return groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n);
}

type Net = [bigint, number];
const nets = (bits: 32 | 128, list: string[]): Net[] =>
  list.map((cidr) => {
    const [address, prefix] = cidr.split('/');
    return [bits === 32 ? v4(address) : v6(address), Number(prefix)];
  });
const within = (ip: bigint, bits: number, [network, prefix]: Net) => ip >> BigInt(bits - prefix) === network >> BigInt(bits - prefix);

const V4_PRIVATE = nets(32, ['0.0.0.0/8', '10.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.0.170/31', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '240.0.0.0/4', '255.255.255.255/32']);
const V4_PRIVATE_EXCEPTIONS = nets(32, ['192.0.0.9/32', '192.0.0.10/32']);
const V6_PRIVATE = nets(128, ['::1/128', '::/128', '::ffff:0.0.0.0/96', '64:ff9b:1::/48', '100::/64', '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20', 'fc00::/7', 'fe80::/10']);
const V6_PRIVATE_EXCEPTIONS = nets(128, ['2001:1::1/128', '2001:1::2/128', '2001:3::/32', '2001:4:112::/48', '2001:20::/28', '2001:30::/28']);
const V6_RESERVED = nets(128, ['::/8', '100::/8', '200::/7', '400::/6', '800::/5', '1000::/4', '4000::/3', '6000::/3', '8000::/3', 'a000::/3', 'c000::/3', 'e000::/4', 'f000::/5', 'f800::/6', 'fe00::/9']);

/** safe_client._DENIED_NETWORKS: refused whatever the classification above says of an address. The same blocks as the engine's; addresses.golden.test.ts fails when they differ. */
export const DENIED_NETWORKS: readonly string[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.31.196.0/24',
  '192.52.193.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '192.175.48.0/24',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '255.255.255.255/32',
  '::/128',
  '::1/128',
  '::/96',
  '::ffff:0:0/96',
  '64:ff9b::/96',
  '64:ff9b:1::/48',
  '100::/64',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3fff::/20',
  '5f00::/16',
  'fc00::/7',
  'fe80::/10',
  'fec0::/10',
  'ff00::/8',
];
const DENIED_V4 = nets(32, DENIED_NETWORKS.filter((n) => !n.includes(':')));
const DENIED_V6 = nets(128, DENIED_NETWORKS.filter((n) => n.includes(':')));

function v4Public(ip: bigint): boolean {
  const privateAddress = V4_PRIVATE.some((n) => within(ip, 32, n)) && !V4_PRIVATE_EXCEPTIONS.some((n) => within(ip, 32, n));
  return !(privateAddress || ip >> 24n === 127n || ip >> 16n === 0xa9fen || ip >> 28n === 0xen || ip >> 28n === 0xfn || ip === 0n);
}

function v6Public(ip: bigint): boolean {
  const privateAddress = V6_PRIVATE.some((n) => within(ip, 128, n)) && !V6_PRIVATE_EXCEPTIONS.some((n) => within(ip, 128, n));
  const linkLocal = ip >> 118n === 0x3fan;
  const multicast = ip >> 120n === 0xffn;
  return !(privateAddress || ip === 1n || linkLocal || multicast || V6_RESERVED.some((n) => within(ip, 128, n)) || ip === 0n);
}

/**
 * safe_client._is_public_address. An IPv6 form that carries an IPv4 address (mapped, compatible,
 * NAT64, 6to4, Teredo) is refused whichever address it carries, and so is a scoped address.
 */
export function isPublicAddress(text: string): boolean {
  const kind = ipKind(text);
  if (kind === 0 || text.includes('%')) return false;
  if (kind === 4) {
    const ip = v4(text);
    return v4Public(ip) && !DENIED_V4.some((n) => within(ip, 32, n));
  }
  const ip = v6(text);
  return v6Public(ip) && !DENIED_V6.some((n) => within(ip, 128, n));
}

/**
 * The private networks a person can have a server of their own on: a home or office network
 * (RFC 1918, unique-local IPv6) and a VPN's addresses (the carrier-NAT block). None of it is public;
 * only an MCP connector allowed on this Mac reaches it (mcpRemote.ts checkServer).
 */
const PRIVATE_V4 = nets(32, ['10.0.0.0/8', '100.64.0.0/10', '172.16.0.0/12', '192.168.0.0/16']);
const PRIVATE_V6 = nets(128, ['fc00::/7']);
/** The cloud metadata addresses inside those networks: Alibaba's, and AWS's and Google's over IPv6. */
const METADATA_V4 = nets(32, ['100.100.100.200/32']);
const METADATA_V6 = nets(128, ['fd00:ec2::254/128', 'fd20:ce::254/128']);

/** Whether an address is on a private network a person may allow a connector to reach. Loopback, link-local, cloud metadata, multicast, reserved and every IPv6 form that carries an IPv4 address are not. */
export function isPrivateNetworkAddress(text: string): boolean {
  const kind = ipKind(text);
  if (kind === 0 || text.includes('%')) return false;
  const bits = kind === 4 ? 32 : 128;
  const ip = kind === 4 ? v4(text) : v6(text);
  const inside = (list: Net[]) => list.some((n) => within(ip, bits, n));
  return kind === 4 ? inside(PRIVATE_V4) && !inside(METADATA_V4) : inside(PRIVATE_V6) && !inside(METADATA_V6);
}

const PROXY_V4 = nets(32, ['198.18.0.0/15']);

/**
 * Whether an address is one a proxy app hands out in place of a name's own ("fake IP": Clash, Surge
 * and the like answer every name from the benchmarking block, which nothing else uses). It says
 * nothing about where the server is; only the proxy knows.
 */
export function isProxyAddress(text: string): boolean {
  return ipKind(text) === 4 && PROXY_V4.some((n) => within(v4(text), 32, n));
}

/**
 * Whether an address is a public IPv4 one as a network without IPv4 gives it (NAT64, RFC 6052's
 * well-known prefix): there every name that has no IPv6 address of its own gets one of these.
 */
export function isTranslatedPublicAddress(text: string): boolean {
  if (ipKind(text) !== 6 || text.includes('%')) return false;
  const ip = v6(text);
  if (ip >> 32n !== v6('64:ff9b::') >> 32n) return false;
  const inner = ip & 0xffffffffn;
  return v4Public(inner) && !DENIED_V4.some((n) => within(inner, 32, n));
}

/** This Mac's own loopback: 127.0.0.0/8 or ::1. */
export function isLoopbackAddress(text: string): boolean {
  const kind = ipKind(text);
  return kind === 4 ? v4(text) >> 24n === 127n : kind === 6 && !text.includes('%') && v6(text) === 1n;
}

/** safe_client._INTERNAL_SUFFIXES, held equal as DENIED_NETWORKS is. */
export const INTERNAL_SUFFIXES: readonly string[] = ['.internal', '.local', '.localhost', '.localdomain', '.home.arpa', '.flycast'];

/** safe_client.is_internal_name: a single label, or a name under a reserved or internal suffix. */
export function isInternalName(host: string): boolean {
  const name = rstrip(strip(host).toLowerCase(), '.');
  if (!name) return true;
  if (ipKind(strip(name, '[]'))) return false;
  return !name.includes('.') || INTERNAL_SUFFIXES.some((suffix) => `.${name}`.endsWith(suffix));
}

async function resolvePublicAddresses(host: string, lookup: (host: string) => Promise<string[]>): Promise<string[]> {
  if (!host) throw new UnsafeRequestError('UNSAFE_REQUEST_NO_HOST');
  if (isInternalName(host)) throw new UnsafeRequestError('UNSAFE_REQUEST_HOST_NOT_PUBLIC', { host });
  const literal = strip(host, '[]');
  let candidates: string[];
  if (ipKind(literal)) candidates = [literal];
  else {
    try {
      candidates = [...new Set(await lookup(host))].sort();
    } catch {
      throw new UnsafeRequestError('UNSAFE_REQUEST_HOST_UNRESOLVED', { host });
    }
  }
  if (!candidates.length) throw new UnsafeRequestError('UNSAFE_REQUEST_HOST_NO_ADDRESSES', { host });
  if (candidates.some((ip) => !isPublicAddress(ip))) throw new UnsafeRequestError('UNSAFE_REQUEST_HOST_NOT_PUBLIC', { host });
  return candidates;
}

/** safe_client.validate_url: the scheme, the host's name, and that every address it resolves to is public. Answers those addresses. */
export async function validateUrl(url: string, deps: Pick<FetchDeps, 'lookup'> = {}): Promise<string[]> {
  const parts = urlsplit(url);
  if (!parts.scheme) throw new UnsafeRequestError('UNSAFE_REQUEST_NO_SCHEME');
  if (parts.scheme !== 'https') throw new UnsafeRequestError('UNSAFE_REQUEST_NOT_HTTPS', { scheme: parts.scheme });
  const { hostname, port } = hostOf(parts.netloc);
  if (!hostname) throw new UnsafeRequestError('UNSAFE_REQUEST_URL_NO_HOST');
  if (port !== null) {
    if (!/^[0-9]+$/.test(port)) throw new RequestFailed(`Port could not be cast to integer value as '${port}'`);
    if (Number(port) > 65535) throw new RequestFailed('Port out of range 0-65535');
  }
  return resolvePublicAddresses(hostname, deps.lookup ?? systemLookup);
}

/**
 * The addresses of the host the request goes to: those validateUrl `checked`, unless a URL ends that
 * host elsewhere than urlsplit does (at a backslash, or `0x7f.1` as an address); the host it really
 * names is then held to the same rules.
 */
async function fetchedAddresses(url: string, checkedUrl: string, checked: string[], deps: Pick<FetchDeps, 'lookup'>): Promise<string[]> {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new RequestFailed('the request could not be sent');
  }
  return host === hostOf(urlsplit(checkedUrl).netloc).hostname ? checked : resolvePublicAddresses(host, deps.lookup ?? systemLookup);
}

/** safe_client.sanitize_headers: the transport's own headers dropped, a newline refused. */
function sanitizeHeaders(headers: Map<string, string>): Map<string, string> {
  const clean = new Map<string, string>();
  for (const [name, value] of headers) {
    if (RESERVED_HEADERS.has(name.toLowerCase())) continue;
    if (/[\r\n]/.test(value) || /[\r\n]/.test(name)) throw new UnsafeRequestError('UNSAFE_REQUEST_HEADER_NEWLINE', { header: name });
    clean.set(name, value);
  }
  return clean;
}

// httpx's URL normalization, so the request line is the one the cloud sends.

const UNRESERVED = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
const SUB_DELIMS = "!$&'()*+,;=";
const printable = (exclude: number[]) => Array.from({ length: 0x7f - 0x20 }, (_, i) => i + 0x20).filter((c) => !exclude.includes(c)).map((c) => String.fromCharCode(c)).join('');
const QUERY_SAFE = printable([0x20, 0x22, 0x23, 0x3c, 0x3e]);
const PATH_SAFE = printable([0x20, 0x22, 0x23, 0x3c, 0x3e, 0x3f, 0x60, 0x7b, 0x7d]);
const USERINFO_SAFE = printable([0x20, 0x22, 0x23, 0x3c, 0x3e, 0x3f, 0x60, 0x7b, 0x7d, 0x2f, 0x3b, 0x3d, 0x40, 0x5b, 0x5c, 0x5d, 0x5e, 0x7c]);

/** In `u` mode a paired surrogate is one code point, so this finds only unpaired ones. */
const LONE_SURROGATE = /[\u{D800}-\u{DFFF}]/u;

/** `text.encode('utf-8')`, raising Python's UnicodeEncodeError text for half a surrogate pair. */
function utf8(text: string): Uint8Array<ArrayBuffer> {
  if (LONE_SURROGATE.test(text)) {
    const points = Array.from(text);
    const start = points.findIndex((c) => LONE_SURROGATE.test(c));
    let end = start;
    while (end < points.length && LONE_SURROGATE.test(points[end])) end++;
    const what = end - start === 1
      ? `character '\\u${points[start].charCodeAt(0).toString(16)}' in position ${start}`
      : `characters in position ${start}-${end - 1}`;
    throw new RequestFailed(`'utf-8' codec can't encode ${what}: surrogates not allowed`);
  }
  return new TextEncoder().encode(text);
}

const hex = (b: number) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
const percent = (char: string) => [...utf8(char)].map(hex).join('');

/** httpx._urlparse.quote: percent-encodes, keeping `%xx` sequences already there. */
function httpxQuote(text: string, safe: string): string {
  const keep = UNRESERVED + safe;
  return text.split(/(%[A-Fa-f0-9]{2})/).map((part, i) => (i % 2 ? part : Array.from(part).map((c) => (keep.includes(c) ? c : percent(c))).join(''))).join('');
}

/** urllib.parse.quote (or quote_plus): the UTF-8 bytes, each outside the safe set as `%XX`. */
export function pyQuote(text: string, safe = '', plus = false): string {
  const keep = `${UNRESERVED}${safe}${plus ? ' ' : ''}`;
  const out = [...utf8(text)].map((b) => (b < 0x80 && keep.includes(String.fromCharCode(b)) ? String.fromCharCode(b) : hex(b))).join('');
  return plus ? out.replace(/ /g, '+') : out;
}

/** urllib.parse.urlencode of (key, value) pairs, as httpx and a form body use it. */
const urlencode = (pairs: [string, string][]): string => pairs.map(([k, v]) => `${pyQuote(k, '', true)}=${pyQuote(v, '', true)}`).join('&');

function normalizePath(path: string): string {
  if (!path.includes('.')) return path;
  const components = path.split('/');
  if (!components.includes('.') && !components.includes('..')) return path;
  const output: string[] = [];
  for (const component of components) {
    if (component === '.') continue;
    if (component === '..') {
      if (output.length && !(output.length === 1 && output[0] === '')) output.pop();
    } else output.push(component);
  }
  return output.join('/');
}

function encodeHost(host: string): string {
  if (!host) return '';
  if (/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/.test(host)) {
    if (ipKind(host) !== 4) throw new RequestFailed(`Invalid IPv4 address: '${host}'`);
    return host;
  }
  if (/^\[.*\]$/s.test(host)) {
    if (ipKind(host.slice(1, -1)) !== 6 || host.includes('%')) throw new RequestFailed(`Invalid IPv6 address: '${host}'`);
    return host.slice(1, -1);
  }
  if (isAscii(host)) return httpxQuote(host.toLowerCase(), `${SUB_DELIMS}"\`{}%|\\`);
  const ascii = domainToASCII(host.toLowerCase());
  if (!ascii) throw new RequestFailed(`Invalid IDNA hostname: '${host}'`);
  return ascii;
}

/**
 * The URL httpx sends for `url` with `params`: params REPLACE any query the URL had (httpx
 * 0.28), the path loses `.` and `..` segments, and each part is percent-encoded its own way.
 */
function httpxUrl(url: string, params: [string, string][] | null): string {
  if (url.length > 65536) throw new RequestFailed('URL too long');
  if (Array.from(url).some((c) => c.charCodeAt(0) < 0x20 || c === '\x7f')) throw new RequestFailed('Invalid non-printable ASCII character in URL');
  const m = /^(?:([a-zA-Z][a-zA-Z0-9+.-]*)?:)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(url)!;
  const scheme = (m[1] ?? '').toLowerCase();
  const authority = m[2] ?? '';
  let path = m[3] ?? '';
  let query: string | null = m[4] ?? null;
  if (params !== null) query = params.length ? urlencode(params) : null;
  const a = /^(?:(.*)@)?(\[.*\]|[^:@]*):?(.*)?$/s.exec(authority)!;
  const userinfo = httpxQuote(a[1] ?? '', USERINFO_SAFE);
  const host = encodeHost(a[2] ?? '');
  let port: number | null = null;
  if (a[3]) {
    const n = parseInt10(a[3]);
    if (n === null) throw new RequestFailed(`Invalid port: '${a[3]}'`);
    port = Number(n) === ({ https: 443, http: 80, ftp: 21, ws: 80, wss: 443 } as Record<string, number>)[scheme] ? null : Number(n);
  }
  const hasAuthority = userinfo !== '' || host !== '' || port !== null;
  if (hasAuthority && path && !path.startsWith('/')) throw new RequestFailed("For absolute URLs, path must be empty or begin with '/'");
  if (scheme || hasAuthority) path = normalizePath(path);
  const netloc = `${userinfo ? `${userinfo}@` : ''}${host.includes(':') ? `[${host}]` : host}${port !== null ? `:${port}` : ''}`;
  return `${scheme ? `${scheme}:` : ''}${netloc ? `//${netloc}` : ''}${httpxQuote(path, PATH_SAFE)}${query !== null ? `?${httpxQuote(query, QUERY_SAFE)}` : ''}`;
}

// The request.

export interface SafeRequest {
  method: string;
  url: string;
  headers?: Map<string, string>;
  /** Query parameters, sent in place of any the URL has; null or empty for none. */
  params?: Map<string, string> | null;
  jsonBody?: PyValue;
  formBody?: PyValue;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface SafeResponse {
  status: number;
  headers: Headers;
  text: string;
  truncated: boolean;
  ok: boolean;
}

/** httpx's primitive_value_to_str, for a form value. */
function formValue(value: PyValue): string {
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (value === null) return '';
  return str(value);
}

function encodeBody(request: SafeRequest): { body?: Uint8Array<ArrayBuffer>; contentType?: string } {
  if (request.jsonBody !== undefined && request.jsonBody !== null) {
    return { body: utf8(dumps(request.jsonBody, { ensureAscii: false, separators: [',', ':'], allowNan: false })), contentType: 'application/json' };
  }
  const form = request.formBody;
  if (form === undefined || form === null) return {};
  if (typeof form === 'string') return { body: utf8(form) };
  if (!(form instanceof Map)) throw new RequestFailed('Unexpected type for form data');
  if (!form.size) return {};
  const pairs: [string, string][] = [];
  for (const [key, value] of form) {
    const name = str(key);
    if (Array.isArray(value)) for (const item of value) pairs.push([name, formValue(item)]);
    else pairs.push([name, formValue(value)]);
  }
  return { body: utf8(urlencode(pairs)), contentType: 'application/x-www-form-urlencoded' };
}

/** httpx's Response.encoding: the Content-Type charset when it names a known one, else UTF-8; bad bytes become U+FFFD. */
function decode(bytes: Uint8Array, contentType: string | null): string {
  const charset = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? '')?.[1]?.toLowerCase().replace(/_/g, '-');
  if (charset === 'ascii' || charset === 'us-ascii') return Array.from(bytes, (b) => (b < 0x80 ? String.fromCharCode(b) : '\u{FFFD}')).join('');
  if (charset && ['latin-1', 'latin1', 'iso-8859-1', 'iso8859-1', 'l1'].includes(charset)) return Array.from(bytes, (b) => String.fromCharCode(b)).join('');
  try {
    return new TextDecoder(charset ?? 'utf-8', { ignoreBOM: true }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  }
}

/** Reads a stream, abandoning it after `maxBytes` or after `timeoutMs` without a chunk. */
async function readCapped(response: Response, maxBytes: number, restart: () => void): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      restart();
      total += value.length;
      if (total > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - (total - value.length)));
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return { bytes, truncated };
}

/**
 * safe_client.request: one validated request. An UnsafeRequestError before anything is sent
 * when the destination isn't allowed; any other failure (a timeout, a refused connection, a
 * header the transport won't carry) is a RequestFailed whose message names no header value.
 */
export async function safeRequest(request: SafeRequest, deps: FetchDeps): Promise<SafeResponse> {
  const method = (request.method || '').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) throw new UnsafeRequestError('UNSAFE_REQUEST_METHOD_NOT_ALLOWED', { method: request.method });
  const checked = await validateUrl(request.url, deps);
  const headers = sanitizeHeaders(request.headers ?? new Map());
  for (const [name, value] of headers) {
    if (!isAscii(name) || !isAscii(value)) throw new RequestFailed(`header '${name}' is not ASCII`);
  }
  const params = request.params && request.params.size ? [...request.params] : null;
  const url = httpxUrl(request.url, params);
  const addresses = await fetchedAddresses(url, request.url, checked, deps);
  await deps.permit?.(new URL(url).origin);
  const send = deps.fetch ?? pinnedFetch({ url: new URL(url), addresses }, deps);
  const { body, contentType } = encodeBody(request);
  const sent: [string, string][] = [...headers];
  if (contentType && ![...headers.keys()].some((k) => k.toLowerCase() === 'content-type')) sent.push(['Content-Type', contentType]);

  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const restart = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), timeoutMs);
  };
  restart();
  try {
    const response = await send(url, { method, headers: sent, body, redirect: 'manual', signal: controller.signal });
    restart();
    const { bytes, truncated } = await readCapped(response, request.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES, restart);
    return {
      status: response.status,
      headers: response.headers,
      text: decode(bytes, response.headers.get('content-type')),
      truncated,
      ok: response.status >= 200 && response.status < 300,
    };
  } catch (e) {
    if (e instanceof ConnectorError || e instanceof RequestFailed) throw e;
    throw new RequestFailed(controller.signal.aborted ? 'timed out' : 'the request could not be sent');
  } finally {
    clearTimeout(timer);
  }
}
