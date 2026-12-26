import { createHash } from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { contentLength, DigestMismatch, downloadFile, LocalUpdateFiles, UpdateServer } from './updateFiles';

/** A server of the test's own: each path answers as told, a piece at a time. */
async function serve(routes: Record<string, { status?: number; pieces: Buffer[]; length?: number | false }>): Promise<{ url: string; hits: string[]; close(): Promise<void> }> {
  const hits: string[] = [];
  const server = http.createServer(async (req, res) => {
    hits.push(req.url ?? '');
    const route = routes[req.url ?? ''];
    if (!route) {
      res.writeHead(404);
      res.end();
      return;
    }
    const total = route.pieces.reduce((sum, p) => sum + p.length, 0);
    const headers: Record<string, string | number> = {};
    if (route.length !== false) headers['content-length'] = route.length ?? total;
    res.writeHead(route.status ?? 200, headers);
    for (const piece of route.pieces) {
      res.write(piece);
      await new Promise((r) => setTimeout(r, 5));
    }
    if (route.length !== undefined && route.length !== false && route.length > total) res.destroy();
    else res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

const piece = (byte: number, size = 1000) => Buffer.alloc(size, byte);
const sha256 = (...pieces: Buffer[]) => createHash('sha256').update(Buffer.concat(pieces)).digest('hex');
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-updates-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('contentLength', () => {
  it('reads a whole number of bytes and nothing else', () => {
    const headers = (value: string | null) => ({ get: () => value });
    expect(contentLength(headers('1234'))).toBe(1234);
    for (const bad of [null, '', '0', '-5', '12.5', 'many']) expect(contentLength(headers(bad))).toBeNull();
  });
});

describe('downloadFile', () => {
  it('writes the bytes to the file, reporting each piece against the whole', async () => {
    const server = await serve({ '/a.zip': { pieces: [piece(1), piece(2), piece(3)] } });
    const file = path.join(dir, 'nested', 'a.zip');
    const reports: [number, number | null][] = [];
    try {
      await downloadFile(`${server.url}/a.zip`, file, (received, total) => reports.push([received, total]), { fetch });
    } finally {
      await server.close();
    }
    expect(fs.readFileSync(file)).toEqual(Buffer.concat([piece(1), piece(2), piece(3)]));
    expect(reports[0]).toEqual([0, 3000]);
    expect(reports.at(-1)).toEqual([3000, 3000]);
    for (let i = 1; i < reports.length; i++) expect(reports[i][0]).toBeGreaterThan(reports[i - 1][0]);
  });

  it('reports no whole when the server names none', async () => {
    const server = await serve({ '/a.zip': { pieces: [piece(1)], length: false } });
    const reports: [number, number | null][] = [];
    try {
      await downloadFile(`${server.url}/a.zip`, path.join(dir, 'a.zip'), (received, total) => reports.push([received, total]), { fetch });
    } finally {
      await server.close();
    }
    expect(reports[0]).toEqual([0, null]);
    expect(reports.at(-1)).toEqual([1000, null]);
  });

  it.each([
    ['answers anything but 200', { '/a.zip': { status: 403, pieces: [Buffer.from('denied')] } }, 'The download answered 403'],
    ['is not there', {}, 'The download answered 404'],
    ['sends fewer bytes than it said', { '/a.zip': { pieces: [piece(1)], length: 5000 } }, /stopped at 1000 of 5000 bytes|aborted|terminated/],
  ])('a download whose server %s is an error, and leaves no file', async (_label, routes, message) => {
    const server = await serve(routes as Parameters<typeof serve>[0]);
    const file = path.join(dir, 'a.zip');
    try {
      await expect(downloadFile(`${server.url}/a.zip`, file, () => undefined, { fetch })).rejects.toThrow(message);
    } finally {
      await server.close();
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a body longer than the server said is an error, and leaves no file', async () => {
    // Node's own client stops at Content-Length, so the long body comes from a stand-in for fetch.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(piece(1));
        controller.enqueue(piece(2));
        controller.close();
      },
    });
    const fetchImpl = async () => ({ status: 200, headers: { get: (name: string) => (name === 'content-length' ? '1500' : null) }, body });
    const file = path.join(dir, 'a.zip');
    await expect(downloadFile('https://example.invalid/a.zip', file, () => undefined, { fetch: fetchImpl })).rejects.toThrow('The download is longer than its 1500 bytes');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('gives up when told to', async () => {
    const server = await serve({ '/a.zip': { pieces: Array.from({ length: 50 }, () => piece(1)) } });
    const file = path.join(dir, 'a.zip');
    const controller = new AbortController();
    try {
      const download = downloadFile(`${server.url}/a.zip`, file, (received) => { if (received >= 2000) controller.abort(); }, { fetch, signal: controller.signal });
      await expect(download).rejects.toThrow();
    } finally {
      await server.close();
    }
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('UpdateServer', () => {
  const log = jest.fn();
  let server: UpdateServer;

  beforeEach(() => {
    server = new UpdateServer(log);
  });

  afterEach(() => server.close());

  it("serves Squirrel's feed on 127.0.0.1 under a path of its own, pointing at the downloaded zip", async () => {
    const file = path.join(dir, 'Unbiase Code 0.2.0.zip');
    fs.writeFileSync(file, piece(7, 4096));
    const feedUrl = await server.offer({ version: '0.2.0', notes: 'Faster runs.', file });
    expect(feedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/feed\.json$/);
    const feed = await (await fetch(feedUrl)).json() as { currentRelease: string; releases: { version: string; updateTo: Record<string, string> }[] };
    expect(feed.currentRelease).toBe('0.2.0');
    expect(feed.releases).toHaveLength(1);
    expect(feed.releases[0].version).toBe('0.2.0');
    expect(feed.releases[0].updateTo).toMatchObject({ version: '0.2.0', name: 'Unbiase Code 0.2.0', notes: 'Faster runs.', url: feedUrl.replace('feed.json', 'update.zip') });
    expect(feed.releases[0].updateTo.pub_date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const zip = await fetch(feed.releases[0].updateTo.url);
    expect(zip.status).toBe(200);
    expect(zip.headers.get('content-type')).toBe('application/zip');
    expect(zip.headers.get('content-length')).toBe('4096');
    expect(Buffer.from(await zip.arrayBuffer())).toEqual(piece(7, 4096));
  });

  it('answers 404 to any other path, any other method, and once the offer is withdrawn', async () => {
    const file = path.join(dir, 'a.zip');
    fs.writeFileSync(file, piece(1));
    const feedUrl = await server.offer({ version: '0.2.0', notes: '', file });
    const base = feedUrl.replace(/\/[0-9a-f]{32}\/feed\.json$/, '');
    expect((await fetch(`${base}/feed.json`)).status).toBe(404);
    expect((await fetch(`${base}/${'0'.repeat(32)}/feed.json`)).status).toBe(404);
    expect((await fetch(feedUrl.replace('feed.json', 'other.zip'))).status).toBe(404);
    expect((await fetch(feedUrl.replace('feed.json', '..%2Ffeed.json'))).status).toBe(404);
    expect((await fetch(feedUrl, { method: 'POST' })).status).toBe(404);
    expect((await fetch(feedUrl)).status).toBe(200);
    server.withdraw();
    expect((await fetch(feedUrl)).status).toBe(404);
    expect((await fetch(feedUrl.replace('feed.json', 'update.zip'))).status).toBe(404);
  });

  it('keeps one port across offers, so Squirrel is given the feed once', async () => {
    const file = path.join(dir, 'a.zip');
    fs.writeFileSync(file, piece(1));
    const first = await server.offer({ version: '0.2.0', notes: '', file });
    const second = await server.offer({ version: '0.2.1', notes: '', file });
    expect(second).toBe(first);
    expect(((await (await fetch(first)).json()) as { currentRelease: string }).currentRelease).toBe('0.2.1');
  });

  it('a zip that has gone is a 404, not a crash', async () => {
    const feedUrl = await server.offer({ version: '0.2.0', notes: '', file: path.join(dir, 'missing.zip') });
    expect((await fetch(feedUrl.replace('feed.json', 'update.zip'))).status).toBe(404);
  });
});

describe('LocalUpdateFiles', () => {
  it('downloads into its folder, serves what it downloaded, and deletes the folder on discard', async () => {
    const remote = await serve({ '/r.zip': { pieces: [piece(1), piece(2)] } });
    const log = jest.fn();
    const files = new LocalUpdateFiles({ dir: path.join(dir, 'updates'), fetch, log });
    try {
      const reports: number[] = [];
      const file = await files.download(`${remote.url}/r.zip`, '0.2.0', (received) => reports.push(received), sha256(piece(1), piece(2)));
      expect(file).toBe(path.join(dir, 'updates', 'Unbiase Code 0.2.0.zip'));
      expect(fs.statSync(file).size).toBe(2000);
      expect(reports.at(-1)).toBe(2000);
      const feedUrl = await files.offer({ version: '0.2.0', notes: '', file });
      expect((await fetch(feedUrl.replace('feed.json', 'update.zip'))).status).toBe(200);
      await files.discard();
      expect(fs.existsSync(path.join(dir, 'updates'))).toBe(false);
      expect((await fetch(feedUrl)).status).toBe(404);
      // A download after a discard starts clean, in the same folder.
      const again = await files.download(`${remote.url}/r.zip`, '0.2.1', () => undefined, sha256(piece(1), piece(2)).toUpperCase());
      expect(fs.readdirSync(path.join(dir, 'updates'))).toEqual(['Unbiase Code 0.2.1.zip']);
      expect(fs.statSync(again).size).toBe(2000);
    } finally {
      await files.close();
      await remote.close();
    }
  });

  it('a new download clears what an earlier one left', async () => {
    const remote = await serve({ '/r.zip': { pieces: [piece(1)] } });
    const files = new LocalUpdateFiles({ dir: path.join(dir, 'updates'), fetch, log: jest.fn() });
    try {
      fs.mkdirSync(path.join(dir, 'updates'));
      fs.writeFileSync(path.join(dir, 'updates', 'Unbiase Code 0.1.9.zip'), 'old');
      await files.download(`${remote.url}/r.zip`, '0.2.0', () => undefined, sha256(piece(1)));
      expect(fs.readdirSync(path.join(dir, 'updates'))).toEqual(['Unbiase Code 0.2.0.zip']);
    } finally {
      await files.close();
      await remote.close();
    }
  });
});

describe("the update zip's SHA-256 (UA-711)", () => {
  it('a zip whose bytes don\'t hash to the feed\'s SHA-256 is refused and leaves no file', async () => {
    const remote = await serve({ '/r.zip': { pieces: [piece(1), piece(2)] } });
    const files = new LocalUpdateFiles({ dir: path.join(dir, 'updates'), fetch, log: jest.fn() });
    try {
      await expect(files.download(`${remote.url}/r.zip`, '0.2.0', () => undefined, sha256(piece(1), piece(3)))).rejects.toBeInstanceOf(DigestMismatch);
      expect(fs.readdirSync(path.join(dir, 'updates'))).toEqual([]);
      await expect(downloadFile(`${remote.url}/r.zip`, path.join(dir, 'x.zip'), () => undefined, { fetch, sha256: '0'.repeat(64) })).rejects.toThrow("doesn't match");
      expect(fs.existsSync(path.join(dir, 'x.zip'))).toBe(false);
      await downloadFile(`${remote.url}/r.zip`, path.join(dir, 'y.zip'), () => undefined, { fetch, sha256: sha256(piece(1), piece(2)) });
      expect(fs.statSync(path.join(dir, 'y.zip')).size).toBe(2000);
    } finally {
      await files.close();
      await remote.close();
    }
  });
});
