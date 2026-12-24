import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { checkTree, EnginePackages, parseEnginesFeed, parsePin, readPin } from '../../src/engine/package';
import { EngineUnavailableError } from '../../src/engine/supervisor';

/* eslint-disable @typescript-eslint/no-require-imports */
const build = require('../../scripts/engine/build.js') as {
  writeManifest(root: string, version: string): { sha256: string };
  writeZip(root: string, files: string[], zipPath: string): number;
};
/* eslint-enable @typescript-eslint/no-require-imports */

const sha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

describe('the engine package on this Mac (UA-601)', () => {
  let root: string;
  let server: http.Server;
  let feedUrl: string;
  let zip: string;
  let entry: Record<string, unknown>;
  let manifestSha256: string;
  let served: string[];
  let lines: string[];

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eng-pkg-')));
    const tree = path.join(root, 'tree');
    fs.mkdirSync(path.join(tree, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(tree, 'hosts'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'bin', 'python3.11'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(tree, 'hosts', 'mac.py'), 'x = 1\n'.repeat(500));
    fs.writeFileSync(path.join(tree, 'hosts', '__init__.py'), '');
    manifestSha256 = build.writeManifest(tree, '1.0.0').sha256;
    zip = path.join(root, 'engine-1.0.0.zip');
    const files = JSON.parse(fs.readFileSync(path.join(tree, 'engine-manifest.json'), 'utf8')).files.map((f: { path: string }) => f.path);
    const bytes = build.writeZip(tree, files, zip);
    entry = { version: '1.0.0', bytes, sha256: sha(zip), manifestSha256, packageUrl: '/api/v1/desktop/releases/download?engine=1.0.0', minimumMacOS: '14.0' };
    served = [];
    server = http.createServer((req, res) => {
      served.push(req.url ?? '');
      if ((req.url ?? '').startsWith('/api/v1/desktop/releases/download')) {
        const data = fs.readFileSync(zip);
        res.writeHead(200, { 'content-length': data.length });
        res.end(data);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ currentRelease: '0.4.0', releases: [], engines: [entry] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    feedUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/api/v1/desktop/releases`;
  });

  afterAll(() => {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const packages = (dir = path.join(root, `p-${Math.random().toString(16).slice(2, 8)}`)) => {
    lines = [];
    return new EnginePackages({ dir, feedUrl, log: (event, fields) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`) });
  };

  it("reads the app's pin: a version and the manifest's sha256", () => {
    expect(parsePin({ version: '1.0.0', manifestSha256: 'a'.repeat(64) })).toEqual({ version: '1.0.0', manifestSha256: 'a'.repeat(64) });
    expect(parsePin({ version: '1.0', manifestSha256: 'a'.repeat(64) })).toBeNull();
    expect(readPin(path.join(root, 'none.json'))).toBeNull();
  });

  it("reads the feed's engines, each link resolved against the feed and kept to https or the feed's origin", () => {
    const parsed = parseEnginesFeed({ engines: [entry, { ...entry, packageUrl: 'http://evil.example/x' }, { ...entry, sha256: 'no' }] }, feedUrl);
    expect(parsed).toEqual([{ version: '1.0.0', packageUrl: `${new URL(feedUrl).origin}/api/v1/desktop/releases/download?engine=1.0.0`, bytes: entry.bytes, sha256: entry.sha256, manifestSha256, minimumMacOS: '14.0' }]);
  });

  it('downloads a missing engine with progress, unpacks every file read-only into a 0700 folder, and launches it', async () => {
    const store = packages();
    const progress: number[] = [];
    const prepared = await store.prepare({ version: '1.0.0', manifestSha256 }, (received) => progress.push(received));
    expect(prepared).toEqual({ root: store.root('1.0.0'), packaged: true });
    expect(progress[progress.length - 1]).toBe(entry.bytes);
    expect(fs.statSync(prepared.root).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(prepared.root, 'bin', 'python3.11')).mode & 0o777).toBe(0o555);
    expect(fs.statSync(path.join(prepared.root, 'hosts', 'mac.py')).mode & 0o777).toBe(0o444);
    expect(fs.existsSync(`${prepared.root}.partial`)).toBe(false);
    const before = served.length;
    expect(await store.prepare({ version: '1.0.0', manifestSha256 })).toEqual(prepared);
    expect(served.length).toBe(before);
    expect(lines.join('\n')).not.toContain('http://');
  });

  it('checks every file before each launch: a changed, missing or extra file, or another manifest, is caught', async () => {
    const store = packages();
    const { root: tree } = await store.prepare({ version: '1.0.0', manifestSha256 });
    const pin = { version: '1.0.0', manifestSha256 };
    expect(await checkTree(tree, pin)).toBeNull();
    expect(await checkTree(tree, { ...pin, manifestSha256: 'b'.repeat(64) })).toEqual({ reason: 'manifest-not-pinned' });
    const file = path.join(tree, 'hosts', 'mac.py');
    fs.chmodSync(file, 0o644);
    fs.appendFileSync(file, '# tampered\n');
    expect(await checkTree(tree, pin)).toEqual({ reason: 'changed', path: 'hosts/mac.py' });
    fs.rmSync(file);
    expect(await checkTree(tree, pin)).toEqual({ reason: 'missing', path: 'hosts/mac.py' });
  });

  it('refuses a planted file, then puts the package back from the feed', async () => {
    const store = packages();
    const pin = { version: '1.0.0', manifestSha256 };
    const { root: tree } = await store.prepare(pin);
    fs.chmodSync(path.join(tree, 'hosts'), 0o700);
    fs.writeFileSync(path.join(tree, 'hosts', 'evil.pth'), 'import os');
    expect(await checkTree(tree, pin)).toEqual({ reason: 'extra', path: 'hosts/evil.pth' });
    await store.prepare(pin);
    expect(await checkTree(tree, pin)).toBeNull();
    expect(lines.join('\n')).toContain('engine not in place {"version":"1.0.0","reason":"extra","path":"hosts/evil.pth"}');
  });

  it("refuses an engine whose manifest isn't the pinned one, and one the feed doesn't offer", async () => {
    await expect(packages().prepare({ version: '1.0.0', manifestSha256: 'c'.repeat(64) })).rejects.toMatchObject({ code: 'ENGINE_CORRUPT' });
    const missing = packages().prepare({ version: '2.0.0', manifestSha256 });
    await expect(missing).rejects.toBeInstanceOf(EngineUnavailableError);
    await expect(missing).rejects.toMatchObject({ code: 'ENGINE_DOWNLOAD_FAILED' });
  });

  it('fetches nothing for an engine already in place and whole, as an update paired with the running engine asks', async () => {
    const store = packages();
    await store.download('1.0.0', manifestSha256);
    const before = served.filter((url) => url.includes('download')).length;
    await store.download('1.0.0', manifestSha256);
    expect(served.filter((url) => url.includes('download')).length).toBe(before);
    expect(lines.join('\n')).toContain('engine already in place');
  });

  it('never removes or replaces the tree a sidecar runs from', async () => {
    const dir = path.join(root, 'in-use');
    lines = [];
    let running: string | null = null;
    const store = new EnginePackages({ dir, feedUrl, log: (event) => lines.push(event), inUse: () => running });
    const { root: tree } = await store.prepare({ version: '1.0.0', manifestSha256 });
    running = tree;
    fs.chmodSync(path.join(tree, 'hosts'), 0o700);
    fs.writeFileSync(path.join(tree, 'hosts', 'evil.pth'), 'import os');
    await expect(store.download('1.0.0', manifestSha256)).rejects.toBeInstanceOf(EngineUnavailableError);
    expect(fs.existsSync(path.join(tree, 'hosts', 'mac.py'))).toBe(true);
    expect(store.prune([])).toEqual([]);
    expect(fs.existsSync(tree)).toBe(true);
  });

  it('makes every folder of the tree 0700', async () => {
    const { root: tree } = await packages().prepare({ version: '1.0.0', manifestSha256 });
    expect(fs.statSync(path.join(tree, 'hosts')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(tree, 'bin')).mode & 0o777).toBe(0o700);
  });

  it('downloads the next app\'s engine ahead of an update, and keeps only the versions named', async () => {
    const dir = path.join(root, 'prune');
    const store = packages(dir);
    await store.download('1.0.0', manifestSha256);
    fs.mkdirSync(path.join(dir, '0.9.0'));
    fs.mkdirSync(path.join(dir, '0.8.0.partial'));
    expect(store.prune(['1.0.0']).sort()).toEqual(['0.8.0.partial', '0.9.0']);
    expect(fs.readdirSync(dir)).toEqual(['1.0.0']);
  });
});
