import fs from 'fs';
import os from 'os';
import path from 'path';
import { ENGINE_MANIFEST, MANIFEST_FORMAT } from '../../src/engine/package';
import { extractEntry, listZip } from '../../src/models/zip';

interface LockEntry { name: string; version: string; via: string[] }
/* eslint-disable @typescript-eslint/no-require-imports */
const build = require('../../scripts/engine/build.js') as {
  PYTHON: { version: string; url: string; sha256: string };
  PLATFORM: string;
  CLOUD_ONLY: string[];
  MAC_LOCK: string;
  OWN_PACKAGES: string[];
  TIKTOKEN_CACHE: string;
  ENGINE_MANIFEST: string;
  MANIFEST_FORMAT: number;
  MINIMUM_MACOS: string;
  parseLock(text: string): LockEntry[];
  checkMacLock(mac: LockEntry[], cloud: LockEntry[], cloudOnly?: string[]): string[];
  isMachO(head: Buffer): boolean;
  signOrder(files: string[]): string[];
  identifierFor(rel: string): string;
  metadataOf(text: string): { name: string; version: string; license: string | null; expression: string | null; classifiers: string[] };
  licences(root: string): string;
  copyLibrary(library: string, root: string): string[];
  manifestFor(root: string, version: string): { format: number; version: string; files: { path: string; size: number; sha256: string; executable?: boolean }[] };
  writeManifest(root: string, version: string): { sha256: string };
  writeZip(root: string, files: string[], zipPath: string): number;
  parseArgs(argv: string[]): Record<string, unknown>;
  hostVersion(source: string): string | null;
};
const { MINIMUM_MACOS } = require('../../scripts/package.js') as { MINIMUM_MACOS: string };
/* eslint-enable @typescript-eslint/no-require-imports */

const REPO = path.join(__dirname, '..', '..', '..');
const RETRIEVAL = path.join(REPO, 'genai-engine');
const LOCK = fs.readFileSync(path.join(RETRIEVAL, 'requirements.lock.txt'), 'utf8');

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

  it('reads a pip-compile lock with what each pin is there for', () => {
    const lock = build.parseLock(LOCK);
    expect(lock.length).toBeGreaterThan(100);
    expect(lock.find((e) => e.name === 'botocore')?.via).toEqual(['boto3', 's3transfer']);
  });

  it('holds the Mac lock to the cloud lock: no cloud-only package, every shared one at the same version', () => {
    const cloud = build.parseLock(LOCK);
    const pin = (name: string) => cloud.find((e) => e.name === name)!;
    const good = [pin('numpy'), pin('litellm'), { name: 'onnxruntime', version: '1.32.0', via: ['-r hosts/mac/requirements.txt'] }];
    expect(build.checkMacLock(good, cloud)).toEqual([]);
    expect(build.checkMacLock([...good, pin('boto3'), pin('pymilvus')], cloud)).toEqual(['boto3 is cloud-only but in the Mac lock', 'pymilvus is cloud-only but in the Mac lock']);
    expect(build.checkMacLock([{ ...pin('numpy'), version: '0.0.1' }], cloud)).toEqual([`numpy is 0.0.1 in the Mac lock and ${pin('numpy').version} in the cloud lock`]);
  });

  const macLock = path.join(RETRIEVAL, 'hosts', 'mac', 'requirements.lock.txt');
  (fs.existsSync(macLock) ? it : it.skip)("the Mac host's own lock agrees with the cloud lock", () => {
    expect(build.MAC_LOCK).toBe(path.join('hosts', 'mac', 'requirements.lock.txt'));
    const mac = build.parseLock(fs.readFileSync(macLock, 'utf8'));
    expect(build.checkMacLock(mac, build.parseLock(LOCK))).toEqual([]);
    expect(mac.map((e) => e.name)).toEqual(expect.arrayContaining(['onnxruntime', 'aiosqlite', 'langgraph-checkpoint-sqlite']));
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

  it("takes the engine's version from the Mac host, and refuses a malformed one", () => {
    expect(() => build.parseArgs(['--version', '1.0'])).toThrow(/major\.minor\.patch/);
    expect(build.parseArgs(['--version', '1.0.0', '--unsigned'])).toMatchObject({ version: '1.0.0', unsigned: true });
    expect(build.parseArgs([]).version).toBeUndefined();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-ver-'));
    try {
      expect(build.hostVersion(dir)).toBeNull();
      fs.mkdirSync(path.join(dir, 'hosts', 'mac'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'hosts', 'mac', 'VERSION'), '0.1.0\n');
      expect(build.hostVersion(dir)).toBe('0.1.0');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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

    it("copies our library's source and its token encoding from the checkout, and names them as our own", () => {
      expect(build.copyLibrary(path.join(REPO, 'encoding-library'), root)).toEqual(['encoding_library', build.TIKTOKEN_CACHE]);
      expect(build.OWN_PACKAGES).toContain('encoding_library');
      const files = build.manifestFor(root, '2.0.0').files.map((f) => f.path);
      expect(files).toEqual(expect.arrayContaining(['encoding_library/__init__.py', 'encoding_library/core/chunk/recursive.py', 'encoding_library/observability/__init__.py',
        `${build.TIKTOKEN_CACHE}/gpt2.json`, `${build.TIKTOKEN_CACHE}/gpt2.tiktoken`]));
      expect(files.filter((f) => f.includes('__pycache__'))).toEqual([]);
      const text = build.licences(root);
      expect(text).toContain("Not third-party: hosts/, encoding_library/ at the package's root are Unbiase Code's own code, AGPL-3.0-only.");
      expect(text).toContain('Modified MIT License');
      expect(text).not.toContain('genflowly');
      expect(() => build.copyLibrary(path.join(REPO, 'encoding-library'), root)).toThrow(/would replace/);
      expect(() => build.copyLibrary(path.join(root, 'no-library'), root)).toThrow(/from the checkout/);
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
