import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

interface Release {
  version: string;
  build: string;
  pubDate: string;
  notes: string;
  zip: string;
  dmg: string;
}

interface Manifest {
  [key: string]: unknown;
  currentRelease: string;
  minimumVersion?: string;
  releases: Release[];
}

/* eslint-disable @typescript-eslint/no-require-imports */
const manifest = require('../scripts/manifest.js') as {
  compareVersions(a: string, b: string): number;
  isVersion(value: unknown): boolean;
  addRelease(current: unknown, release: Partial<Release>, options?: { minimumVersion?: string }): Manifest;
  releaseDate(now?: Date): string;
  cli(argv: string[], options?: { now?: Date; log?: (line: string) => void }): Manifest;
};
/* eslint-enable @typescript-eslint/no-require-imports */

const release = (version: string, extra: Partial<Release> = {}): Release => ({
  version,
  build: '57',
  pubDate: '2026-12-22T10:00:00Z',
  notes: 'Updates now arrive inside the app.',
  zip: `${version}/Unbiase Code-${version}.zip`,
  dmg: `${version}/Unbiase Code-${version}.dmg`,
  ...extra,
});

const published: Manifest = {
  currentRelease: '0.2.1',
  minimumVersion: '0.2.0',
  releases: [release('0.2.1'), release('0.2.0', { build: '50' })],
};

