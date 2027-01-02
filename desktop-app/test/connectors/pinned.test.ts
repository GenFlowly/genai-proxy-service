import http from 'http';
import https from 'https';
import net from 'net';
import zlib from 'zlib';
import { pinnedFetch, type PinnedOptions } from '../../src/connectors/pinned';
import { certificateFor } from '../helpers/privateServer';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

/** A server on this Mac's loopback, its open connections counted; closed after each test. */
async function serve(handle: Handler, tls?: { key: string; cert: string }) {
  const read: http.RequestListener = (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => handle(req, res, body));
  };
  const server = tls ? https.createServer(tls, read) : http.createServer(read);
  const seen = { made: 0, open: 0 };
  server.on(tls ? 'secureConnection' : 'connection', (socket: net.Socket) => {
    seen.made++;
    seen.open++;
    socket.on('close', () => { seen.open--; });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const port = (server.address() as net.AddressInfo).port;
  return { seen, port, url: new URL(`http://127.0.0.1:${port}/mcp`) };
}
const servers: (http.Server | https.Server)[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await pause(10);
  expect(check()).toBe(true);
};
const fetchFrom = (url: URL, options: PinnedOptions = {}) => pinnedFetch({ url, addresses: ['127.0.0.1'] }, options);

describe('a server that stalls holds nothing up (UA-801)', () => {
  it('is given up when its answer has not begun in time, and its connection ends', async () => {
    const { url, seen } = await serve(() => undefined);
    await expect(fetchFrom(url, { answerWithinMs: 100 })(url)).rejects.toThrow('timed out');
    await until(() => seen.open === 0);
  });

  it('an event stream that began may be silent for as long as it likes', async () => {
    const { url } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      setTimeout(() => res.end('data: late\n\n'), 400);
    });
    const answer = await fetchFrom(url, { answerWithinMs: 100 })(url);
    expect(await answer.text()).toBe('data: late\n\n');
  });

  it('that changes the protocol is refused', async () => {
    const server = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = new URL(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`);
      await expect(fetchFrom(url)(url)).rejects.toThrow('changed the protocol');
    } finally {
      server.close();
    }
  });

});

describe('each request has a connection of its own (UA-801)', () => {
  it('opened to the address checked for it, never one left open by another check', async () => {
    const tls = certificateFor('nas.example.com');
    const { port, seen } = await serve((_req, res) => res.end('ok'), tls);
    const url = new URL(`https://nas.example.com:${port}/x`);
    const dialed: string[] = [];
    const dial = (address: string) => {
      dialed.push(address);
      return '127.0.0.1';
    };
    const get = async (address: string) => (await pinnedFetch({ url, addresses: [address] }, { ca: tls.cert, dial })(url)).text();
    expect([await get('192.168.1.20'), await get('192.168.1.20'), await get('93.184.216.34')]).toEqual(['ok', 'ok', 'ok']);
    expect(dialed).toEqual(['192.168.1.20', '192.168.1.20', '93.184.216.34']);
    expect(seen.made).toBe(3);
  });
});

