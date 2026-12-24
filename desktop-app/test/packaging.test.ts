import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { BUILD_TARGETS, WEB_BUILD_RESOURCE } from '../src/main/config';
import { targetAppName } from '../src/main/buildTarget';

interface PackagerOptions {
  [key: string]: unknown;
  extraResource?: string[];
  appBundleId: string;
  arch: string;
  buildVersion: string;
  ignore: RegExp[];
  osxSign?: { identity: string; optionsForFile(file: string): unknown };
  osxNotarize?: Record<string, string>;
}

/* eslint-disable @typescript-eslint/no-require-imports */
const packaging = require('../scripts/package.js') as {
  packagerOptions(target: string, options?: Record<string, unknown>): PackagerOptions;
  stageWebBuild(target: string, webDir: string | null | undefined, options?: { stageRoot?: string; log?: (line: string) => void }): string | null;
  parseArgs(argv: string[], env?: Record<string, string | undefined>): { target: string; web: string | null };
  stageModels(target: string, options?: { modelsDir?: string; log?: (line: string) => void }): string | null;
  modelFetched(dir: string): boolean;
  checkNativeBinaries(arch: string, options?: { nodeModules?: string }): void;
  nativeBinaries(arch: string): string[];
  sharpPackages(arch: string): string[];
  addonsInstall(arch: string): string;
  WEB_BUILD_RESOURCE: string;
  MODELS_RESOURCE: string;
  BUNDLED_MODEL: string;
  ASAR: { unpack: string; unpackDir: string };
  FUSES: Record<string, boolean>;
  bundleId(target: string): string;
  appName(target: string): string;
  ENTITLEMENTS: string;
  TEAM_ID: string;
};
const release = require('../scripts/release.js') as {
  ARCHES: string[];
  DEFAULT_ARCH: string;
  parseArgs(args: string[]): { target: string; arch: string; unsigned: boolean; requireSigned: boolean };
  pickIdentity(output: string, team?: string): string | null;
  notarizeCredentials(env: Record<string, string | undefined>): Record<string, string> | null;
  releaseFiles(version?: string, target?: string): { zip: string; dmg: string };
};
const { version, productName } = require('../package.json') as { version: string; productName: string };
/* eslint-enable @typescript-eslint/no-require-imports */

const NOW = new Date('2026-12-12T00:00:00Z');

describe('the manifest', () => {
  it.each([
    ['production', 'com.unbiase.code'],
    ['development', 'com.unbiase.code.development'],
    ['local', 'com.unbiase.code.local'],
    ['prod-local', 'com.unbiase.code.prod-local'],
  ])('%s is %s', (target, id) => {
    expect(packaging.packagerOptions(target, { now: NOW }).appBundleId).toBe(id);
  });

  it('names the app, its version, category, copyright and requirements', () => {
    const options = packaging.packagerOptions('production', { now: NOW, build: '42' });
    expect(options).toMatchObject({
      name: 'Unbiase Code',
      appVersion: version,
      buildVersion: '42',
      appCategoryType: 'public.app-category.developer-tools',
      appCopyright: 'Copyright © 2026 Unbiase AI',
      platform: 'darwin',
      extendInfo: { LSMinimumSystemVersion: '14.0', ITSAppUsesNonExemptEncryption: false, ElectronTeamID: 'FQ229A9NBM' },
    });
    expect(packaging.packagerOptions('production', { now: NOW }).buildVersion).toBe(version);
  });

  it("asks for at least the macOS the bundled Electron needs, so a Mac it can't run on can't install it", () => {
    // The electron package exports the path of its binary, <...>/Electron.app/Contents/MacOS/Electron, and downloads
    // the binary first when the install doesn't have it yet. Plain 'electron' is the test mock here.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronBinary = require('electron/index.js') as string;
    const plist = fs.readFileSync(path.resolve(electronBinary, '..', '..', 'Info.plist'), 'utf8');
    const electronMinimum = /<key>LSMinimumSystemVersion<\/key>\s*<string>([\d.]+)<\/string>/.exec(plist)![1];
    const extendInfo = packaging.packagerOptions('production', { now: NOW }).extendInfo as { LSMinimumSystemVersion: string };
    const rank = (v: string) => {
      const [major, minor = 0] = v.split('.').map(Number);
      return major * 100 + minor;
    };
    expect(rank(extendInfo.LSMinimumSystemVersion)).toBeGreaterThanOrEqual(rank(electronMinimum));
  });

  it("sets Electron's fuses before signing: no running as Node, only its own checked app.asar", () => {
    expect(packaging.FUSES).toEqual({
      RunAsNode: false,
      EnableNodeOptionsEnvironmentVariable: false,
      EnableNodeCliInspectArguments: false,
      EnableEmbeddedAsarIntegrityValidation: true,
      OnlyLoadAppFromAsar: true,
      EnableCookieEncryption: true,
    });
    const hooks = packaging.packagerOptions('production', { now: NOW }).afterExtract as unknown[];
    expect(hooks).toHaveLength(1);
  });

  it('builds universal only when asked', () => {
    expect(packaging.packagerOptions('production', { arch: 'universal' }).arch).toBe('universal');
    expect(packaging.packagerOptions('production').arch).toBe(process.arch);
  });
});

