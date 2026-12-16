import dns from 'dns';
import http from 'http';
import net from 'net';

/**
 * The only way out of OpenCode's sandbox to the network (UA-215): an HTTPS proxy on this Mac, one
 * per run. OpenCode reaches its model through it, and its commands their registries and GitHub;
 * the sandbox lets OpenCode connect to nothing else. It tunnels HTTPS (CONNECT, port 443) to the
 * allowed hosts only: by name, never an address, and never to a name that leads to this Mac or a
 * private network. Anything else, plain HTTP included, gets 403.
 */
export interface RunProxy {
  /** Where it listens, on 127.0.0.1. */
  port: number;
  url: string;
  /** Hosts it refused, for the run's log. */
  refused: string[];
  close(): Promise<void>;
}

/** Whether a host name is one of the allowed: exactly, or under a "*." entry. */
export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  if (!name || net.isIP(name.replace(/^\[|\]$/g, ''))) return false;
  return allowed.some((entry) => (entry.startsWith('*.') ? name.endsWith(entry.slice(1)) && name.length > entry.length - 1 : name === entry));
}

/** Addresses no proxied connection may go to: this Mac, private and link-local networks, and the like. */
export function privateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const v6 = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (mapped) return privateAddress(mapped[1]);
  return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || /^ff/.test(v6);
}

export interface ProxyOptions {
  /** Every address a name has: the system's lookup, or a test's. */
  lookup?: (host: string) => Promise<string[]>;
  /** How it connects on: to the host's port 443, or where a test says. */
  connect?: (address: string, onConnect: () => void) => net.Socket;
}

const systemLookup = async (host: string) => (await dns.promises.lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);
const connectTls = (address: string, onConnect: () => void) => net.connect(443, address, onConnect);

export function startProxy(allowed: readonly string[], options: ProxyOptions = {}): Promise<RunProxy> {
  const { lookup = systemLookup, connect = connectTls } = options;
  const refused: string[] = [];
  const sockets = new Set<net.Socket>();
  const refuse = (what: string) => {
    if (refused.length < 200) refused.push(what);
  };
  const server = http.createServer((request, response) => {
    refuse(`${request.method} ${String(request.url).slice(0, 200)}`);
    response.writeHead(403, { 'content-type': 'text/plain', connection: 'close' }).end('Unbiase Code: only HTTPS to package registries, GitHub and the model service.\n');
  });
  server.on('connect', (request: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => client.destroy());
    const target = /^([^:\s]+):(\d+)$/.exec(String(request.url));
    const host = target?.[1] ?? '';
    const deny = () => {
      refuse(String(request.url).slice(0, 200));
      client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    };
    if (!target || Number(target[2]) !== 443 || !hostAllowed(host, allowed)) return deny();
    lookup(host).then((addresses) => {
      const address = addresses.find((entry) => !privateAddress(entry));
      if (!address || addresses.some(privateAddress)) return deny();
      const upstream = connect(address, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.add(upstream);
      upstream.on('close', () => { sockets.delete(upstream); client.destroy(); });
      upstream.on('error', () => client.destroy());
      client.on('close', () => upstream.destroy());
    }, deny);
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        refused,
        close: () => new Promise<void>((done) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}
