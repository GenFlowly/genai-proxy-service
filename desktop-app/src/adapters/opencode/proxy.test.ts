import http from 'http';
import net from 'net';
import { COMMAND_DOMAINS } from '../commandRules';
import { OPENCODE_DOMAINS } from './index';
import { hostAllowed, privateAddress, RunProxy, startProxy } from './proxy';

const ALLOWED = [...COMMAND_DOMAINS, ...OPENCODE_DOMAINS];

describe("the run's proxy: who it lets through", () => {
  it.each(['registry.npmjs.org', 'pypi.org', 'github.com', 'api.github.com', 'objects.githubusercontent.com', 'opencode.ai', 'models.opencode.ai', 'GitHub.com.'])('lets %s through', (host) => {
    expect(hostAllowed(host, ALLOWED)).toBe(true);
  });

  it.each(['example.com', 'evilgithub.com', 'github.com.evil.io', 'githubusercontent.com', 'api.opencode.ai', 'opentunnel.xyz', '127.0.0.1', '10.0.0.8', '[::1]', '::1', 'localhost', ''])('refuses %s', (host) => {
    expect(hostAllowed(host, ALLOWED)).toBe(false);
  });

  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '198.18.0.1', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])(
    'counts %s as this Mac or a private network', (address) => expect(privateAddress(address)).toBe(true));

  it.each(['140.82.112.3', '104.16.1.1', '172.32.0.1', '2606:4700::6810:84e5'])('counts %s as public', (address) => expect(privateAddress(address)).toBe(false));
});

describe("the run's proxy, for real", () => {
  let proxy: RunProxy;
  let upstream: net.Server;
  let upstreamPort: number;
  /** Every name the test resolves, and to what. */
  const addresses: Record<string, string[]> = { 'registry.npmjs.org': ['104.16.1.1'], 'github.com': ['140.82.112.3', '10.0.0.5'], 'models.opencode.ai': ['127.0.0.1'] };

  beforeAll(async () => {
    upstream = net.createServer((socket) => socket.end('upstream says hi'));
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamPort = (upstream.address() as net.AddressInfo).port;
    // Connections that would go to a public address go to the stand-in upstream instead.
    proxy = await startProxy(ALLOWED, {
      lookup: async (host) => addresses[host] ?? Promise.reject(new Error('no such host')),
      connect: (_address, onConnect) => net.connect(upstreamPort, '127.0.0.1', onConnect),
    });
  });
  afterAll(async () => {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
  });

  /** A CONNECT through the proxy: its status line, and what the far end said. */
  const tunnel = (target: string) => new Promise<{ status: string; body: string }>((resolve) => {
    const socket = net.connect(proxy.port, '127.0.0.1', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let text = '';
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('close', () => {
      const [head, ...rest] = text.split('\r\n\r\n');
      resolve({ status: head.split('\r\n')[0], body: rest.join('\r\n\r\n') });
    });
  });

  it('listens on this Mac only', () => {
    expect(proxy.url).toBe(`http://127.0.0.1:${proxy.port}`);
  });

  it('tunnels HTTPS to an allowed host', async () => {
    expect(await tunnel('registry.npmjs.org:443')).toEqual({ status: 'HTTP/1.1 200 Connection Established', body: 'upstream says hi' });
  });

  it.each([
    ['a host not on the list', 'example.com:443'],
    ['an allowed host on another port', 'registry.npmjs.org:22'],
    ['an address instead of a name', '127.0.0.1:443'],
    ['an allowed name that leads to this Mac', 'models.opencode.ai:443'],
    ['an allowed name with a private address among its addresses', 'github.com:443'],
    ['a name that does not resolve', 'pypi.org:443'],
    ['an IPv6 address', '[::1]:443'],
  ])('refuses %s', async (_label, target) => {
    expect((await tunnel(target)).status).toBe('HTTP/1.1 403 Forbidden');
    expect(proxy.refused).toContain(target);
  });

  it('refuses plain HTTP, even to an allowed host', async () => {
    const status = await new Promise<number>((resolve) => {
      http.get({ host: '127.0.0.1', port: proxy.port, path: 'http://registry.npmjs.org/', headers: { host: 'registry.npmjs.org' } }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
    });
    expect(status).toBe(403);
  });

  it('closes, ending its tunnels', async () => {
    const another = await startProxy(ALLOWED);
    await another.close();
    await expect(new Promise((resolve, reject) => net.connect(another.port, '127.0.0.1', () => resolve('connected')).on('error', reject))).rejects.toThrow(/ECONNREFUSED/);
  });
});