describe('what goes in the app', () => {
  // The release's architecture, not this Mac's: CI's Intel runners cross-build the arm64 app.
  const ignored = (file: string) => packaging.packagerOptions('production', { arch: 'arm64' }).ignore.some((pattern: RegExp) => pattern.test(file));

  it.each(['/src/main/main.ts', '/test/e2e/app.ts', '/scripts/release.js', '/distribution/entitlements.mac.plist',
    '/.dev-app/Unbiase Code.app', '/out/release', '/README.md', '/release-notes.json', '/tsconfig.json', '/jest.config.js'])('leaves out %s', (file) => {
    expect(ignored(file)).toBe(true);
  });

  it.each(['/dist/main/main.js', '/dist/search/embedWorker.js', '/package.json', '/assets/icon.png', '/node_modules/x/index.js',
    '/node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node', '/node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node',
    '/node_modules/@huggingface/transformers/dist/transformers.node.cjs', '/resources/agents/code-claude.yaml'])('keeps %s', (file) => {
    expect(ignored(file)).toBe(false);
  });

  it.each(['/resources/models/granite-embedding-small-english-r2/manifest.json', '/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/onnxruntime_binding.node',
    '/node_modules/onnxruntime-node/bin/napi-v6/win32/arm64/onnxruntime_binding.node', '/node_modules/onnxruntime-web/dist/ort.min.js', '/node_modules/@img/sharp-wasm32/package.json'])(
    "leaves out %s: the models are a resource, the other platforms' binaries never load", (file) => {
      expect(ignored(file)).toBe(true);
    });

  it("leaves the other architecture's native binaries out of a single-architecture build, and keeps both in a universal one", () => {
    const x64 = ['/node_modules/@img/sharp-darwin-x64/lib/sharp-darwin-x64.node', '/node_modules/@img/sharp-libvips-darwin-x64/lib/libvips-cpp.42.dylib',
      '/node_modules/@img/sharp-darwin-x64/package.json', '/node_modules/onnxruntime-node/bin/napi-v6/darwin/x64/onnxruntime_binding.node'];
    const arm64 = ['/node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node', '/node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.42.dylib',
      '/node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node'];
    const leftOut = (arch: string, file: string) => packaging.packagerOptions('production', { arch }).ignore.some((pattern: RegExp) => pattern.test(file));
    for (const file of x64) expect(leftOut('arm64', file)).toBe(true);
    for (const file of arm64) expect(leftOut('arm64', file)).toBe(false);
    for (const file of arm64) expect(leftOut('x64', file)).toBe(true);
    for (const file of x64) expect(leftOut('x64', file)).toBe(false);
    for (const file of [...x64, ...arm64]) expect(leftOut('universal', file)).toBe(false);
    // Only the Mac binaries of the other architecture: the rest of the packages' files stay as they were.
    expect(leftOut('arm64', '/node_modules/sharp/lib/index.js')).toBe(false);
    expect(leftOut('arm64', '/node_modules/@img/sharp-darwin-x64-extra/index.js')).toBe(false);
  });

  it('keeps the native addons and the libraries they load outside the asar, where Node can open them, and the worker inside', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { minimatch } = require('minimatch') as { minimatch(file: string, pattern: string, options?: { dot?: boolean }): boolean };
    const options = packaging.packagerOptions('production');
    expect(options.asar).toEqual(packaging.ASAR);
    const unpacked = (file: string) => minimatch(file, packaging.ASAR.unpack, { dot: true });
    const unpackedDir = (dir: string) => minimatch(dir, packaging.ASAR.unpackDir, { dot: true });
    for (const file of ['node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node', 'node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/libonnxruntime.1.dylib',
      'node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node', 'node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.18.8.dylib']) {
      expect(unpacked(file)).toBe(true);
    }
    for (const dir of ['node_modules/onnxruntime-node/bin', 'node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64', 'node_modules/@img', 'node_modules/@img/sharp-libvips-darwin-arm64/lib/glib-2.0']) {
      expect(unpackedDir(dir)).toBe(true);
    }
    for (const file of ['dist/search/embedWorker.js', 'dist/main/main.js', 'node_modules/@huggingface/transformers/dist/transformers.node.cjs', 'node_modules/onnxruntime-node/dist/binding.js']) {
      expect(unpacked(file)).toBe(false);
    }
    expect(unpackedDir('node_modules/onnxruntime-node/dist')).toBe(false);
    expect(unpackedDir('dist/search')).toBe(false);
  });
});

