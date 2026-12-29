import http from 'http';
import net from 'net';
import { callRemoteTool, checkServer, CheckedServer, connectRemote, ConnectorCallError, discoverTools, FoundServer, Permit } from '../../src/connectors/mcpRemote';
import { pinnedFetch, pinnedLookup } from '../../src/connectors/pinned';
import { isPrivateNetworkAddress, isPublicAddress } from '../../src/connectors/safeClient';
import { NAS_ADDRESS, PrivateMcp, startPrivateMcp } from '../helpers/privateServer';
import { golden } from './golden';

const named = (table: Record<string, string[]>) => async (host: string) => {
  if (!Object.hasOwn(table, host)) throw new Error('ENOTFOUND');
  return table[host];
};

/** What a check came to: the pinned addresses, or the refusal's code and params; and whom it asked about. */
async function check(raw: string, table: Record<string, string[]> = {}, answer = true, options: { allowLoopbackHttp?: boolean } = {}) {
  const asked: FoundServer[] = [];
  const permit: Permit = async (server) => {
    // Of a public one only its key is asked about (the test below).
    if (server.isPublic) return true;
    asked.push(server);
    return answer;
  };
  const outcome = await checkServer(raw, permit, { lookup: named(table), ...options }).then((s) => ({ addresses: [...s.addresses] }), (e) => {
    if (!(e instanceof ConnectorCallError)) throw e;
    return { code: e.code, params: e.params };
  });
  return { ...outcome, asked };
}

