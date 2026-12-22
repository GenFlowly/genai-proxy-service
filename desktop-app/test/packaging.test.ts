import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { BUILD_TARGETS } from '../src/main/config';
import { targetAppName } from '../src/main/buildTarget';

interface PackagerOptions {
  [key: string]: unknown;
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
  FUSES: Record<string, boolean>;
  bundleId(target: string): string;
  appName(target: string): string;
  ENTITLEMENTS: string;
  TEAM_ID: string;
};
const release = require('../scripts/release.js') as {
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
      extendInfo: { LSMinimumSystemVersion: '13.0', ITSAppUsesNonExemptEncryption: false, ElectronTeamID: 'FQ229A9NBM' },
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
  const ignored = (file: string) => packaging.packagerOptions('production').ignore.some((pattern: RegExp) => pattern.test(file));

  it.each(['/src/main/main.ts', '/test/e2e/app.ts', '/scripts/release.js', '/distribution/entitlements.mac.plist',
    '/.dev-app/Unbiase Code.app', '/out/release', '/README.md', '/release-notes.json', '/tsconfig.json', '/jest.config.js'])('leaves out %s', (file) => {
    expect(ignored(file)).toBe(true);
  });

  it.each(['/dist/main/main.js', '/package.json', '/assets/icon.png', '/node_modules/x/index.js'])('keeps %s', (file) => {
    expect(ignored(file)).toBe(false);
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