describe('the bundled embedding model', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'package-models-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const manifest = { id: packaging.BUNDLED_MODEL, dims: 384, maxTokens: 8192, pooling: 'cls', variants: { int8: 'onnx/model_quantized.onnx', fp32: 'onnx/model.onnx' },
    files: [{ path: 'config.json', size: 1 }, { path: 'onnx/model_quantized.onnx', size: 1 }, { path: 'onnx/model_quantized.onnx_data', size: 1 }, { path: 'onnx/model.onnx', size: 1 }, { path: 'tokenizer.json', size: 1 }] };
  const lay = (files: string[]) => {
    const model = path.join(dir, packaging.BUNDLED_MODEL);
    fs.mkdirSync(path.join(model, 'onnx'), { recursive: true });
    fs.writeFileSync(path.join(model, 'manifest.json'), JSON.stringify(manifest));
    for (const file of files) fs.writeFileSync(path.join(model, file), 'x');
    return model;
  };

  it("is fetched when its manifest's files for the int8 variant are there, the fp32 weights aside", () => {
    expect(packaging.modelFetched(lay([]))).toBe(false);
    expect(packaging.modelFetched(lay(['config.json', 'tokenizer.json', 'onnx/model_quantized.onnx']))).toBe(false);
    expect(packaging.modelFetched(lay(['config.json', 'tokenizer.json', 'onnx/model_quantized.onnx', 'onnx/model_quantized.onnx_data']))).toBe(true);
    expect(packaging.modelFetched(path.join(dir, 'nowhere'))).toBe(false);
    // The checkout's own manifest is read the same way.
    expect(typeof packaging.modelFetched(path.join(__dirname, '..', 'resources', 'models', packaging.BUNDLED_MODEL))).toBe('boolean');
  });

  it('goes into the bundle as an extra resource named as the app reads it, and a production build needs it', () => {
    lay(['config.json', 'tokenizer.json', 'onnx/model_quantized.onnx', 'onnx/model_quantized.onnx_data']);
    expect(packaging.stageModels('production', { modelsDir: dir })).toBe(dir);
    expect(packaging.MODELS_RESOURCE).toBe('models');
    expect(packaging.packagerOptions('production', { models: dir }).extraResource).toEqual([dir]);
    expect(packaging.packagerOptions('production', { webBuild: '/w/web', models: dir }).extraResource).toEqual(['/w/web', dir]);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'package-no-models-'));
    try {
      expect(() => packaging.stageModels('production', { modelsDir: empty })).toThrow(/fetch\.mjs --model granite-embedding-small-english-r2/);
      const log = jest.fn();
      expect(packaging.stageModels('local', { modelsDir: empty, log })).toBeNull();
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/no search model/));
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('the native binaries', () => {
  let nodeModules: string;
  beforeEach(() => {
    nodeModules = fs.mkdtempSync(path.join(os.tmpdir(), 'package-natives-'));
  });
  afterEach(() => fs.rmSync(nodeModules, { recursive: true, force: true }));

  const install = (arch: string) => {
    for (const file of packaging.nativeBinaries(arch)) {
      fs.mkdirSync(path.dirname(path.join(nodeModules, file)), { recursive: true });
      fs.writeFileSync(path.join(nodeModules, file), 'x');
    }
  };

  it("the release's set is at hand: onnxruntime-node's darwin/arm64 addon is installed on any Mac, and sharp's arm64 packages are, or the check names them", () => {
    const installed = path.join(__dirname, '..', 'node_modules');
    const [onnx, ...sharp] = packaging.nativeBinaries('arm64');
    expect(fs.existsSync(path.join(installed, onnx))).toBe(true);
    const message = (() => {
      try {
        packaging.checkNativeBinaries('arm64');
      } catch (error) {
        return (error as Error).message;
      }
      return '';
    })();
    const missing = sharp.filter((file) => !fs.existsSync(path.join(installed, file)));
    if (!missing.length) {
      expect(message).toBe('');
    } else {
      // An Intel Mac after npm ci: the two sharp packages are what the workflows' npm install step adds.
      for (const file of missing) expect(message).toContain(`  node_modules/${file}`);
      expect(message).not.toContain('onnxruntime_binding.node');
      expect(message).toContain(packaging.addonsInstall('arm64'));
    }
  });

  it("the npm command for another architecture's sharp packages pins package-lock.json's versions and forces past npm's platform check", () => {
    const { packages } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package-lock.json'), 'utf8')) as Record<string, Record<string, { version: string }>>;
    const sharp = packages['node_modules/@img/sharp-darwin-arm64'].version;
    const libvips = packages['node_modules/@img/sharp-libvips-darwin-arm64'].version;
    expect(packaging.sharpPackages('arm64')).toEqual([`@img/sharp-darwin-arm64@${sharp}`, `@img/sharp-libvips-darwin-arm64@${libvips}`]);
    expect(packaging.addonsInstall('arm64')).toBe(
      `npm install --no-save --ignore-scripts --force --os=darwin --cpu=arm64 @img/sharp-darwin-arm64@${sharp} @img/sharp-libvips-darwin-arm64@${libvips}`,
    );
    expect(packaging.addonsInstall('x64')).toMatch(/^npm install --no-save --ignore-scripts --force --os=darwin --cpu=x64 @img\/sharp-darwin-x64@\d+\.\d+\.\d+ @img\/sharp-libvips-darwin-x64@\d+\.\d+\.\d+$/);
  });

  const failure = (arch: string) => {
    try {
      packaging.checkNativeBinaries(arch, { nodeModules });
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  };

  it("an arm64 build needs exactly the Apple silicon set: the ONNX Runtime addon and sharp's two arm64 packages", () => {
    expect(packaging.nativeBinaries('arm64')).toEqual([
      'onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node',
      '@img/sharp-darwin-arm64/package.json',
      '@img/sharp-libvips-darwin-arm64/package.json',
    ]);
    install('arm64');
    expect(() => packaging.checkNativeBinaries('arm64', { nodeModules })).not.toThrow();
  });

  it("on an Intel runner after npm ci (sharp's x64 packages, the ORT arm64 addon) an arm64 build names sharp's arm64 packages and the npm command", () => {
    install('x64');
    fs.rmSync(path.join(nodeModules, 'onnxruntime-node', 'bin', 'napi-v6', 'darwin', 'x64'), { recursive: true });
    for (const file of packaging.nativeBinaries('arm64').filter((one) => one.startsWith('onnxruntime-node'))) {
      fs.mkdirSync(path.dirname(path.join(nodeModules, file)), { recursive: true });
      fs.writeFileSync(path.join(nodeModules, file), 'x');
    }
    const message = failure('arm64');
    expect(message).toContain("The arm64 build needs native binaries that aren't in node_modules:");
    expect(message).toContain('  node_modules/@img/sharp-darwin-arm64/package.json');
    expect(message).toContain('  node_modules/@img/sharp-libvips-darwin-arm64/package.json');
    expect(message).not.toContain('onnxruntime_binding.node');
    expect(message).toContain(packaging.addonsInstall('arm64'));
    expect(message).not.toContain('--cpu=x64');
    install('arm64');
    expect(() => packaging.checkNativeBinaries('arm64', { nodeModules })).not.toThrow();
  });

  it('an arm64 build without the ONNX Runtime addon says to run npm ci again', () => {
    install('arm64');
    fs.rmSync(path.join(nodeModules, 'onnxruntime-node'), { recursive: true });
    const message = failure('arm64');
    expect(message).toContain('  node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node');
    expect(message).toContain('npm ci');
  });

  it('a universal build needs both sets and says what is missing and how to get it', () => {
    install('arm64');
    expect(() => packaging.checkNativeBinaries('x64', { nodeModules })).toThrow(/darwin\/x64\/onnxruntime_binding\.node/);
    const message = failure('universal');
    expect(message).toContain('universal build needs native binaries');
    expect(message).toContain('node_modules/onnxruntime-node/bin/napi-v6/darwin/x64/onnxruntime_binding.node');
    expect(message).toContain('@img/sharp-darwin-x64');
    expect(message).toContain(packaging.addonsInstall('x64'));
    expect(message).toContain('--arch arm64');
    expect(message).not.toContain('darwin/arm64/onnxruntime_binding.node');
    install('x64');
    expect(() => packaging.checkNativeBinaries('universal', { nodeModules })).not.toThrow();
  });
});

describe("release.js's command line", () => {
  it('builds for Apple silicon alone unless --arch says universal', () => {
    expect(release.DEFAULT_ARCH).toBe('arm64');
    expect(release.ARCHES).toEqual(['arm64', 'universal']);
    expect(release.parseArgs([])).toEqual({ target: 'production', arch: 'arm64', unsigned: false, requireSigned: false });
    expect(release.parseArgs(['development', '--unsigned'])).toEqual({ target: 'development', arch: 'arm64', unsigned: true, requireSigned: false });
    expect(release.parseArgs(['--arch', 'universal', 'development', '--require-signed'])).toEqual({ target: 'development', arch: 'universal', unsigned: false, requireSigned: true });
  });

  it("never reads --arch's value as the target, wherever it comes", () => {
    expect(release.parseArgs(['--arch', 'arm64']).target).toBe('production');
    expect(release.parseArgs(['production', '--require-signed', '--arch', 'arm64'])).toMatchObject({ target: 'production', arch: 'arm64' });
    expect(release.parseArgs(['--arch', 'universal', 'production'])).toMatchObject({ target: 'production', arch: 'universal' });
  });

  it('refuses any other architecture, or none after --arch', () => {
    expect(() => release.parseArgs(['--arch', 'x64'])).toThrow('--arch must be arm64 or universal, not "x64".');
    expect(() => release.parseArgs(['--arch', 'ARM64'])).toThrow(/--arch must be arm64 or universal/);
    expect(() => release.parseArgs(['production', '--arch'])).toThrow(/--arch must be arm64 or universal/);
  });
});

describe('the web build', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'package-web-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is staged under its resource name, as the app reads it, and goes into the bundle as an extra resource', () => {
    const web = path.join(dir, 'build-mac');
    fs.mkdirSync(path.join(web, 'static'), { recursive: true });
    fs.writeFileSync(path.join(web, 'index.html'), '<title>App</title>');
    fs.writeFileSync(path.join(web, 'static', 'main.js'), '1');
    const staged = packaging.stageWebBuild('production', web, { stageRoot: path.join(dir, 'out') })!;
    expect(path.basename(staged)).toBe(packaging.WEB_BUILD_RESOURCE);
    expect(packaging.WEB_BUILD_RESOURCE).toBe(WEB_BUILD_RESOURCE);
    expect(fs.readFileSync(path.join(staged, 'index.html'), 'utf8')).toBe('<title>App</title>');
    expect(fs.existsSync(path.join(staged, 'static', 'main.js'))).toBe(true);
    expect(packaging.packagerOptions('production', { webBuild: staged }).extraResource).toEqual([staged]);
    expect(packaging.packagerOptions('production').extraResource).toBeUndefined();
  });

  it('is required for a production build, and a folder without index.html is refused', () => {
    expect(() => packaging.stageWebBuild('production', null, { log: () => undefined })).toThrow(/--web <dir>/);
    expect(() => packaging.stageWebBuild('development', dir, { stageRoot: path.join(dir, 'out') })).toThrow(/no index.html/);
  });

  it.each(['local', 'development', 'prod-local'])('may be left out of a %s build for now, with a note', (target) => {
    const log = jest.fn();
    expect(packaging.stageWebBuild(target, undefined, { log })).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/no web build given/));
  });

  it('comes from --web or GENFLOWLY_WEB_BUILD_DIR, after the target', () => {
    expect(packaging.parseArgs([], {})).toEqual({ target: 'local', web: null });
    expect(packaging.parseArgs(['development', '--web', '/w'], {})).toEqual({ target: 'development', web: '/w' });
    expect(packaging.parseArgs(['--web=/w', 'production'], {})).toEqual({ target: 'production', web: '/w' });
    expect(packaging.parseArgs(['local'], { GENFLOWLY_WEB_BUILD_DIR: '/env' })).toEqual({ target: 'local', web: '/env' });
    expect(packaging.parseArgs(['--web', '/w'], { GENFLOWLY_WEB_BUILD_DIR: '/env' })).toEqual({ target: 'local', web: '/w' });
  });
});

