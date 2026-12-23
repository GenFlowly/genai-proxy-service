import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FetchResponse, ModelDownloader, packageAddressAllowed, parseModelsFeed } from '../../src/search/download/modelDownloader';
import { makeZip } from '../search/fakeZip';

/*
 * Security probes of the model packages (UA-465, probe 7): a package the feed doesn't describe is
 * refused and deleted, nothing is written outside models/, and a download follows a redirect only
 * to https (or the feed's own origin).
 */

const FEED = 'https://api.example.test/api/v1/desktop/releases';
const sha = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');

const files = {
  'config.json': Buffer.from('{"model_type":"fake"}'),
  'onnx/model_quantized.onnx': Buffer.alloc(4096, 7),
};

type Reply = { status: number; headers?: Record<string, string>; body?: Buffer };

/** A fetch of the feed and the packages by address, every call recorded. */
function fakeFetch(replies: Record<string, Reply | ((url: string) => Reply)>) {
  const calls: string[] = [];
  const fetch = async (url: string): Promise<FetchResponse> => {
    calls.push(url);
    const found = replies[url] ?? replies[new URL(url).origin + new URL(url).pathname];
    const reply = typeof found === 'function' ? found(url) : found ?? { status: 404 };
    const headers = new Map(Object.entries(reply.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: reply.status,
      headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
      body: reply.body ? (async function* () { yield new Uint8Array(reply.body!); })() : null,
      text: async () => reply.body?.toString('utf8') ?? '',
    };
  };
  return { fetch, calls };
}

function entry(id: string, zip: Buffer, overrides: Record<string, unknown> = {}) {
  return {
    id, version: '1', name: id, dims: 4, maxTokens: 512, pooling: 'last', license: 'Apache-2.0', documentPrefix: '', queryPrefix: '',
    variants: { int8: 'onnx/model_quantized.onnx' },
    files: Object.entries(files).map(([name, data]) => ({ path: name, size: data.length, sha256: sha(data) })),
    bytes: zip.length, sha256: sha(zip), packageUrl: `/api/v1/desktop/releases/download?model=${id}`, ...overrides,
  };
}

const manifest = (id: string) => ({ id, dims: 4, maxTokens: 512, pooling: 'last', variants: { int8: 'onnx/model_quantized.onnx' }, files: Object.entries(files).map(([name, data]) => ({ path: name, size: data.length, sha256: sha(data) })) });
const goodZip = (id: string, extra: { path: string; data: Buffer }[] = []) => makeZip([
  ...Object.entries(files).map(([name, data]) => ({ path: name, data })),
  { path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest(id))) },
  ...extra,
]);