describe('where an MCP connector may connect (UA-801)', () => {
  it('lets a public server through and asks nobody', async () => {
    expect(await check('https://mcp.example.com/mcp', { 'mcp.example.com': ['93.184.216.34', '2606:4700::1111'] })).toEqual({ addresses: ['93.184.216.34', '2606:4700::1111'], asked: [] });
    expect(await check('https://93.184.216.34/mcp')).toEqual({ addresses: ['93.184.216.34'], asked: [] });
  });

  it("has the key's own question put before a public server is let through, with the exact origin; no leave, no address to connect to (UA-663)", async () => {
    const lookup = named({ 'mcp.example.com': ['93.184.216.34'], localhost: ['127.0.0.1'] });
    const asked: FoundServer[] = [];
    const leave = (answer: boolean): Permit => async (server) => {
      asked.push(server);
      return answer;
    };
    expect((await checkServer('https://mcp.example.com:8443/mcp?x=1', leave(true), { lookup })).addresses).toEqual(['93.184.216.34']);
    await expect(checkServer('https://mcp.example.com:8443/mcp', leave(false), { lookup })).rejects.toMatchObject({ code: 'CONNECTOR_KEY_NOT_ALLOWED', params: { address: 'https://mcp.example.com:8443' } });
    await expect(checkServer('http://localhost:9/mcp', leave(false), { lookup, allowLoopbackHttp: true })).rejects.toMatchObject({ code: 'CONNECTOR_KEY_NOT_ALLOWED', params: { address: 'http://localhost:9' } });
    expect(asked).toEqual([
      ...[1, 2].map(() => ({ origin: 'https://mcp.example.com:8443', addresses: ['93.184.216.34'], isPublic: true, viaProxy: false, internalName: false })),
      { origin: 'http://localhost:9', addresses: ['127.0.0.1'], isPublic: true, viaProxy: false, internalName: false },
    ]);
  });

  it.each([
    ['a home network', '192.168.1.20'], ['an office network', '10.2.3.4'], ['172.16/12', '172.31.255.255'], ['a VPN', '100.101.102.103'], ['unique-local IPv6', 'fd12:3456:789a::1'],
  ])('%s: reached only with leave, asked for with the exact origin', async (_name, address) => {
    const host = address.includes(':') ? `[${address}]` : address;
    const origin = `https://${host}:8443`;
    expect(await check(`${origin}/mcp?x=1`, {}, true)).toEqual({ addresses: [address], asked: [{ origin, addresses: [address], viaProxy: false, internalName: false }] });
    expect(await check(`${origin}/mcp`, {}, false)).toMatchObject({ code: 'CONNECTOR_ADDRESS_NOT_ALLOWED', params: { address: origin } });
    expect(await check('https://nas.example.com/mcp', { 'nas.example.com': [address] }, false)).toMatchObject({ code: 'CONNECTOR_ADDRESS_NOT_ALLOWED', params: { address: 'https://nas.example.com' } });
  });

  it.each([
    '127.0.0.1', '127.8.8.8', '[::1]', '0.0.0.0', '[::]', '169.254.169.254', '169.254.1.1', '[fe80::1]', '224.0.0.1', '[ff02::1]', '240.0.0.1', '255.255.255.255', '192.0.0.192', '192.0.2.1', '198.51.100.1',
    '100.100.100.200', '[fd00:ec2::254]', '[fd20:ce::254]', '[::ffff:192.168.1.20]', '[64:ff9b::c0a8:114]', '[2002:c0a8:114::1]', '[2001:db8::1]', '[fec0::1]',
  ])('%s is refused whatever the person would say, and they are not asked', async (host) => {
    expect(await check(`https://${host}/mcp`)).toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', asked: [] });
    const address = new URL(`https://${host}`).hostname.replace(/^\[|\]$/g, '');
    expect(await check('https://nas.example.com/mcp', { 'nas.example.com': [address] })).toEqual({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', params: { host: 'nas.example.com' }, asked: [] });
  });

  it('no address is both public and private, and nothing the engine calls public needs leave', () => {
    const addresses = golden<{ address: string; public: boolean }[]>('addresses.json');
    for (const { address } of addresses) expect([address, isPublicAddress(address) && isPrivateNetworkAddress(address)]).toEqual([address, false]);
    expect(addresses.filter((c) => isPrivateNetworkAddress(c.address)).length).toBeGreaterThan(10);
  });

  it('an internal name needs leave even where it leads to a public address too, and is refused where it leads to no private one', async () => {
    expect(await check('https://nas.local/mcp', { 'nas.local': ['192.168.1.20'] })).toEqual({ addresses: ['192.168.1.20'], asked: [{ origin: 'https://nas.local', addresses: ['192.168.1.20'], viaProxy: false, internalName: true }] });
    expect(await check('https://nas/mcp', { nas: ['93.184.216.34'] })).toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', asked: [] });
    expect(await check('https://my-mac.localhost/mcp', { 'my-mac.localhost': ['127.0.0.1'] })).toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', asked: [] });
  });

  it('a name with a private address among others needs leave, and only its private addresses are ever connected to', async () => {
    const bonjour = ['fe80::1c2b%en0', '::1', '127.0.0.1', '192.168.1.20', '2601:200::5', 'fd12::5'];
    expect(await check('https://nas.local/mcp', { 'nas.local': bonjour })).toEqual({ addresses: ['192.168.1.20', 'fd12::5'], asked: [{ origin: 'https://nas.local', addresses: ['192.168.1.20', 'fd12::5'], viaProxy: false, internalName: true }] });
    expect(await check('https://mixed.example.com/mcp', { 'mixed.example.com': ['93.184.216.34', '10.0.0.5'] }, false)).toMatchObject({ code: 'CONNECTOR_ADDRESS_NOT_ALLOWED' });
    expect(await check('https://mixed.example.com/mcp', { 'mixed.example.com': ['93.184.216.34', '127.0.0.1'] })).toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', asked: [] });
  });

  it("a proxy app's address for a name needs leave, says so, and is the only one used, whatever else came with it", async () => {
    for (const address of ['198.18.0.0', '198.18.0.5', '198.19.255.255']) {
      expect(await check('https://mcp.example.com/mcp', { 'mcp.example.com': [address] })).toEqual({ addresses: [address], asked: [{ origin: 'https://mcp.example.com', addresses: [address], viaProxy: true, internalName: false }] });
    }
    expect(await check('https://mcp.example.com/mcp', { 'mcp.example.com': ['198.18.0.5'] }, false)).toMatchObject({ code: 'CONNECTOR_ADDRESS_NOT_ALLOWED', params: { address: 'https://mcp.example.com' } });
    const mixed = ['198.18.0.5', '192.168.1.20', 'fd12::5', '127.0.0.1', '169.254.169.254', '2606:4700::1111'];
    expect(await check('https://nas.local/mcp', { 'nas.local': mixed })).toEqual({ addresses: ['198.18.0.5'], asked: [{ origin: 'https://nas.local', addresses: ['198.18.0.5'], viaProxy: true, internalName: true }] });
    // The neighbours of the block are public, and the block itself is nobody's address to type.
    expect(await check('https://mcp.example.com/mcp', { 'mcp.example.com': ['198.17.255.255', '198.20.0.0'] })).toMatchObject({ asked: [] });
    for (const host of ['198.18.0.5', '198.19.255.255', '[::ffff:198.18.0.5]']) expect(await check(`https://${host}/mcp`)).toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', asked: [] });
    // Without anyone to ask, as for an API connector, it stays refused.
    await expect(checkServer('https://api.example.com/v1', null, { lookup: async () => ['198.18.0.5'] })).rejects.toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC' });
  });

  it('https stays required, and the host that is checked is the one that is connected to', async () => {
    expect(await check('http://192.168.1.20/mcp')).toMatchObject({ code: 'UNSAFE_REQUEST_NOT_HTTPS', asked: [] });
    expect(await check('http://192.168.1.20/mcp', {}, true, { allowLoopbackHttp: true })).toMatchObject({ code: 'UNSAFE_REQUEST_NOT_HTTPS', asked: [] });
    expect(await check('https://nas.corp.example\\x.evil.example/mcp', { 'nas.corp.example': ['10.0.0.5'] }, false)).toMatchObject({ code: 'CONNECTOR_ADDRESS_NOT_ALLOWED', params: { address: 'https://nas.corp.example' } });
    expect(await check('https://0x7f.1/mcp')).toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', params: { host: '127.0.0.1' }, asked: [] });
    expect(await check('https://3232235796/mcp', {}, false)).toMatchObject({ params: { address: 'https://192.168.1.20' } });
  });

  it('on a network without IPv4, a public server reached through its translator (NAT64) is a public one, and nothing else is', async () => {
    expect(await check('https://mcp.example.com/mcp', { 'mcp.example.com': ['64:ff9b::5db8:d822', '64:ff9b::93.184.216.35'] })).toEqual({ addresses: ['64:ff9b::5db8:d822', '64:ff9b::93.184.216.35'], asked: [] });
    for (const inside of ['192.168.1.20', '10.0.0.5', '127.0.0.1', '169.254.169.254', '100.64.0.1', '198.18.0.5', '192.0.0.9', '224.0.0.1', '0.0.0.0']) {
      expect([inside, await check('https://mcp.example.com/mcp', { 'mcp.example.com': [`64:ff9b::${inside}`] })]).toEqual([inside, { code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', params: { host: 'mcp.example.com' }, asked: [] }]);
    }
    // The prefix a network picks for itself, and one public address beside a translated private one.
    expect(await check('https://mcp.example.com/mcp', { 'mcp.example.com': ['64:ff9b:1::5db8:d822'] })).toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC' });
    expect(await check('https://mcp.example.com/mcp', { 'mcp.example.com': ['93.184.216.34', '64:ff9b::a00:5'] })).toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC' });
    // API connectors keep the engine's list.
    expect(isPublicAddress('64:ff9b::5db8:d822')).toBe(false);
  });

  it("this Mac's loopback only with the tests' switch", async () => {
    expect(await check('http://127.0.0.1:9/mcp', {}, true, { allowLoopbackHttp: true })).toEqual({ addresses: ['127.0.0.1'], asked: [] });
    expect(await check('https://localhost/mcp', { localhost: ['::1', '127.0.0.1'] }, true, { allowLoopbackHttp: true })).toEqual({ addresses: ['::1', '127.0.0.1'], asked: [] });
    expect(await check('https://localhost/mcp', { localhost: ['::1', '127.0.0.1'] })).toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', asked: [] });
  });

  it('says a name nobody knows, or with no address', async () => {
    expect(await check('https://gone.example.com/mcp')).toMatchObject({ code: 'UNSAFE_REQUEST_HOST_UNRESOLVED', params: { host: 'gone.example.com' }, asked: [] });
    expect(await check('https://empty.example.com/mcp', { 'empty.example.com': [] })).toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NO_ADDRESSES', asked: [] });
  });
});

describe('a connection uses the checked addresses and nothing else (UA-801)', () => {
  let nas: PrivateMcp;
  afterEach(async () => nas?.close());
  const allow: Permit = async () => true;

  it('lists and calls over TLS checked against the name, every connection to the checked address, whatever DNS says after the check', async () => {
    nas = await startPrivateMcp({ token: 'k' });
    const server = await checkServer(nas.url, allow, nas.remote);
    nas.resolvesTo(['169.254.169.254']);
    const headers = { Authorization: 'Bearer k' };
    expect((await discoverTools(server, headers, nas.remote)).tools.map((t) => t.name)).toEqual(['echo', 'authorized', 'slow', 'fail']);
    const client = await connectRemote(server, headers, nas.remote);
    expect(await callRemoteTool(client, 'echo', { text: 'hello' })).toEqual({ text: 'hello', isError: false });
    await client.close();
    expect(nas.dialed.length).toBeGreaterThan(3);
    expect(new Set(nas.dialed)).toEqual(new Set([NAS_ADDRESS]));
    await expect(checkServer(nas.url, allow, nas.remote)).rejects.toMatchObject({ code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC' });
  });

  it('refuses a server whose certificate is not for the name', async () => {
    nas = await startPrivateMcp();
    const other = await checkServer(nas.url.replace('nas.home.arpa', 'other.home.arpa'), allow, { ...nas.remote, lookup: async () => [NAS_ADDRESS] });
    await expect(discoverTools(other, {}, nas.remote)).rejects.toThrow(/certificate|altnames/i);
    expect(nas.headers).toEqual([]);
  });

  it('follows a redirect on the same origin to the same address, and none to another', async () => {
    const elsewhere: string[] = [];
    const trap = http.createServer((req, res) => {
      elsewhere.push(req.url ?? '');
      res.end('{}');
    });
    await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
    try {
      let location = '/moved';
      nas = await startPrivateMcp({ intercept: (req, res) => {
        if (req.url !== '/mcp') return false;
        res.writeHead(307, { location }).end();
        return true;
      } });
      const server = await checkServer(nas.url, allow, nas.remote);
      expect((await discoverTools(server, {}, nas.remote)).serverName).toBe('fake-remote');
      expect(new Set(nas.dialed)).toEqual(new Set([NAS_ADDRESS]));
      location = `http://127.0.0.1:${(trap.address() as net.AddressInfo).port}/steal`;
      await expect(discoverTools(server, { Authorization: 'Bearer k' }, nas.remote)).rejects.toThrow();
      expect(elsewhere).toEqual([]);
    } finally {
      trap.closeAllConnections();
      trap.close();
    }
  });

  it('refuses any other origin outright, a port, a scheme or a sign-in in the address included', async () => {
    const server = { url: new URL('https://nas.home.arpa:8443/mcp'), addresses: [NAS_ADDRESS] } as unknown as CheckedServer;
    const fetch = pinnedFetch(server, { dial: () => { throw new Error('dialled'); } });
    for (const url of ['https://nas.home.arpa/mcp', 'http://nas.home.arpa:8443/mcp', 'https://evil.example:8443/mcp', 'https://me:pw@nas.home.arpa:8443/mcp']) {
      await expect(fetch(url)).rejects.toThrow('Not the server that was checked');
    }
  });

  it('stops when the caller aborts, and hands a bodyless answer over as one', async () => {
    const server = http.createServer((req, res) => (req.url === '/none' ? res.writeHead(204).end() : undefined));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = new URL(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/hang`);
      const fetch = pinnedFetch({ url, addresses: ['127.0.0.1'] });
      const none = await fetch(new URL('/none', url));
      expect([none.status, none.body]).toEqual([204, null]);
      const controller = new AbortController();
      const hanging = fetch(url, { signal: controller.signal });
      setTimeout(() => controller.abort(), 20);
      await expect(hanging).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('a status no response can have, or a broken one, is a failed request, never an error loose in the app', async () => {
    const replies = ['HTTP/1.1 999 Odd\r\ncontent-length: 0\r\n\r\n', 'HTTP/1.1 200 b\u0001d\r\ncontent-length: 0\r\n\r\n', 'nonsense\r\n\r\n'];
    for (const reply of replies) {
      const server = net.createServer((socket) => {
        socket.on('error', () => undefined);
        socket.once('data', () => socket.end(reply));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const url = new URL(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/x`);
        await expect(pinnedFetch({ url, addresses: ['127.0.0.1'] })(url)).rejects.toThrow();
      } finally {
        server.close();
      }
    }
  });

  it('gives a lookup only the checked addresses, of the kind it asks for', () => {
    const lookup = pinnedLookup(['192.168.1.20', 'fd12::5']);
    const ask = (options: object) => {
      const answered: unknown[] = [];
      lookup('nas.local', options as never, ((...args: unknown[]) => answered.push(...args)) as never);
      return answered;
    };
    expect(ask({ all: true })).toEqual([null, [{ address: '192.168.1.20', family: 4 }, { address: 'fd12::5', family: 6 }]]);
    expect(ask({})).toEqual([null, '192.168.1.20', 4]);
    expect(ask({ family: 6 })).toEqual([null, 'fd12::5', 6]);
    const none = pinnedLookup(['192.168.1.20']);
    const answered: unknown[] = [];
    none('nas.local', { family: 6 }, ((...args: unknown[]) => answered.push(...args)) as never);
    expect(answered[0]).toMatchObject({ code: 'ENOTFOUND' });
  });
});