describe('compareVersions', () => {
  it.each([
    ['0.2.1', '0.2.1', 0],
    ['0.2.10', '0.2.9', 1],
    ['0.10.0', '0.9.9', 1],
    ['10.0.0', '9.99.99', 1],
    ['1.2.3', '1.10.0', -1],
    ['0.0.9', '0.1.0', -1],
  ])('%s against %s is %i', (a, b, sign) => {
    expect(Math.sign(manifest.compareVersions(a, b))).toBe(sign);
  });

  it.each(['0.2', '0.2.1.4', 'v0.2.1', '0.2.x', '00.2.1', '0.02.1', '0.2.1-beta', ' 0.2.1', ''])('refuses "%s"', (bad) => {
    expect(manifest.isVersion(bad)).toBe(false);
    expect(() => manifest.compareVersions(bad, '0.2.1')).toThrow(/isn't major\.minor\.patch/);
  });
});

describe('addRelease', () => {
  it('starts the manifest with the first release', () => {
    expect(manifest.addRelease(null, release('0.2.0'))).toEqual({
      currentRelease: '0.2.0',
      releases: [release('0.2.0')],
    });
  });

  it('puts a new release first and makes it the current one, keeping the others', () => {
    const next = manifest.addRelease(published, release('0.3.0', { build: '60' }));
    expect(next.currentRelease).toBe('0.3.0');
    expect(next.releases.map((listed) => listed.version)).toEqual(['0.3.0', '0.2.1', '0.2.0']);
    expect(next.releases[0]).toEqual(release('0.3.0', { build: '60' }));
    expect(next.releases[1]).toEqual(published.releases[0]);
  });

  it('leaves the manifest it was given alone', () => {
    const before = JSON.stringify(published);
    manifest.addRelease(published, release('0.3.0'), { minimumVersion: '0.3.0' });
    expect(JSON.stringify(published)).toBe(before);
  });

  it('keeps the releases newest first, number by number', () => {
    const next = manifest.addRelease(
      { currentRelease: '0.9.0', releases: [release('0.2.0'), release('0.9.0'), release('0.10.0')] },
      release('0.10.1'),
    );
    expect(next.releases.map((listed) => listed.version)).toEqual(['0.10.1', '0.10.0', '0.9.0', '0.2.0']);
  });

  it('refuses a version already released', () => {
    expect(() => manifest.addRelease(published, release('0.2.0'))).toThrow('0.2.0 is already released');
    expect(() => manifest.addRelease(published, release('0.2.1'))).toThrow('0.2.1 is already released');
  });

  it('refuses a version below the current release', () => {
    const current = { currentRelease: '0.2.1', releases: [release('0.2.1'), release('0.1.0')] };
    expect(() => manifest.addRelease(current, release('0.2.0'))).toThrow('0.2.0 is not above the current release 0.2.1');
  });

  it('measures against the newest listed release too, when the current release lags', () => {
    const lagging = { currentRelease: '0.2.0', releases: [release('0.2.5'), release('0.2.0')] };
    expect(() => manifest.addRelease(lagging, release('0.2.3'))).toThrow('not above the current release 0.2.5');
  });

  it('compares two-digit parts as numbers', () => {
    const current = { currentRelease: '0.9.0', releases: [release('0.9.0')] };
    expect(manifest.addRelease(current, release('0.10.0')).currentRelease).toBe('0.10.0');
    const later = { currentRelease: '0.10.0', releases: [release('0.10.0')] };
    expect(() => manifest.addRelease(later, release('0.9.9'))).toThrow('not above');
  });

  it.each(['0.3', 'v0.3.0', '0.3.0-beta', '0.03.0', ''])('refuses the version "%s"', (bad) => {
    expect(() => manifest.addRelease(published, release(bad))).toThrow(/isn't major\.minor\.patch/);
  });

  it.each(['', '   ', undefined])('needs notes (%p)', (notes) => {
    expect(() => manifest.addRelease(published, { ...release('0.3.0'), notes })).toThrow('The release needs notes.');
  });

  it('trims the notes', () => {
    expect(manifest.addRelease(null, release('0.3.0', { notes: '  Faster.\n' })).releases[0].notes).toBe('Faster.');
  });

  it('needs a build number, a date and both keys', () => {
    expect(() => manifest.addRelease(null, release('0.3.0', { build: '' }))).toThrow('needs a build number');
    expect(() => manifest.addRelease(null, release('0.3.0', { build: 'abc' }))).toThrow("isn't a number");
    expect(() => manifest.addRelease(null, release('0.3.0', { pubDate: 'soon' }))).toThrow("isn't a date");
    expect(() => manifest.addRelease(null, release('0.3.0', { zip: '' }))).toThrow("needs the ZIP's key");
    expect(() => manifest.addRelease(null, release('0.3.0', { dmg: ' ' }))).toThrow("needs the DMG's key");
  });

  describe('the minimum version', () => {
    it.each([undefined, '', '  '])('stays as it was when the input is %p', (minimumVersion) => {
      expect(manifest.addRelease(published, release('0.3.0'), { minimumVersion }).minimumVersion).toBe('0.2.0');
    });

    it('stays absent when there was none and none is given', () => {
      const next = manifest.addRelease({ currentRelease: '0.2.0', releases: [release('0.2.0')] }, release('0.3.0'));
      expect(next).not.toHaveProperty('minimumVersion');
    });

    it('rises when given', () => {
      expect(manifest.addRelease(published, release('0.3.0'), { minimumVersion: '0.2.1' }).minimumVersion).toBe('0.2.1');
    });

    it('may be the new version itself', () => {
      expect(manifest.addRelease(published, release('0.3.0'), { minimumVersion: '0.3.0' }).minimumVersion).toBe('0.3.0');
    });

    it('can be set on the first release', () => {
      expect(manifest.addRelease(null, release('0.2.0'), { minimumVersion: '0.1.0' }).minimumVersion).toBe('0.1.0');
    });

    it('is refused above the new version', () => {
      expect(() => manifest.addRelease(published, release('0.3.0'), { minimumVersion: '0.3.1' }))
        .toThrow('The minimum version 0.3.1 is above the release 0.3.0.');
      expect(() => manifest.addRelease(published, release('0.9.0'), { minimumVersion: '0.10.0' })).toThrow('is above the release');
    });

    it('is refused when the one kept is above the new version', () => {
      const ahead = { currentRelease: '0.2.1', minimumVersion: '0.5.0', releases: [release('0.2.1')] };
      expect(() => manifest.addRelease(ahead, release('0.3.0'))).toThrow('The minimum version 0.5.0 is above the release 0.3.0.');
    });

    it.each(['0.3', 'latest', 'v0.2.0'])('is refused when malformed (%s)', (minimumVersion) => {
      expect(() => manifest.addRelease(published, release('0.3.0'), { minimumVersion }))
        .toThrow(/minimum version .* isn't major\.minor\.patch/);
    });
  });

  describe('a broken manifest from the bucket stops the release instead of being replaced', () => {
    it.each([
      ['not an object', [], 'not a JSON object'],
      ['no releases list', { currentRelease: '0.2.0' }, 'no "releases" list'],
      ['a bad current release', { currentRelease: 'x', releases: [] }, 'currentRelease in releases.json'],
      ['a bad minimum', { currentRelease: '0.2.0', minimumVersion: '1', releases: [] }, 'minimumVersion in releases.json'],
      ['a bad listed version', { currentRelease: '0.2.0', releases: [{ version: '0.2' }] }, "releases.json's release 1"],
    ])('%s', (_name, broken, message) => {
      expect(() => manifest.addRelease(broken, release('0.3.0'))).toThrow(message);
    });
  });
});

describe('releaseDate', () => {
  it('is UTC to the second', () => {
    expect(manifest.releaseDate(new Date('2026-12-22T10:00:00.123Z'))).toBe('2026-12-22T10:00:00Z');
  });
});

describe('the command line', () => {
  let dir: string;
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const NOW = new Date('2026-12-22T10:00:00.500Z');
  const add = (...args: string[]) => manifest.cli(['add', ...args], { now: NOW, log });
  const fields = (version: string, notes = 'Updates now arrive inside the app.') => [
    '--version', version, '--build', '57', '--notes', notes,
    '--zip', `${version}/Unbiase Code-${version}.zip`, '--dmg', `${version}/Unbiase Code-${version}.dmg`,
  ];
  const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-test-'));
    lines.length = 0;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('writes the first release when --in names no file', () => {
    const out = path.join(dir, 'new.json');
    add('--in', path.join(dir, 'missing.json'), '--out', out, ...fields('0.2.0'));
    expect(read(out)).toEqual({ currentRelease: '0.2.0', releases: [release('0.2.0')] });
    expect(lines).toEqual([`${out}: 0.2.0 (the first release).`]);
  });

  it('adds to the manifest it reads, with the minimum, and the release dated now', () => {
    const old = path.join(dir, 'old.json');
    const out = path.join(dir, 'new.json');
    add('--in', old, '--out', old, ...fields('0.2.0'));
    add('--in', old, '--out', out, ...fields('0.2.1'), '--minimum', '0.2.0');
    const written = read(out);
    expect(written).toEqual({
      currentRelease: '0.2.1',
      minimumVersion: '0.2.0',
      releases: [release('0.2.1', { pubDate: '2026-12-22T10:00:00Z' }), release('0.2.0')],
    });
    expect(fs.readFileSync(out, 'utf8')).toBe(`${JSON.stringify(written, null, 2)}\n`);
    expect(lines[1]).toBe(`${out}: 0.2.1 (after 0.2.0, minimum 0.2.0).`);
  });

  it('keeps the minimum when --minimum is empty, as the workflow passes it', () => {
    const file = path.join(dir, 'releases.json');
    add('--in', file, '--out', file, ...fields('0.2.0'), '--minimum', '0.1.0');
    add('--in', file, '--out', file, ...fields('0.2.1'), '--minimum', '');
    expect(read(file).minimumVersion).toBe('0.1.0');
  });

  it('takes the date from --pub-date', () => {
    const out = path.join(dir, 'new.json');
    add('--out', out, ...fields('0.2.0'), '--pub-date', '2026-12-23T08:00:00Z');
    expect(read(out).releases[0].pubDate).toBe('2026-12-23T08:00:00Z');
  });

  it('checks without writing on --dry-run', () => {
    const file = path.join(dir, 'releases.json');
    add('--in', file, '--out', file, ...fields('0.2.0'));
    const before = fs.readFileSync(file, 'utf8');
    add('--in', file, '--dry-run', ...fields('0.2.1'));
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(lines[1]).toBe('0.2.1 can be released (after 0.2.0).');
    expect(() => add('--in', file, '--dry-run', ...fields('0.2.0'))).toThrow('0.2.0 is already released');
    expect(() => add('--in', file, '--dry-run', ...fields('0.2.1', ''))).toThrow('needs notes');
  });

  it('writes nothing when the release is refused', () => {
    const file = path.join(dir, 'releases.json');
    const out = path.join(dir, 'new.json');
    add('--in', file, '--out', file, ...fields('0.2.0'));
    expect(() => add('--in', file, '--out', out, ...fields('0.1.9'))).toThrow('not above the current release 0.2.0');
    expect(fs.existsSync(out)).toBe(false);
  });

  it('says so when --in is not JSON', () => {
    const file = path.join(dir, 'releases.json');
    fs.writeFileSync(file, '<Error>AccessDenied</Error>');
    expect(() => add('--in', file, '--dry-run', ...fields('0.2.0'))).toThrow(`${file} isn't JSON`);
  });

  it('refuses unknown commands, unknown options, missing values and no output', () => {
    expect(() => manifest.cli(['remove'], { log })).toThrow('Usage');
    expect(() => add('--dry-run', '--colour', 'blue', ...fields('0.2.0'))).toThrow('Unknown option --colour');
    expect(() => add('--dry-run', ...fields('0.2.0'), '--minimum')).toThrow('--minimum needs a value');
    expect(() => add(...fields('0.2.0'))).toThrow('Give --out new.json, or --dry-run.');
    expect(() => add('--dry-run', 'stray', ...fields('0.2.0'))).toThrow('Unexpected argument "stray"');
  });

  it('runs as a script and exits non-zero with the reason', () => {
    const script = path.join(__dirname, '..', 'scripts', 'manifest.js');
    const file = path.join(dir, 'releases.json');
    const ok = spawnSync(process.execPath, [script, 'add', '--in', file, '--out', file, ...fields('0.2.0')], { encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(read(file).currentRelease).toBe('0.2.0');
    const again = spawnSync(process.execPath, [script, 'add', '--in', file, '--dry-run', ...fields('0.2.0')], { encoding: 'utf8' });
    expect(again.status).toBe(1);
    expect(again.stderr).toContain('0.2.0 is already released. Bump "version" in desktop-app/package.json.');
  });
});
