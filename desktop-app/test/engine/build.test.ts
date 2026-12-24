import fs from 'fs';
import os from 'os';
import path from 'path';
import { ENGINE_MANIFEST, MANIFEST_FORMAT } from '../../src/engine/package';
import { extractEntry, listZip } from '../../src/search/download/zip';

interface LockEntry { name: string; version: string; via: string[] }
/* eslint-disable @typescript-eslint/no-require-imports */
const build = require('../../scripts/engine/build.js') as {
  PYTHON: { version: string; url: string; sha256: string };
  PLATFORM: string;
  CLOUD_ONLY: string[];
  ENGINE_MANIFEST: string;
  MANIFEST_FORMAT: number;
  MINIMUM_MACOS: string;
  parseLock(text: string): LockEntry[];
  filterLock(entries: LockEntry[], drop: string[]): { kept: LockEntry[]; dropped: string[] };
  parsePins(text: string): { name: string; version: string }[];
  installPins(kept: LockEntry[], extras: { name: string; version: string }[]): string[];
  isMachO(head: Buffer): boolean;
  signOrder(files: string[]): string[];
  identifierFor(rel: string): string;
  metadataOf(text: string): { name: string; version: string; license: string | null; expression: string | null; classifiers: string[] };
  licences(root: string): string;
  manifestFor(root: string, version: string): { format: number; version: string; files: { path: string; size: number; sha256: string; executable?: boolean }[] };
  writeManifest(root: string, version: string): { sha256: string };
  writeZip(root: string, files: string[], zipPath: string): number;
  parseArgs(argv: string[]): Record<string, unknown>;
};
const { MINIMUM_MACOS } = require('../../scripts/package.js') as { MINIMUM_MACOS: string };
/* eslint-enable @typescript-eslint/no-require-imports */

const LOCK = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'retrieval-server', 'requirements.lock.txt'), 'utf8');
const EXTRAS = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'engine', 'requirements.mac.txt'), 'utf8');

