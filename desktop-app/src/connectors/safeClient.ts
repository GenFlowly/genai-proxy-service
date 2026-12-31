import dns from 'dns';
import net from 'net';

/**
 * The address rules of the cloud's hardened client (genai-engine graph_tools/providers/safe_client.py),
 * which the connector gateway (engine/connectorGateway.ts) and the questions about a connector's
 * address (mcpRemote.ts checkServer) decide by: which addresses are public, which a person's own
 * network, which a proxy app's, and which names only mean something inside a network.
 * addresses.golden.test.ts holds them equal to the engine's.
 */

export const systemLookup = async (host: string): Promise<string[]> => (await dns.promises.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** What Python's str.strip() takes off a name's ends: whitespace as str.isspace() counts it. */
const PY_SPACE = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const PY_STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, 'g');
const pyStrip = (text: string): string => text.replace(PY_STRIP, '');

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
  const name = pyStrip(host).toLowerCase().replace(/\.+$/, '');
  if (!name) return true;
  if (ipKind(name.replace(/^[[\]]+|[[\]]+$/g, ''))) return false;
  return !name.includes('.') || INTERNAL_SUFFIXES.some((suffix) => `.${name}`.endsWith(suffix));
}