describe('what is sent and what is read (UA-801)', () => {
  it('says which app asks, asks for nothing compressed, and gives a body its length whatever the method', async () => {
    const got: http.IncomingHttpHeaders[] = [];
    const bodies: string[] = [];
    const { url } = await serve((req, res, body) => {
      got.push(req.headers);
      bodies.push(body);
      res.end();
    });
    await fetchFrom(url)(url);
    await fetchFrom(url, { userAgent: 'UnbiaseCode/1.2.3' })(url, { method: 'DELETE', body: '{"id":"é"}', headers: { Accept: 'application/json', 'Accept-Encoding': 'gzip' } });
    await fetchFrom(url)(url, { headers: { 'User-Agent': 'mine' } });
    expect(got.map((h) => [h['user-agent'], h.accept, h['accept-encoding'], h['content-length']])).toEqual([
      ['UnbiaseCode', '*/*', 'identity', undefined], ['UnbiaseCode/1.2.3', 'application/json', 'identity', '11'], ['mine', '*/*', 'identity', undefined],
    ]);
    expect(bodies).toEqual(['', '{"id":"é"}', '']);
  });

  it.each([['gzip', zlib.gzipSync], ['deflate', zlib.deflateSync], ['br', zlib.brotliCompressSync], ['gzip, br', (b: Buffer) => zlib.brotliCompressSync(zlib.gzipSync(b))]] as const)('reads an answer compressed all the same (%s)', async (coding, compress) => {
    const { url } = await serve((_req, res) => {
      res.writeHead(200, { 'content-encoding': coding, 'content-type': 'application/json' });
      res.end(compress(Buffer.from('{"ok":"é"}')));
    });
    const answer = await fetchFrom(url)(url);
    expect(await answer.json()).toEqual({ ok: 'é' });
    expect([answer.headers.get('content-encoding'), answer.headers.get('content-length')]).toEqual([null, null]);
  });

  it('refuses a coding it does not know, and an answer that is not what its coding says', async () => {
    const { url } = await serve((req, res) => {
      res.writeHead(200, { 'content-encoding': req.url === '/odd' ? 'constructor' : 'gzip' });
      res.end('plain text');
    });
    await expect(fetchFrom(url)(new URL('/odd', url))).rejects.toThrow("can't be read");
    await expect(fetchFrom(url)(url).then((answer) => answer.text())).rejects.toThrow();
  });

  it('hands over a compressed event as it comes', async () => {
    const { url } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
      const gzip = zlib.createGzip();
      gzip.pipe(res);
      gzip.write('data: now\n\n');
      gzip.flush();
    });
    const reader = (await fetchFrom(url)(url)).body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('data: now\n\n');
    await reader.cancel();
  });

  it('ends an answer past the limit, counted once decoded, and closes its connection', async () => {
    const { url, seen } = await serve((req, res) => {
      if (req.url === '/bomb') {
        res.writeHead(200, { 'content-encoding': 'gzip' });
        res.end(zlib.gzipSync(Buffer.alloc(5_000_000)));
        return;
      }
      const more = () => { while (res.write('x'.repeat(10_000)) && !res.destroyed); };
      res.on('drain', more);
      more();
    });
    const fetch = fetchFrom(url, { maxBytes: 100_000 });
    await expect(fetch(url).then((answer) => answer.text())).rejects.toThrow('more than is read');
    await expect(fetch(new URL('/bomb', url)).then((answer) => answer.text())).rejects.toThrow('more than is read');
    await until(() => seen.open === 0);
  });

  it('of an event stream, each event has the limit, not the stream', async () => {
    const { url } = await serve((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      if (req.url === '/one') return void res.end(`data: ${'x'.repeat(2_000)}\n\n`);
      const end = { '/cr': '\r\r', '/crlf': '\r\n\r\n' }[req.url!] ?? '\n\n';
      let n = 0;
      const next = () => {
        if (n++ === 20) return void res.end();
        // The end of an event may come in two parts.
        const event = `data: ${'x'.repeat(500)}${end}`;
        res.write(event.slice(0, -1), () => res.write(event.slice(-1), next));
      };
      next();
    });
    const fetch = fetchFrom(url, { maxBytes: 1_000 });
    for (const path of ['/lf', '/cr', '/crlf']) expect((await (await fetch(new URL(path, url))).text()).length).toBeGreaterThan(10_000);
    await expect(fetch(new URL('/one', url)).then((answer) => answer.text())).rejects.toThrow('more than is read');
  });

  it('an event stream that is an error has the limit as a whole, and one that never ends is cut off', async () => {
    const { url, seen } = await serve((req, res) => {
      res.writeHead(Number(req.url!.slice(1)), { 'content-type': 'text/event-stream' });
      const more = () => { while (!res.destroyed && res.write(`data: ${'x'.repeat(500)}\n\n`)); };
      res.on('drain', more);
      more();
    });
    const fetch = fetchFrom(url, { maxBytes: 100_000 });
    for (const status of [302, 400, 500]) await expect(fetch(new URL(`/${status}`, url)).then((answer) => answer.text())).rejects.toThrow('more than is read');
    await until(() => seen.open === 0);
    const reader = (await fetch(new URL('/200', url))).body!.getReader();
    let read = 0;
    while (read < 300_000) read += (await reader.read()).value!.length;
    await reader.cancel();
  });

  it.each(['gzip', 'x-gzip', 'deflate', 'br', 'gzip, br'])('an empty answer that says it is compressed (%s) is empty, whatever its status and its length say', async (coding) => {
    const { url } = await serve((req, res) => {
      const [status, length] = req.url!.slice(1).split('/');
      res.writeHead(Number(status), { 'content-encoding': coding, ...(length && { 'content-length': length }) });
      // Sent now: without a length it goes as a body in chunks, of which there are none.
      res.flushHeaders();
      res.end();
    });
    for (const path of ['/202', '/202/0', '/204', '/200', '/200/0', '/500']) {
      const answer = await fetchFrom(url, { maxBytes: 1_000 })(new URL(path, url));
      expect([path, answer.status, await answer.text()]).toEqual([path, Number(path.slice(1, 4)), '']);
    }
  });

  it('an empty answer in a coding it does not know is empty too', async () => {
    const { url } = await serve((req, res) => res.writeHead(Number(req.url!.slice(1)), { 'content-encoding': 'zstd', ...(req.url !== '/204' && { 'content-length': '0' }) }).end());
    for (const status of [202, 204]) expect((await fetchFrom(url)(new URL(`/${status}`, url))).status).toBe(status);
  });

});