describe('model packages (probe 7)', () => {
  let dir: string;
  const log = jest.fn();
  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'models-probe-')), 'models');
    fs.mkdirSync(dir);
    log.mockClear();
  });
  afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

  function downloader(models: Record<string, unknown>[], packages: Record<string, Reply | ((url: string) => Reply)>) {
    const feed = { status: 200, body: Buffer.from(JSON.stringify({ currentRelease: '0.2.1', releases: [], models })) };
    const f = fakeFetch({ [FEED]: feed, ...packages });
    return { downloader: new ModelDownloader({ dir, feedUrl: FEED, log, fetch: f.fetch, freeBytes: () => 1e12 }), calls: f.calls };
  }
  const download = (id: string) => `https://api.example.test/api/v1/desktop/releases/download?model=${id}`;

  it('a package whose sha256 or size is not the feed\'s is refused and deleted, partial folder and all', async () => {
    const zip = goodZip('m');
    const wrongSum = downloader([entry('m', zip, { sha256: '0'.repeat(64) })], { [download('m')]: { status: 200, body: zip } });
    await expect(wrongSum.downloader.download('m')).rejects.toMatchObject({ code: 'MODEL_PACKAGE_CORRUPT' });
    const wrongFile = downloader([entry('n', zip, { files: [{ path: 'config.json', size: files['config.json'].length, sha256: '1'.repeat(64) }] })], { [download('n')]: { status: 200, body: zip } });
    await expect(wrongFile.downloader.download('n')).rejects.toMatchObject({ code: 'MODEL_PACKAGE_CORRUPT' });
    const wrongSize = downloader([entry('o', zip, { bytes: zip.length - 1 })], { [download('o')]: { status: 200, body: zip } });
    await expect(wrongSize.downloader.download('o')).rejects.toMatchObject({ code: 'MODEL_PACKAGE_CORRUPT' });
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(wrongSum.downloader.installed('m')).toBeNull();
    expect(log.mock.calls.every(([, fields]) => !JSON.stringify(fields ?? {}).includes('https://'))).toBe(true);
  });

  it('nothing is written outside models/: an id, a feed path or a zip entry that leaves the folder is refused or ignored', async () => {
    const zip = goodZip('safe', [{ path: '../escaped.txt', data: Buffer.from('escaped') }, { path: '/tmp/absolute.txt', data: Buffer.from('absolute') }, { path: 'onnx/../../up.txt', data: Buffer.from('up') }]);
    const t = downloader([entry('safe', zip), entry('../escape', zip), entry('bad-path', zip, { files: [{ path: '../x', size: 1, sha256: '0'.repeat(64) }] })], { [download('safe')]: { status: 200, body: zip } });
    expect((await t.downloader.available()).map((m) => m.id)).toEqual(['safe']);
    await expect(t.downloader.download('../escape')).rejects.toMatchObject({ code: 'MODEL_UNKNOWN' });
    await expect(t.downloader.download('..')).rejects.toMatchObject({ code: 'MODEL_UNKNOWN' });
    await expect(t.downloader.remove('../escape')).rejects.toMatchObject({ code: 'MODEL_UNKNOWN' });
    const installed = await t.downloader.download('safe');
    expect(installed.id).toBe('safe');
    expect(fs.readdirSync(dir)).toEqual(['safe']);
    expect(fs.readdirSync(path.join(dir, 'safe')).sort()).toEqual(['config.json', 'manifest.json', 'onnx']);
    expect(fs.readdirSync(path.dirname(dir))).toEqual(['models']);
    expect(fs.existsSync('/tmp/absolute.txt')).toBe(false);
    for (const file of ['config.json', 'manifest.json', path.join('onnx', 'model_quantized.onnx')]) expect(fs.statSync(path.join(dir, 'safe', file)).mode & 0o777).toBe(0o600);
  });

  it('follows a redirect to https, never to plain http elsewhere, and gives up on a loop', async () => {
    const zip = goodZip('cdn');
    const t = downloader([entry('cdn', zip), entry('leak', zip), entry('loop', zip)], {
      [download('cdn')]: { status: 302, headers: { Location: 'https://cdn.example.test/signed/cdn/package.zip?sig=abc' } },
      'https://cdn.example.test/signed/cdn/package.zip': { status: 200, body: zip },
      [download('leak')]: { status: 302, headers: { Location: 'http://evil.example.test/package.zip' } },
      'http://evil.example.test/package.zip': { status: 200, body: zip },
      [download('loop')]: { status: 307, headers: { Location: download('loop') } },
    });
    expect((await t.downloader.download('cdn')).id).toBe('cdn');
    expect(t.calls.filter((url) => url.startsWith('https://cdn.example.test'))).toHaveLength(1);

    await expect(t.downloader.download('leak')).rejects.toMatchObject({ code: 'MODEL_DOWNLOAD_FAILED', message: expect.stringContaining('off https') });
    expect(t.calls.some((url) => url.startsWith('http://evil'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'leak'))).toBe(false);

    await expect(t.downloader.download('loop')).rejects.toMatchObject({ code: 'MODEL_DOWNLOAD_FAILED', message: expect.stringContaining('too many') });
    expect(t.calls.filter((url) => url === download('loop')).length).toBeLessThanOrEqual(7);
  });

  it("a feed entry whose package is on plain http elsewhere is not offered at all; the feed's own origin and https are", () => {
    const zip = goodZip('x');
    const parsed = parseModelsFeed({ models: [
      entry('relative', zip),
      entry('https', zip, { packageUrl: 'https://cdn.example.test/p.zip' }),
      entry('http', zip, { packageUrl: 'http://cdn.example.test/p.zip' }),
      entry('file', zip, { packageUrl: 'file:///etc/passwd' }),
    ] }, FEED).map((m) => m.id);
    expect(parsed).toEqual(['relative', 'https']);
    const localFeed = 'http://127.0.0.1:8083/api/v1/desktop/releases';
    expect(parseModelsFeed({ models: [entry('local', zip)] }, localFeed).map((m) => m.packageUrl)).toEqual(['http://127.0.0.1:8083/api/v1/desktop/releases/download?model=local']);
    expect(packageAddressAllowed(new URL('http://127.0.0.1:8083/x'), localFeed)).toBe(true);
    expect(packageAddressAllowed(new URL('http://127.0.0.1:9999/x'), localFeed)).toBe(false);
    expect(packageAddressAllowed(new URL('https://anywhere.example.test/x'), localFeed)).toBe(true);
  });
});
