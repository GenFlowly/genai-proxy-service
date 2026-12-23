import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { prepareDevApp, appEnv, BUNDLE_ID } = require('../scripts/devApp.js') as {
  prepareDevApp(options: { electronApp: string; icon: string; devDir: string; name?: string; sign?: boolean }): string;
  appEnv(env: Record<string, string | undefined>): Record<string, string | undefined>;
  BUNDLE_ID: string;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { productName } = require('../package.json') as { productName: string };
import { APP_NAME } from '../src/main/config';

const read = (plist: string, key: string) => execFileSync('plutil', ['-extract', key, 'raw', plist]).toString().trim();

/** A stand-in for Electron.app: an Info.plist, an icon and an executable. */
function fakeElectron(dir: string, version = '45.7.0'): string {
  const app = path.join(dir, 'Electron.app');
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(app, 'Contents', 'Resources'), { recursive: true });
  const info = path.join(app, 'Contents', 'Info.plist');
  execFileSync('plutil', ['-create', 'xml1', info]);
  for (const [key, value] of [['CFBundleName', 'Electron'], ['CFBundleIdentifier', 'com.github.Electron'],
    ['CFBundleIconFile', 'electron.icns'], ['CFBundleVersion', version]]) {
    execFileSync('plutil', ['-insert', key, '-string', value, info]);
  }
  fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'electron.icns'), 'electron icon');
  fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'Electron'), '#!/bin/sh\n', { mode: 0o755 });
  return app;
}

describe('the dev app', () => {
  let dir: string;
  let electronApp: string;
  let icon: string;
  let devDir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-app-'));
    electronApp = fakeElectron(dir);
    icon = path.join(dir, 'icon.icns');
    fs.writeFileSync(icon, 'our icon');
    devDir = path.join(dir, '.dev-app');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is a copy of Electron with our name, bundle ID and icon', () => {
    const executable = prepareDevApp({ electronApp, icon, devDir, name: 'Unbiase Code', sign: false });
    const app = path.join(devDir, 'Unbiase Code.app');
    expect(executable).toBe(path.join(app, 'Contents', 'MacOS', 'Electron'));
    const info = path.join(app, 'Contents', 'Info.plist');
    expect(read(info, 'CFBundleName')).toBe('Unbiase Code');
    expect(read(info, 'CFBundleDisplayName')).toBe('Unbiase Code');
    expect(read(info, 'CFBundleIdentifier')).toBe(BUNDLE_ID);
    expect(read(info, 'CFBundleIconFile')).toBe('app.icns');
    expect(fs.readFileSync(path.join(app, 'Contents', 'Resources', 'app.icns'), 'utf8')).toBe('our icon');
    expect(read(path.join(electronApp, 'Contents', 'Info.plist'), 'CFBundleName')).toBe('Electron');
  });

  it('is kept while nothing changed, and made again when Electron or the icon does', () => {
    const options = { electronApp, icon, devDir, name: 'Unbiase Code', sign: false };
    const app = path.join(devDir, 'Unbiase Code.app');
    prepareDevApp(options);
    const marker = path.join(app, 'kept');
    fs.writeFileSync(marker, '');
    prepareDevApp(options);
    expect(fs.existsSync(marker)).toBe(true);

    execFileSync('plutil', ['-replace', 'CFBundleVersion', '-string', '46.0.0', path.join(electronApp, 'Contents', 'Info.plist')]);
    prepareDevApp(options);
    expect(fs.existsSync(marker)).toBe(false);
    expect(read(path.join(app, 'Contents', 'Info.plist'), 'CFBundleVersion')).toBe('46.0.0');

    fs.writeFileSync(marker, '');
    fs.writeFileSync(icon, 'a new icon');
    prepareDevApp(options);
    expect(fs.readFileSync(path.join(app, 'Contents', 'Resources', 'app.icns'), 'utf8')).toBe('a new icon');
  });
});

describe("the dev app's environment", () => {
  it('runs the app hidden unless GENFLOWLY_VISIBLE=1 asks for the window (UA-466)', () => {
    expect(appEnv({ PATH: '/bin' })).toEqual({ PATH: '/bin', GENFLOWLY_HIDDEN: '1' });
    expect(appEnv({ PATH: '/bin', GENFLOWLY_VISIBLE: '1' })).toEqual({ PATH: '/bin', GENFLOWLY_VISIBLE: '1' });
  });
});

describe('the app name', () => {
  it('is the same in package.json, which names the packaged app, and in the app', () => {
    expect(productName).toBe('Unbiase Code');
    expect(APP_NAME).toBe(productName);
  });
});