describe("the release's files", () => {
  it('are named by version, the ZIP the updater installs and the DMG people download', () => {
    expect(release.releaseFiles('0.2.1')).toEqual({ zip: 'Unbiase Code-0.2.1.zip', dmg: 'Unbiase Code-0.2.1.dmg' });
  });

  it("default to package.json's version", () => {
    expect(release.releaseFiles()).toEqual({ zip: `Unbiase Code-${version}.zip`, dmg: `Unbiase Code-${version}.dmg` });
  });

  it("carry a development release's own name", () => {
    expect(release.releaseFiles('0.2.1', 'development')).toEqual({ zip: 'Unbiase Code Dev-0.2.1.zip', dmg: 'Unbiase Code Dev-0.2.1.dmg' });
  });
});

describe("each target's name", () => {
  it.each(BUILD_TARGETS)('%s: the bundle is named as the running app names itself', (target) => {
    expect(packaging.appName(target)).toBe(targetAppName(productName, target));
    expect(packaging.packagerOptions(target).name).toBe(packaging.appName(target));
  });

  it('lets a development build install next to the production one', () => {
    expect(new Set(BUILD_TARGETS.map((target) => packaging.packagerOptions(target).name)).size).toBe(BUILD_TARGETS.length);
    expect(packaging.packagerOptions('production').name).toBe('Unbiase Code');
  });
});

