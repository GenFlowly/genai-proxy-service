import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { ChunkIndex } from '../../src/search/chunks';
import { manifestOf, ModelDownloadError, ModelDownloader, ModelDownloadState, ModelPackage, parseModelsFeed } from '../../src/search/download/modelDownloader';
import { extractEntry, listZip, safeEntryPath } from '../../src/search/download/zip';
import { ModelRegistry } from '../../src/search/embedding/registry';
import { makeZip } from './fakeZip';

const sha = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');

/** The files of a small fake model package: a tokenizer, a config and int8 weights, as the Qwen3 package has them. */
function fakeFiles(weightsBytes = 20_000) {
  const weights = crypto.createHash('sha512').update('weights').digest();
  return {
    'config.json': Buffer.from(JSON.stringify({ model_type: 'fake', hidden_size: 4 })),
    'tokenizer.json': Buffer.from(JSON.stringify({ version: '1.0', model: { type: 'WordPiece' } })),
    'onnx/model_quantized.onnx': Buffer.concat(Array.from({ length: Math.ceil(weightsBytes / weights.length) }, () => weights)).subarray(0, weightsBytes),
  };
}

/**
 * The release feed and the releases bucket in one: the feed's `models`, each package behind a
 * download route that redirects to the "presigned" file, which honours Range requests. Every
 * request is recorded.
 */