describe('the engine package build (UA-600)', () => {
  it('pins python-build-standalone CPython 3.11 for Apple silicon, install_only, with its sha256', () => {
    expect(build.PYTHON.version).toMatch(/^3\.11\.\d+$/);
    expect(build.PYTHON.url).toMatch(/^https:\/\/github\.com\/astral-sh\/python-build-standalone\/releases\/download\/\d+\/cpython-3\.11\.\d+%2B\d+-aarch64-apple-darwin-install_only\.tar\.gz$/);
    expect(build.PYTHON.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("installs wheels for the app's own floor", () => {
    expect(build.MINIMUM_MACOS).toBe(MINIMUM_MACOS);
    expect(build.PLATFORM).toBe(`macosx_${MINIMUM_MACOS.replace('.', '_')}_arm64`);
  });

  it("reads the cloud lock and leaves out the cloud-only packages and what only they need", () => {
    const lock = build.parseLock(LOCK);
    expect(lock.length).toBeGreaterThan(100);
    expect(lock.find((e) => e.name === 'botocore')?.via).toEqual(['boto3', 's3transfer']);
    const { kept, dropped } = build.filterLock(lock, build.CLOUD_ONLY);
    expect(dropped).toEqual(expect.arrayContaining(['boto3', 'botocore', 's3transfer', 'jmespath', 'pymilvus', 'grpcio', 'pandas', 'langgraph-checkpoint-postgres', 'psycopg-pool']));
    const names = kept.map((e) => e.name);
    for (const needed of ['dbos', 'psycopg', 'litellm', 'langgraph', 'fastapi', 'uvicorn', 'numpy', 'cryptography']) expect(names).toContain(needed);
  });

  it("adds the Mac's packages, which agree with the cloud lock wherever both name one", () => {
    const { kept } = build.filterLock(build.parseLock(LOCK), build.CLOUD_ONLY);
    const pins = build.installPins(kept, build.parsePins(EXTRAS));
    for (const pin of ['onnxruntime==1.32.0', 'aiosqlite==0.22.1', 'langgraph-checkpoint-sqlite==3.2.0', 'protobuf==7.36.2']) expect(pins).toContain(pin);
    expect(pins.some((p) => p.startsWith('boto3=='))).toBe(false);
    expect(() => build.installPins(kept, [{ name: 'numpy', version: '0.0.1' }])).toThrow(/numpy is .* in the cloud lock and 0\.0\.1/);
    expect(() => build.parsePins('numpy>=2')).toThrow(/Not a pin/);
  });

  it('tells Mach-O files, thin or fat, from everything else, a Java class included', () => {
    const head = (...words: number[]) => Buffer.from(words.flatMap((w) => [(w >>> 24) & 255, (w >>> 16) & 255, (w >>> 8) & 255, w & 255]));
    expect(build.isMachO(head(0xcffaedfe, 0x0c000001))).toBe(true);
    expect(build.isMachO(head(0xcafebabe, 0x00000002))).toBe(true);
    expect(build.isMachO(head(0xcafebabe, 0x00000034))).toBe(false);
    expect(build.isMachO(Buffer.from('#!/bin/sh\n'))).toBe(false);
    expect(build.isMachO(Buffer.alloc(2))).toBe(false);
  });

  it('signs the deepest files first and the interpreter last, each with its own identifier', () => {
    expect(build.signOrder(['bin/python3.11', 'lib/a.so', 'lib/python3.11/site-packages/x/y.so', 'lib/b.dylib'])).toEqual(['lib/python3.11/site-packages/x/y.so', 'lib/a.so', 'lib/b.dylib', 'bin/python3.11']);
    expect(build.identifierFor('lib/python3.11/site-packages/onnxruntime/capi/onnxruntime_pybind11_state.so')).toBe('com.unbiase.engine.lib.python3.11.site.packages.onnxruntime.capi.onnxruntime.pybind11.state.so');
  });

  it('needs an engine version', () => {
    expect(() => build.parseArgs([])).toThrow(/--version/);
    expect(build.parseArgs(['--version', '1.0.0', '--unsigned'])).toMatchObject({ version: '1.0.0', unsigned: true });
  });

  describe('on a small tree', () => {
    let root: string;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-build-'));
      const site = path.join(root, 'lib', 'python3.11', 'site-packages');
      fs.mkdirSync(path.join(site, 'demo-1.0.dist-info', 'licenses'), { recursive: true });
      fs.writeFileSync(path.join(site, 'demo-1.0.dist-info', 'METADATA'), 'Metadata-Version: 2.4\nName: demo\nVersion: 1.0\nLicense-Expression: MIT\nClassifier: License :: OSI Approved :: MIT License\n\nLong description.\n');
      fs.writeFileSync(path.join(site, 'demo-1.0.dist-info', 'licenses', 'LICENSE'), 'MIT License text');
      fs.writeFileSync(path.join(root, 'lib', 'python3.11', 'LICENSE.txt'), 'PSF licence');
      fs.mkdirSync(path.join(root, 'bin'));
      fs.writeFileSync(path.join(root, 'bin', 'python3.11'), 'binary', { mode: 0o755 });
      fs.mkdirSync(path.join(root, 'hosts'));
      fs.writeFileSync(path.join(root, 'hosts', 'mac.py'), 'print("host")\n'.repeat(100));
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('writes the third-party licences: CPython, then each distribution with its licence files', () => {
      const text = build.licences(root);
      expect(text).toContain('PSF licence');
      expect(text).toContain('demo 1.0\nLicence: MIT');
      expect(text).toContain('MIT License text');
      expect(build.metadataOf('Name: x\nVersion: 2\nLicense: BSD\n\nbody').license).toBe('BSD');
    });

    it('lists every file with its size, sha256 and executable bit, refuses a symlink, and zips it the way the app reads', async () => {
      const { sha256 } = build.writeManifest(root, '2.0.0');
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      const manifest = JSON.parse(fs.readFileSync(path.join(root, build.ENGINE_MANIFEST), 'utf8'));
      expect(build.ENGINE_MANIFEST).toBe(ENGINE_MANIFEST);
      expect(build.MANIFEST_FORMAT).toBe(MANIFEST_FORMAT);
      expect(manifest).toMatchObject({ format: 1, version: '2.0.0', minimumMacOS: MINIMUM_MACOS });
      expect(manifest.files.find((f: { path: string }) => f.path === 'bin/python3.11')).toMatchObject({ size: 6, executable: true });
      expect(manifest.files.find((f: { path: string }) => f.path === 'hosts/mac.py').executable).toBeUndefined();
      const zip = path.join(root, '..', `${path.basename(root)}.zip`);
      build.writeZip(root, manifest.files.map((f: { path: string }) => f.path), zip);
      const entries = listZip(zip);
      expect(entries[0].path).toBe(ENGINE_MANIFEST);
      const host = entries.find((e) => e.path === 'hosts/mac.py')!;
      expect(host.method).toBe(8);
      const out = path.join(root, 'out.py');
      await extractEntry(zip, host, out);
      expect(fs.readFileSync(out, 'utf8')).toBe('print("host")\n'.repeat(100));
      fs.rmSync(zip);
      fs.symlinkSync('python3.11', path.join(root, 'bin', 'python3'));
      expect(() => build.manifestFor(root, '2.0.0')).toThrow(/no symlinks/);
    });
  });
});