describe('signing', () => {
  it('signs and notarizes only when given an identity and a key', () => {
    const plain = packaging.packagerOptions('production');
    expect(plain.osxSign).toBeUndefined();
    expect(plain.osxNotarize).toBeUndefined();
    const key = { appleApiKey: '/k.p8', appleApiKeyId: 'K', appleApiIssuer: 'I' };
    const signed = packaging.packagerOptions('production', { sign: { identity: 'Developer ID Application: X (FQ229A9NBM)' }, notarize: key });
    expect(signed.osxSign!.identity).toBe('Developer ID Application: X (FQ229A9NBM)');
    expect(signed.osxSign!.optionsForFile('/any/file')).toEqual({ hardenedRuntime: true, entitlements: packaging.ENTITLEMENTS });
    expect(signed.osxNotarize).toEqual(key);
  });

  it('grants only JIT, which Electron needs under the hardened runtime', () => {
    execFileSync('plutil', ['-lint', packaging.ENTITLEMENTS]);
    const keys = execFileSync('plutil', ['-convert', 'json', '-o', '-', packaging.ENTITLEMENTS]).toString();
    expect(JSON.parse(keys)).toEqual({ 'com.apple.security.cs.allow-jit': true });
    expect(fs.readFileSync(packaging.ENTITLEMENTS, 'utf8')).not.toMatch(/app-sandbox/);
  });

  it("finds our team's Developer ID, not another team's or a development certificate", () => {
    const listed = [
      '  1) ABC "Apple Development: Neel Kirit (4S8PY8Y4NB)"',
      '  2) DEF "Apple Distribution: Neel Kirit (FQ229A9NBM)"',
      '  3) GHI "Developer ID Application: Someone Else (ZZZZZZZZZZ)"',
      '  4) JKL "Developer ID Application: Neel Kirit (FQ229A9NBM)"',
      '     4 valid identities found',
    ].join('\n');
    expect(release.pickIdentity(listed)).toBe('Developer ID Application: Neel Kirit (FQ229A9NBM)');
    expect(release.pickIdentity(listed.split('\n').slice(0, 3).join('\n'))).toBeNull();
  });

  it('notarizes only with all three parts of the API key', () => {
    const env = { APPLE_API_KEY: '/k.p8', APPLE_API_KEY_ID: 'K', APPLE_API_ISSUER: 'I' };
    expect(release.notarizeCredentials(env)).toEqual({ appleApiKey: '/k.p8', appleApiKeyId: 'K', appleApiIssuer: 'I' });
    expect(release.notarizeCredentials({ ...env, APPLE_API_ISSUER: undefined })).toBeNull();
  });
});