class FakeFeed {
  readonly requests: { url: string; range: string | null }[] = [];
  readonly packages = new Map<string, Buffer>();
  models: Record<string, unknown>[] = [];
  private server!: http.Server;
  url = '';
  /** Ends the response after this many bytes of a package, once; null sends it whole. */
  cutAfter: number | null = null;
  /** Answers a Range request with the whole file (200), as a server without ranges would. */
  ignoreRanges = false;

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      this.requests.push({ url: url.pathname + url.search, range: req.headers.range ?? null });
      if (url.pathname === '/api/v1/desktop/releases') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ currentRelease: '0.2.1', releases: [], models: this.models }));
        return;
      }
      if (url.pathname === '/api/v1/desktop/releases/download') {
        const id = url.searchParams.get('model') ?? '';
        res.statusCode = this.packages.has(id) ? 302 : 404;
        if (this.packages.has(id)) res.setHeader('location', `/signed/${id}/package.zip?sig=abc`);
        res.end();
        return;
      }
      const signed = /^\/signed\/([^/]+)\/package\.zip$/.exec(url.pathname);
      const body = signed ? this.packages.get(signed[1]) : undefined;
      if (!body) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const range = this.ignoreRanges ? null : /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
      let start = 0;
      if (range) {
        start = Number(range[1]);
        if (start >= body.length) {
          res.statusCode = 416;
          res.end();
          return;
        }
        res.statusCode = 206;
        res.setHeader('content-range', `bytes ${start}-${body.length - 1}/${body.length}`);
      }
      const chunk = body.subarray(start);
      if (this.cutAfter !== null) {
        const cut = Math.min(this.cutAfter, chunk.length);
        this.cutAfter = null;
        res.setHeader('content-length', String(chunk.length));
        res.write(chunk.subarray(0, cut));
        setTimeout(() => res.destroy(), 20);
        return;
      }
      res.end(chunk);
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  get feedUrl(): string {
    return `${this.url}/api/v1/desktop/releases`;
  }

  /** Publishes a model: its zip and its feed entry, with the package behind the download route. */
  publish(id: string, files: Record<string, Buffer>, overrides: Record<string, unknown> = {}, zipOverride?: Buffer): Record<string, unknown> {
    const entries = Object.entries(files).map(([name, data]) => ({ path: name, data, deflate: name.endsWith('.json') }));
    const manifest = { id, dims: 4, maxTokens: 512, pooling: 'last', variants: { int8: 'onnx/model_quantized.onnx' }, files: Object.entries(files).map(([name, data]) => ({ path: name, size: data.length, sha256: sha(data) })) };
    const zip = zipOverride ?? makeZip([...entries, { path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }]);
    this.packages.set(id, zip);
    const entry = {
      id, version: '1', name: `Fake ${id}`, dims: 4, maxTokens: 512, pooling: 'last', license: 'Apache-2.0', documentPrefix: '', queryPrefix: 'Instruct: find\nQuery:',
      variants: { int8: 'onnx/model_quantized.onnx' }, files: manifest.files, bytes: zip.length, sha256: sha(zip),
      packageUrl: `/api/v1/desktop/releases/download?model=${id}`, ...overrides,
    };
    this.models = [...this.models.filter((m) => m.id !== id), entry];
    return entry;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

describe('the zip reader', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('lists and extracts stored and deflated entries, and refuses paths that would leave the folder', async () => {
    const file = path.join(dir, 'a.zip');
    fs.writeFileSync(file, makeZip([{ path: 'a.txt', data: Buffer.from('plain') }, { path: 'sub/b.txt', data: Buffer.from('x'.repeat(5_000)), deflate: true }, { path: 'empty', data: Buffer.alloc(0) }]));
    const entries = listZip(file);
    expect(entries.map((e) => [e.path, e.method, e.size])).toEqual([['a.txt', 0, 5], ['sub/b.txt', 8, 5_000], ['empty', 0, 0]]);
    expect(entries[1].compressedSize).toBeLessThan(100);
    for (const entry of entries) await extractEntry(file, entry, path.join(dir, entry.path.replace('/', '_')));
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('plain');
    expect(fs.readFileSync(path.join(dir, 'sub_b.txt'), 'utf8')).toBe('x'.repeat(5_000));
    expect(fs.statSync(path.join(dir, 'empty')).size).toBe(0);
    expect(['../x', '/etc/passwd', 'a/../../b', 'C:/x', 'a\\b', '', 'a//b', './a'].map(safeEntryPath)).toEqual([false, false, false, false, false, false, false, false]);
    expect(['onnx/model.onnx', 'manifest.json', 'a.b/c-d_e'].map(safeEntryPath)).toEqual([true, true, true]);
    fs.writeFileSync(path.join(dir, 'not.zip'), 'hello');
    expect(() => listZip(path.join(dir, 'not.zip'))).toThrow(/not a zip/);
  });

  it("reads a zip the system's own tool made, as the release workflow's zip step does", async () => {
    const source = path.join(dir, 'pkg');
    fs.mkdirSync(path.join(source, 'onnx'), { recursive: true });
    fs.writeFileSync(path.join(source, 'manifest.json'), '{"id":"x"}');
    fs.writeFileSync(path.join(source, 'onnx', 'model.onnx'), crypto.randomBytes(30_000));
    const file = path.join(dir, 'system.zip');
    const made = process.platform === 'darwin'
      ? spawnSync('ditto', ['-c', '-k', source, file])
      : spawnSync('zip', ['-r', file, '.'], { cwd: source });
    if (made.status !== 0) return;
    // ditto adds AppleDouble files (._name); the downloader unpacks only the files the feed lists, so they never matter.
    const entries = listZip(file).filter((e) => !e.path.endsWith('/') && !e.path.startsWith('__MACOSX') && !path.basename(e.path).startsWith('._'));
    expect(entries.map((e) => e.path).sort()).toEqual(['manifest.json', 'onnx/model.onnx']);
    for (const entry of entries) {
      const target = path.join(dir, 'out', entry.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      await extractEntry(file, entry, target);
      expect(fs.readFileSync(target)).toEqual(fs.readFileSync(path.join(source, entry.path)));
    }
  });
});

describe('the model downloader (UA-475)', () => {
  let feed: FakeFeed;
  let dir: string;
  let downloader: ModelDownloader;
  let states: ModelDownloadState[];
  let log: jest.Mock;
  let free = Number.MAX_SAFE_INTEGER;
  let removable = (_id: string) => true;

  beforeEach(async () => {
    feed = new FakeFeed();
    await feed.start();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'models-'));
    states = [];
    log = jest.fn();
    free = Number.MAX_SAFE_INTEGER;
    removable = () => true;
    downloader = new ModelDownloader({ dir, feedUrl: feed.feedUrl, log, freeBytes: () => free, removable: (id) => removable(id) });
    downloader.onChange((state) => states.push(state));
  });
  afterEach(async () => {
    await feed.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads the feed\'s models, through the download route to the signed link, and installs a package the registry then lists', async () => {
    const files = fakeFiles();
    feed.publish('fake-int8', files);
    const available = await downloader.available();
    expect(available.map((m) => [m.id, m.version, m.bytes, m.packageUrl])).toEqual([['fake-int8', '1', feed.packages.get('fake-int8')!.length, `${feed.url}/api/v1/desktop/releases/download?model=fake-int8`]]);
    const installed = await downloader.download('fake-int8');
    expect(installed).toMatchObject({ id: 'fake-int8', origin: 'downloaded', pooling: 'last', variant: 'int8', queryPrefix: 'Instruct: find\nQuery:', dir: path.join(dir, 'fake-int8') });
    for (const [name, data] of Object.entries(files)) expect(fs.readFileSync(path.join(dir, 'fake-int8', name))).toEqual(data);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'fake-int8', 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ id: 'fake-int8', version: '1', pooling: 'last', license: 'Apache-2.0', files: expect.arrayContaining([expect.objectContaining({ path: 'onnx/model_quantized.onnx' })]) });
    expect(fs.existsSync(path.join(dir, 'fake-int8.partial'))).toBe(false);
    expect(states.map((s) => s.phase)).toEqual(expect.arrayContaining(['downloading', 'verifying', 'installed']));
    expect(states[states.length - 1]).toEqual({ id: 'fake-int8', phase: 'installed' });
    expect(feed.requests.map((r) => r.url)).toEqual(['/api/v1/desktop/releases', '/api/v1/desktop/releases', '/api/v1/desktop/releases/download?model=fake-int8', '/signed/fake-int8/package.zip?sig=abc']);
    const index = new ChunkIndex(':memory:');
    const registry = new ModelRegistry(index, { downloadedDir: dir });
    expect(registry.installed().map((m) => [m.id, m.origin])).toEqual([['fake-int8', 'downloaded']]);
    index.close();
    expect(downloader.installed('fake-int8')?.id).toBe('fake-int8');
    await expect(downloader.download('fake-int8')).rejects.toMatchObject({ code: 'MODEL_ALREADY_INSTALLED' });
    expect(JSON.stringify(log.mock.calls)).not.toContain('/signed/');
  });

  it('refuses a package whose file does not match its sha256, and one of the wrong size, leaving nothing behind', async () => {
    const files = fakeFiles();
    feed.publish('bad-sum', files, { files: [{ path: 'config.json', size: files['config.json'].length, sha256: '0'.repeat(64) }] });
    await expect(downloader.download('bad-sum')).rejects.toMatchObject({ code: 'MODEL_PACKAGE_CORRUPT' });
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(states[states.length - 1]).toEqual({ id: 'bad-sum', phase: 'failed', code: 'MODEL_PACKAGE_CORRUPT' });

    feed.publish('bad-size', files, { files: [{ path: 'config.json', size: 1, sha256: sha(files['config.json']) }] });
    await expect(downloader.download('bad-size')).rejects.toMatchObject({ code: 'MODEL_PACKAGE_CORRUPT' });
    expect(fs.readdirSync(dir)).toEqual([]);

    const entry = feed.publish('bad-zip', files);
    feed.publish('bad-zip', files, { bytes: (entry.bytes as number) + 5, sha256: entry.sha256 });
    await expect(downloader.download('bad-zip')).rejects.toMatchObject({ code: 'MODEL_DOWNLOAD_FAILED' });
    // A download that ends short reads as cut off: the partial zip waits for a resume until it is removed.
    expect(fs.readdirSync(dir)).toEqual(['bad-zip.partial']);
    await downloader.remove('bad-zip');
    expect(fs.readdirSync(dir)).toEqual([]);
    feed.publish('bad-zip-sum', files, { sha256: '1'.repeat(64) });
    await expect(downloader.download('bad-zip-sum')).rejects.toMatchObject({ code: 'MODEL_PACKAGE_CORRUPT' });
    expect(fs.readdirSync(dir)).toEqual([]);

    feed.publish('missing-file', files, { files: [{ path: 'onnx/missing.onnx', size: 3, sha256: sha(Buffer.from('abc')) }] });
    await expect(downloader.download('missing-file')).rejects.toMatchObject({ code: 'MODEL_PACKAGE_CORRUPT', message: expect.stringContaining('missing from the package') });

    feed.publish('not-a-zip', files, {}, Buffer.from('this is not a zip file at all, just text'));
    await expect(downloader.download('not-a-zip')).rejects.toMatchObject({ code: 'MODEL_PACKAGE_CORRUPT' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('resumes a cut-off download with a Range request, and starts over when the server ignores ranges', async () => {
    const files = fakeFiles(50_000);
    const entry = feed.publish('resumable', files);
    feed.cutAfter = 12_000;
    await expect(downloader.download('resumable')).rejects.toMatchObject({ code: 'MODEL_DOWNLOAD_FAILED' });
    const partial = downloader.partialBytes('resumable');
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(entry.bytes as number);
    expect(fs.existsSync(path.join(dir, 'resumable.partial', 'package.zip'))).toBe(true);

    await downloader.download('resumable');
    const resumed = feed.requests.filter((r) => r.url.startsWith('/signed/'));
    expect(resumed).toHaveLength(2);
    expect(resumed[0].range).toBeNull();
    expect(resumed[1].range).toBe(`bytes=${partial}-`);
    expect(fs.readFileSync(path.join(dir, 'resumable', 'onnx', 'model_quantized.onnx'))).toEqual(files['onnx/model_quantized.onnx']);
    expect(log.mock.calls.some(([event, fields]) => event === 'model download started' && fields.resumedFrom === partial)).toBe(true);

    await downloader.remove('resumable');
    feed.requests.length = 0;
    feed.cutAfter = 9_000;
    feed.ignoreRanges = true;
    await expect(downloader.download('resumable')).rejects.toMatchObject({ code: 'MODEL_DOWNLOAD_FAILED' });
    await downloader.download('resumable');
    expect(fs.readFileSync(path.join(dir, 'resumable', 'config.json'))).toEqual(files['config.json']);
  });

  it('cancels a running download, keeps the partial zip, and the next download picks it up', async () => {
    const files = fakeFiles(200_000);
    feed.publish('slow', files);
    const first = downloader.download('slow');
    await new Promise<void>((resolve) => {
      const stop = downloader.onChange((state) => {
        if (state.phase === 'downloading' && state.received > 0) {
          stop();
          resolve();
        }
      });
    });
    expect(downloader.cancel('slow')).toBe(true);
    await expect(first).rejects.toBeInstanceOf(ModelDownloadError);
    expect(states[states.length - 1]).toMatchObject({ id: 'slow', phase: 'cancelled', total: feed.packages.get('slow')!.length });
    expect(downloader.cancel('slow')).toBe(false);
    expect(fs.existsSync(path.join(dir, 'slow'))).toBe(false);
    await downloader.download('slow');
    expect(downloader.installed('slow')).not.toBeNull();
    expect(downloader.partialBytes('slow')).toBe(0);
  });

  it('refuses a download without the room for twice the package, and one of a model the feed does not have', async () => {
    const files = fakeFiles();
    const entry = feed.publish('big', files);
    free = (entry.bytes as number) * 2 - 1;
    await expect(downloader.download('big')).rejects.toMatchObject({ code: 'MODEL_DISK_FULL' });
    expect(fs.existsSync(path.join(dir, 'big'))).toBe(false);
    free = (entry.bytes as number) * 2;
    await downloader.download('big');
    await expect(downloader.download('unknown')).rejects.toMatchObject({ code: 'MODEL_UNKNOWN' });
    await expect(downloader.download('../escape')).rejects.toMatchObject({ code: 'MODEL_UNKNOWN' });
    await expect(downloader.remove('../escape')).rejects.toMatchObject({ code: 'MODEL_UNKNOWN' });
  });

  it('removes a downloaded model, but not the one in use, and says when there is nothing to remove', async () => {
    feed.publish('spare', fakeFiles());
    await downloader.download('spare');
    removable = (id) => id !== 'spare';
    await expect(downloader.remove('spare')).rejects.toMatchObject({ code: 'MODEL_IN_USE' });
    expect(fs.existsSync(path.join(dir, 'spare'))).toBe(true);
    removable = () => true;
    await downloader.remove('spare');
    expect(fs.existsSync(path.join(dir, 'spare'))).toBe(false);
    expect(states[states.length - 1]).toEqual({ id: 'spare', phase: 'removed' });
    expect(downloader.status().some((s) => s.id === 'spare')).toBe(false);
    await expect(downloader.remove('spare')).rejects.toMatchObject({ code: 'MODEL_NOT_INSTALLED' });
  });

  it('takes a feed without models, or with entries that are not models, as offering none', async () => {
    expect(await downloader.available()).toEqual([]);
    expect(parseModelsFeed({ currentRelease: '0.2.1', releases: [] }, feed.feedUrl)).toEqual([]);
    expect(parseModelsFeed({ models: 'nope' }, feed.feedUrl)).toEqual([]);
    const good = feed.publish('ok', fakeFiles());
    const parsed = parseModelsFeed({ models: [good, { ...good, id: '../x' }, { ...good, files: [] }, { ...good, bytes: 0 }, { ...good, files: [{ path: '../x', size: 1, sha256: '0'.repeat(64) }] }, 'junk'] }, feed.feedUrl);
    expect(parsed.map((m) => m.id)).toEqual(['ok']);
    expect(parsed[0].packageUrl).toBe(`${feed.url}/api/v1/desktop/releases/download?model=ok`);
    expect(manifestOf(parsed[0])).toMatchObject({ id: 'ok', version: '1', dims: 4, maxTokens: 512, pooling: 'last', license: 'Apache-2.0', queryPrefix: 'Instruct: find\nQuery:', variants: { int8: 'onnx/model_quantized.onnx' } });
    const unreachable = new ModelDownloader({ dir, feedUrl: 'http://127.0.0.1:9/api/v1/desktop/releases', log, feedTimeoutMs: 500 });
    expect(await unreachable.available()).toEqual([]);
    expect(log).toHaveBeenCalledWith('model feed unreachable');
  });

  it('refuses a model folder the registry would not read back, and an installed check never looks outside the folder', () => {
    expect(downloader.installed('../x')).toBeNull();
    expect(downloader.partialBytes('../x')).toBe(0);
    fs.mkdirSync(path.join(dir, 'half'));
    fs.writeFileSync(path.join(dir, 'half', 'manifest.json'), '{"id":"half","dims":4,"maxTokens":1,"variants":{"int8":"onnx/m.onnx"},"files":[{"path":"onnx/m.onnx","size":9,"sha256":"x"}]}');
    expect(downloader.installed('half')).toBeNull();
    const model: ModelPackage = { id: 'm', version: '1', name: 'm', dims: 4, maxTokens: 1, pooling: 'cls', license: null, documentPrefix: '', queryPrefix: '', variants: {}, files: [], packageUrl: 'x', bytes: 1, sha256: null };
    expect(manifestOf(model).license).toBeUndefined();
  });
});