describe("the prod-local build's icon", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { targetIcon, ICON } = require('../scripts/targetIcon.js') as { targetIcon(target: string, options?: { source?: string; outDir?: string }): string; ICON: string };
  const space = (png: string) => /space: (\w+)/.exec(execFileSync('sips', ['-g', 'space', png], { encoding: 'utf8' }))?.[1];

  it('is the app icon in grayscale, with its transparency, so the Dock tells it from the installed app; the other targets keep the icon', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icons-'));
    const gray = targetIcon('prod-local', { outDir });
    expect(gray).toBe(path.join(outDir, 'prod-local.icns'));
    expect(fs.statSync(gray).size).toBeGreaterThan(0);
    const iconset = path.join(outDir, 'check.iconset');
    execFileSync('iconutil', ['-c', 'iconset', gray, '-o', iconset]);
    const png = path.join(iconset, 'icon_128x128.png');
    expect(space(png)).toBe('Gray');
    expect(execFileSync('sips', ['-g', 'hasAlpha', png], { encoding: 'utf8' })).toMatch(/hasAlpha: yes/);
    const again = fs.statSync(gray).mtimeMs;
    expect(targetIcon('prod-local', { outDir })).toBe(gray);
    expect(fs.statSync(gray).mtimeMs).toBe(again);
    for (const target of ['production', 'development', 'local']) expect(targetIcon(target, { outDir })).toBe(ICON);
    expect(packaging.packagerOptions('production').icon).toBe(ICON);
    expect(packaging.packagerOptions('prod-local', { icon: gray }).icon).toBe(gray);
    fs.rmSync(outDir, { recursive: true, force: true });
  });
});
