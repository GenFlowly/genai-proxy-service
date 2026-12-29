import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

interface Release {
  version: string;
  build: string;
  pubDate: string;
  commit?: string;
  arch?: string;
  minimumMacOS?: string;
  engine?: string;
  notes?: string;
  zip: string;
  sha256?: string;
  dmg: string;
}

interface Manifest {
  [key: string]: unknown;
  currentRelease?: string;
  minimumVersion?: string;
  releases: Release[];
  models?: Record<string, unknown>[];
}

/* eslint-disable @typescript-eslint/no-require-imports */
const manifest = require('../scripts/manifest.js') as {
  ARCHES: string[];
  ARCH_NOTE: string;
  compareVersions(a: string, b: string): number;
  isVersion(value: unknown): boolean;
  addRelease(current: unknown, release: Partial<Release>, options?: { minimumVersion?: string; requireSha256?: boolean }): Manifest;
  addModel(current: unknown, entry: unknown, options?: { packageKey?: string; pubDate?: string }): Manifest;
  addEngine(current: unknown, entry: unknown, options?: { packageKey?: string; pubDate?: string }): Manifest;
  isReleased(current: unknown, version: string): boolean;
  nextVersion(current: unknown, floor: string): string;
  lastCommit(current: unknown): string;
  notesFor(notesFile: unknown, version: string): { notes?: unknown; minimumVersion?: unknown };
  notesForArch(notes: unknown, arch: string): string;
  notesFromCommits(messages: string[], max?: number): string;
  unreachedNotes(notesFile: unknown, version: string): string[];
  releaseDate(now?: Date): string;
  fileSha256(file: string): string;
  cli(argv: string[], options?: { now?: Date; log?: (line: string) => void; readInput?: () => string; lowestEngine?: string }): Manifest | boolean | string;
};
/* eslint-enable @typescript-eslint/no-require-imports */

const NOTE = 'Requires a Mac with Apple silicon.';
/** A built zip's SHA-256, as `add` computes it from --zip-file. */
const ZIP_SHA = 'e'.repeat(64);

const release = (version: string, extra: Partial<Release> = {}): Release => ({
  version,
  build: '57',
  pubDate: '2026-12-22T10:00:00Z',
  arch: 'arm64',
  minimumMacOS: '14.0',
  notes: 'Updates now arrive inside the app.',
  zip: `${version}/Unbiase Code-${version}.zip`,
  sha256: ZIP_SHA,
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

  it.each(['', '   ', undefined])('leaves out notes that are empty (%p): the toast then names only the version', (notes) => {
    expect(manifest.addRelease(published, { ...release('0.3.0'), notes }).releases[0]).not.toHaveProperty('notes');
  });

  it('trims the notes', () => {
    expect(manifest.addRelease(null, release('0.3.0', { notes: '  Faster.\n' })).releases[0].notes).toBe('Faster.');
  });

  describe('the arch', () => {
    it('is arm64 unless given: every release since 2026-12-23 is for Apple silicon only', () => {
      expect(manifest.ARCHES).toEqual(['arm64', 'universal']);
      expect(manifest.addRelease(null, { ...release('0.3.0'), arch: undefined }).releases[0].arch).toBe('arm64');
      expect(manifest.addRelease(null, release('0.3.0', { arch: 'universal' })).releases[0].arch).toBe('universal');
    });

    it('is written on the new entry only; older entries without one stay as they are, universal', () => {
      const universal = { version: '0.2.1', build: '57', pubDate: '2026-12-22T10:00:00Z', zip: 'z', dmg: 'd' };
      const next = manifest.addRelease({ currentRelease: '0.2.1', releases: [universal] }, release('0.3.0'));
      expect(next.releases[0].arch).toBe('arm64');
      expect(next.releases[1]).toEqual(universal);
      expect(next.releases[1]).not.toHaveProperty('arch');
    });

    it.each(['x64', 'ARM64', 'intel', '', ' arm64'])('is refused when it is "%s"', (arch) => {
      expect(() => manifest.addRelease(published, release('0.3.0', { arch }))).toThrow(`The arch "${arch}" isn't one of arm64, universal.`);
    });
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
      ['a bad listed arch', { currentRelease: '0.2.0', releases: [{ version: '0.2.0', arch: 'x64' }] }, "arch of releases.json's release 1"],
    ])('%s', (_name, broken, message) => {
      expect(() => manifest.addRelease(broken, release('0.3.0'))).toThrow(message);
    });
  });
});

describe('isReleased', () => {
  const current = { currentRelease: '0.2.1', releases: [release('0.2.1'), release('0.2.0')] };

  it('is true for a listed version, current or not', () => {
    expect(manifest.isReleased(current, '0.2.1')).toBe(true);
    expect(manifest.isReleased(current, '0.2.0')).toBe(true);
  });

  it('is false for a version not listed, and for the first release', () => {
    expect(manifest.isReleased(current, '0.2.2')).toBe(false);
    expect(manifest.isReleased(null, '0.2.0')).toBe(false);
  });

  it('refuses a malformed version or manifest', () => {
    expect(() => manifest.isReleased(current, 'v0.2.2')).toThrow('isn\'t major.minor.patch');
    expect(() => manifest.isReleased({ releases: [] }, '0.2.2')).toThrow('currentRelease');
  });
});

describe('notesFor', () => {
  const notesFile = {
    '0.2.0': { notes: 'Updates now arrive inside the app.', minimumVersion: '0.2.0' },
    '0.2.1': { notes: 'Fixes.' },
  };

  it('gives the version\'s notes and minimum', () => {
    expect(manifest.notesFor(notesFile, '0.2.0')).toEqual({ notes: 'Updates now arrive inside the app.', minimumVersion: '0.2.0' });
    expect(manifest.notesFor(notesFile, '0.2.1')).toEqual({ notes: 'Fixes.', minimumVersion: undefined });
  });

  it('gives nothing for a version it doesn\'t list', () => {
    expect(manifest.notesFor(notesFile, '0.2.2')).toEqual({});
    expect(manifest.notesFor(notesFile, 'constructor')).toEqual({});
  });

  it('refuses a file or entry of the wrong shape', () => {
    expect(() => manifest.notesFor([], '0.2.0')).toThrow('not a JSON object');
    expect(() => manifest.notesFor({ '0.2.0': 'Fixes.' }, '0.2.0')).toThrow('not an object with "notes"');
  });
});

describe('notesForArch', () => {
  it('ends an arm64 release\'s notes with the Apple silicon line, once', () => {
    expect(manifest.ARCH_NOTE).toBe(NOTE);
    expect(manifest.notesForArch('Faster.', 'arm64')).toBe(`Faster. ${NOTE}`);
    expect(manifest.notesForArch(`Faster. ${NOTE}`, 'arm64')).toBe(`Faster. ${NOTE}`);
    expect(manifest.notesForArch(`${NOTE} And faster.`, 'arm64')).toBe(`${NOTE} And faster.`);
  });

  it('is the line alone when there are no notes', () => {
    expect(manifest.notesForArch('', 'arm64')).toBe(NOTE);
    expect(manifest.notesForArch(undefined, 'arm64')).toBe(NOTE);
  });

  it('leaves a universal release\'s notes alone', () => {
    expect(manifest.notesForArch('  Faster.\n', 'universal')).toBe('Faster.');
    expect(manifest.notesForArch('', 'universal')).toBe('');
  });
});

describe('desktop-app/release-notes.json', () => {
  it('keys well-formed entries by version, each with notes and a minimum no higher than itself', () => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { version } = require('../package.json') as { version: string };
    const notesFile = require('../release-notes.json') as Record<string, unknown>;
    /* eslint-enable @typescript-eslint/no-require-imports */
    expect(manifest.isVersion(version)).toBe(true);
    for (const listed of Object.keys(notesFile)) {
      expect(manifest.isVersion(listed)).toBe(true);
      const { notes, minimumVersion } = manifest.notesFor(notesFile, listed);
      expect(typeof notes === 'string' && notes.trim()).toBeTruthy();
      if (minimumVersion !== undefined) expect(manifest.compareVersions(String(minimumVersion), listed)).toBeLessThanOrEqual(0);
    }
  });

  it('gives no notes for a minor or major above package.json\'s version, which no release would reach', () => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { version } = require('../package.json') as { version: string };
    const notesFile = require('../release-notes.json') as Record<string, unknown>;
    /* eslint-enable @typescript-eslint/no-require-imports */
    expect(manifest.unreachedNotes(notesFile, version)).toEqual([]);
  });
});

describe('unreachedNotes', () => {
  const notesFile = { '0.2.0': { notes: 'A.' }, '0.4.3': { notes: 'B.' }, '0.5.0': { notes: 'C.' }, '1.0.0': { notes: 'D.' }, '0.10.0': { notes: 'E.' } };

  it('lists the entries above the version\'s major and minor, lowest first', () => {
    expect(manifest.unreachedNotes(notesFile, '0.4.1')).toEqual(['0.5.0', '0.10.0', '1.0.0']);
    expect(manifest.unreachedNotes(notesFile, '0.10.2')).toEqual(['1.0.0']);
    expect(manifest.unreachedNotes(notesFile, '1.0.0')).toEqual([]);
  });

  it('leaves out a higher patch on the same line, which counting reaches', () => {
    expect(manifest.unreachedNotes(notesFile, '0.4.0')).not.toContain('0.4.3');
  });

  it('gives nothing for a malformed version, and refuses a file of the wrong shape', () => {
    expect(manifest.unreachedNotes(notesFile, 'next')).toEqual([]);
    expect(() => manifest.unreachedNotes([], '0.4.1')).toThrow('not a JSON object');
  });
});

describe('nextVersion', () => {
  it('is the floor, package.json\'s version, for the first release', () => {
    expect(manifest.nextVersion(null, '0.2.1')).toBe('0.2.1');
    expect(manifest.nextVersion(undefined, '1.0.0')).toBe('1.0.0');
  });

  it('is one patch above the current release', () => {
    expect(manifest.nextVersion(published, '0.2.1')).toBe('0.2.2');
    expect(manifest.nextVersion(published, '0.1.0')).toBe('0.2.2');
  });

  it('is the floor when package.json moved above the stage', () => {
    expect(manifest.nextVersion(published, '0.3.0')).toBe('0.3.0');
    expect(manifest.nextVersion(published, '1.0.0')).toBe('1.0.0');
  });

  it('counts from the newest listed release when the current release lags', () => {
    const lagging = { currentRelease: '0.2.0', releases: [release('0.2.5'), release('0.2.0')] };
    expect(manifest.nextVersion(lagging, '0.2.0')).toBe('0.2.6');
  });

  it('rolls the patch past 9 as a number', () => {
    expect(manifest.nextVersion({ currentRelease: '0.2.9', releases: [release('0.2.9')] }, '0.2.0')).toBe('0.2.10');
  });

  it('refuses a malformed floor or manifest', () => {
    expect(() => manifest.nextVersion(null, '0.2')).toThrow('version in desktop-app/package.json');
    expect(() => manifest.nextVersion({ currentRelease: '0.2.1' }, '0.2.1')).toThrow('no "releases" list');
  });
});

describe('lastCommit', () => {
  it('is the current release\'s commit', () => {
    const current = { currentRelease: '0.2.1', releases: [release('0.2.1', { commit: '8cd7b7cb' }), release('0.2.0', { commit: 'f7d9a639' })] };
    expect(manifest.lastCommit(current)).toBe('8cd7b7cb');
  });

  it('is empty for the first release or a release without one', () => {
    expect(manifest.lastCommit(null)).toBe('');
    expect(manifest.lastCommit(published)).toBe('');
  });
});

describe('the release\'s commit', () => {
  it('is kept, lower-cased, when given', () => {
    const next = manifest.addRelease(published, release('0.2.2', { commit: '8CD7B7CB7f7d9a639' }));
    expect(next.releases[0].commit).toBe('8cd7b7cb7f7d9a639');
  });

  it('is left out when empty, and refused when not a SHA', () => {
    expect(manifest.addRelease(published, release('0.2.2', { commit: '' })).releases[0]).not.toHaveProperty('commit');
    expect(() => manifest.addRelease(published, release('0.2.2', { commit: 'main' }))).toThrow('isn\'t a git SHA');
  });
});

describe('notesFromCommits', () => {
  const message = (subject: string, ...body: string[]) => [subject, '', ...body, '', 'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>'].join('\n');

  it('takes each message\'s Release-note line, as a sentence', () => {
    expect(manifest.notesFromCommits([
      message('fix(desktop): a local Build run\'s step names the agent (UA-555)', 'The step start now carries the workspace.', '', 'Release-note: the thinking panel names the coding agent, not a folder id'),
      message('feat(desktop): instructions answered on this Mac (UA-545)', 'Release-note: Instructions work on this Mac without an account.'),
    ])).toBe('The thinking panel names the coding agent, not a folder id. Instructions work on this Mac without an account.');
  });

  it('never uses a subject: a message without a Release-note line gives nothing', () => {
    expect(manifest.notesFromCommits([
      message('fix(desktop): a run stored before the step fix reads as a new one: its step\'s folder key is left out (UA-555)', 'Runs saved before 615332a9 keep the key.'),
      message('feat: review each run for learnings (UA-404)'),
      'Merge pull request #557 from GenFlowly/development',
    ])).toBe('');
  });

  it('reads the key in any case, keeps a note\'s own end, and removes issue ids', () => {
    expect(manifest.notesFromCommits([
      message('fix: x', 'release-note: Settings (in the app menu) opens in place (UA-12)'),
      message('feat: y', 'RELEASE-NOTE: Search finds your past runs (UA-409, UA-411)!'),
      message('feat: z', 'Release-note: Is it faster? Yes.'),
    ])).toBe('Settings (in the app menu) opens in place. Search finds your past runs! Is it faster? Yes.');
  });

  it('joins a note wrapped over lines, up to a blank line or the next trailer', () => {
    expect(manifest.notesFromCommits([
      ['fix: x', '', 'Release-note: Deleting a part from an instruction keeps', '  its text in place.', 'Co-Authored-By: someone'].join('\n'),
      ['fix: y', '', 'Release-note: Updates wait for a running import', 'to finish.', '', 'More about the change.'].join('\n'),
    ])).toBe('Deleting a part from an instruction keeps its text in place. Updates wait for a running import to finish.');
  });

  it('takes the newest three, once each, and skips an empty note', () => {
    const messages = ['a', 'a.', '', 'b', 'c', 'd'].map((note, i) => message(`fix: ${i}`, `Release-note: ${note}`));
    expect(manifest.notesFromCommits(messages)).toBe('A. B. C.');
    expect(manifest.notesFromCommits(messages, 1)).toBe('A.');
    expect(manifest.notesFromCommits([message('fix: x', 'Release-note:   (UA-1)')])).toBe('');
    for (const none of ['none', 'None.', 'n/a', 'none (UA-1)']) {
      expect(manifest.notesFromCommits([message('fix: x', `Release-note: ${none}`), message('fix: y', 'Release-note: None of the chats is lost')])).toBe('None of the chats is lost.');
    }
  });
});

describe('addModel (UA-476)', () => {
  const entry = (overrides: Record<string, unknown> = {}) => ({
    id: 'qwen3-embedding-0.6b', version: '1', name: 'Qwen3 Embedding 0.6B', dims: 1024, maxTokens: 32768, pooling: 'last', license: 'Apache-2.0',
    queryPrefix: 'Instruct: find\nQuery:', variants: { int8: 'onnx/model_quantized.onnx' },
    files: [{ path: 'onnx/model_quantized.onnx', size: 613527631, sha256: 'a'.repeat(64) }, { path: 'tokenizer.json', size: 11423705, sha256: 'b'.repeat(64) }],
    bytes: 625000000, sha256: 'c'.repeat(64), ...overrides,
  });
  const options = { packageKey: 'models/qwen3-embedding-0.6b/1/package.zip', pubDate: '2026-12-22T10:00:00Z' };

  it('lists the package under its key and date, next to the releases, which it leaves alone', () => {
    const next = manifest.addModel(published, entry(), options);
    expect(next.releases).toEqual(published.releases);
    expect(next.currentRelease).toBe('0.2.1');
    expect(next.models).toEqual([{ ...entry(), package: options.packageKey, pubDate: options.pubDate }]);
    expect(published).not.toHaveProperty('models');
  });

  it('replaces the model\'s earlier entry and keeps the others in id order', () => {
    const first = manifest.addModel(published, entry({ id: 'zz-model' }), options);
    const second = manifest.addModel(first, entry(), { ...options, packageKey: 'models/qwen3-embedding-0.6b/1/package.zip' });
    const third = manifest.addModel(second, entry({ version: '2', bytes: 1 }), { ...options, packageKey: 'models/qwen3-embedding-0.6b/2/package.zip' });
    expect(third.models!.map((m) => [m.id, m.version, m.package])).toEqual([
      ['qwen3-embedding-0.6b', '2', 'models/qwen3-embedding-0.6b/2/package.zip'],
      ['zz-model', '1', options.packageKey],
    ]);
  });

  it('needs a stage that has released the app: the proxy reads no manifest without a current release', () => {
    expect(() => manifest.addModel(null, entry(), options)).toThrow('release the app to this stage first');
    expect(() => manifest.addModel(undefined, entry(), options)).toThrow('release the app to this stage first');
  });

  it('refuses an entry missing what the Mac app checks a package with', () => {
    expect(() => manifest.addModel(published, entry({ id: '../x' }), options)).toThrow('has no id');
    expect(() => manifest.addModel(published, entry({ version: '' }), options)).toThrow('has no version');
    expect(() => manifest.addModel(published, entry({ pooling: 'max' }), options)).toThrow('pools with "max"');
    expect(() => manifest.addModel(published, entry({ files: [] }), options)).toThrow('lists no files');
    expect(() => manifest.addModel(published, entry({ files: [{ path: 'x', size: 1, sha256: 'short' }] }), options)).toThrow('needs a path, a size and a sha256');
    expect(() => manifest.addModel(published, entry({ bytes: 0 }), options)).toThrow('has no package size');
    expect(() => manifest.addModel(published, entry({ sha256: 'nope' }), options)).toThrow('has no package sha256');
    expect(() => manifest.addModel(published, entry({ dims: 0 }), options)).toThrow('has no dims');
    expect(() => manifest.addModel(published, entry({ variants: {} }), options)).toThrow('has no variants');
    expect(() => manifest.addModel(published, entry(), { ...options, packageKey: ' ' })).toThrow('has no package key');
    expect(() => manifest.addModel(published, entry(), { ...options, pubDate: 'soon' })).toThrow('has no date');
    expect(() => manifest.addModel(published, 'junk', options)).toThrow('has no id');
  });

  it('refuses a manifest whose models are malformed, and addRelease checks them too', () => {
    const broken = { ...published, models: [{ id: 'x' }] };
    expect(() => manifest.addModel(broken, entry(), options)).toThrow("releases.json's model 1 (x) has no version");
    expect(() => manifest.addRelease(broken, release('0.3.0'))).toThrow('has no version');
    expect(() => manifest.addRelease({ ...published, models: 'nope' }, release('0.3.0'))).toThrow('"models" is not a list');
    const kept = manifest.addRelease(manifest.addModel(published, entry(), options), release('0.3.0'));
    expect(kept.models).toHaveLength(1);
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
  /** The built zip of a version, a file of its own in the test's folder. */
  const zipFile = (version: string) => {
    const file = path.join(dir, `Unbiase Code-${version}.zip`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, `the zip of ${version}`);
    return file;
  };
  const shaOf = (version: string) => createHash('sha256').update(`the zip of ${version}`).digest('hex');
  const fields = (version: string, notes = 'Updates now arrive inside the app.') => [
    '--version', version, '--build', '57', '--notes', notes,
    '--zip', `${version}/Unbiase Code-${version}.zip`, '--zip-file', zipFile(version), '--dmg', `${version}/Unbiase Code-${version}.dmg`,
  ];
  const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest;
  /** What `add` writes for `fields(version)`: the release, arm64, its notes ending with the Apple silicon line. */
  const written = (version: string, extra: Partial<Release> = {}) => release(version, { notes: `Updates now arrive inside the app. ${NOTE}`, sha256: shaOf(version), ...extra });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-test-'));
    lines.length = 0;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('writes the first release when --in names no file', () => {
    const out = path.join(dir, 'new.json');
    add('--in', path.join(dir, 'missing.json'), '--out', out, ...fields('0.2.0'));
    expect(read(out)).toEqual({ currentRelease: '0.2.0', releases: [written('0.2.0')] });
    expect(lines).toEqual([`${out}: 0.2.0 (arm64, the first release).`]);
  });

  it('adds to the manifest it reads, with the minimum, and the release dated now', () => {
    const old = path.join(dir, 'old.json');
    const out = path.join(dir, 'new.json');
    add('--in', old, '--out', old, ...fields('0.2.0'));
    add('--in', old, '--out', out, ...fields('0.2.1'), '--minimum', '0.2.0');
    const file = read(out);
    expect(file).toEqual({
      currentRelease: '0.2.1',
      minimumVersion: '0.2.0',
      releases: [written('0.2.1', { pubDate: '2026-12-22T10:00:00Z' }), written('0.2.0')],
    });
    expect(fs.readFileSync(out, 'utf8')).toBe(`${JSON.stringify(file, null, 2)}\n`);
    expect(lines[1]).toBe(`${out}: 0.2.1 (arm64, after 0.2.0, minimum 0.2.0).`);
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
    expect(lines[1]).toBe('0.2.1 (arm64) can be released (after 0.2.0).');
    expect(() => add('--in', file, '--dry-run', ...fields('0.2.0'))).toThrow('0.2.0 is already released');
    expect(() => add('--in', file, '--dry-run', ...fields('0.2.1', ''))).not.toThrow();
  });

  it('writes nothing when the release is refused', () => {
    const file = path.join(dir, 'releases.json');
    const out = path.join(dir, 'new.json');
    add('--in', file, '--out', file, ...fields('0.2.0'));
    expect(() => add('--in', file, '--out', out, ...fields('0.1.9'))).toThrow('not above the current release 0.2.0');
    expect(fs.existsSync(out)).toBe(false);
  });

  it('prints the next version and the last commit', () => {
    const file = path.join(dir, 'releases.json');
    fs.writeFileSync(file, JSON.stringify({ currentRelease: '0.2.1', releases: [release('0.2.1', { commit: '8cd7b7cb' })] }));
    expect(manifest.cli(['next', '--in', file, '--floor', '0.2.1'], { log })).toBe('0.2.2');
    expect(lines.pop()).toBe('0.2.2');
    expect(manifest.cli(['next', '--in', path.join(dir, 'none.json'), '--floor', '0.2.1'], { log })).toBe('0.2.1');
    expect(manifest.cli(['last-commit', '--in', file], { log })).toBe('8cd7b7cb');
    expect(manifest.cli(['last-commit', '--in', path.join(dir, 'none.json')], { log })).toBe('');
    expect(lines.pop()).toBe('');
  });

  it('stores the commit, and takes the given notes, else the file\'s entry, else the commits\', else none', () => {
    const notesFile = path.join(dir, 'release-notes.json');
    fs.writeFileSync(notesFile, JSON.stringify({ '0.2.2': { notes: 'From the file.' } }));
    const out = path.join(dir, 'out.json');
    add(...fields('0.2.2', ''), '--commit', '8cd7b7cb', '--notes-file', notesFile, '--commit-notes', 'From the commits.', '--out', out);
    expect(read(out).releases[0]).toMatchObject({ version: '0.2.2', commit: '8cd7b7cb', notes: `From the file. ${NOTE}` });
    add(...fields('0.2.3', ''), '--notes-file', notesFile, '--commit-notes', 'From the commits.', '--out', out);
    expect(read(out).releases[0].notes).toBe(`From the commits. ${NOTE}`);
    add(...fields('0.2.4', ''), '--notes-file', notesFile, '--commit-notes', '', '--out', out);
    expect(read(out).releases[0].notes).toBe(NOTE);
    add(...fields('0.2.5', 'Given.'), '--notes-file', notesFile, '--commit-notes', 'From the commits.', '--out', out);
    expect(read(out).releases[0].notes).toBe(`Given. ${NOTE}`);
  });

  it('refuses a release while the notes file has notes for a higher minor or major, writing nothing', () => {
    const notesFile = path.join(dir, 'release-notes.json');
    fs.writeFileSync(notesFile, JSON.stringify({ '0.4.0': { notes: 'Old.' }, '0.5.0': { notes: 'Instructions work on this Mac.' } }));
    const out = path.join(dir, 'out.json');
    const refusal = `${notesFile} has notes for 0.5.0, which 0.4.1 can't take: counting raises only the patch. Raise package.json's version to 0.5.0 so this release is 0.5.0.`;
    expect(() => add(...fields('0.4.1', ''), '--notes-file', notesFile, '--commit-notes', 'From the commits.', '--out', out)).toThrow(refusal);
    expect(() => add(...fields('0.4.1'), '--notes-file', notesFile, '--dry-run')).toThrow(refusal);
    expect(fs.existsSync(out)).toBe(false);
    add(...fields('0.5.0', ''), '--notes-file', notesFile, '--out', out);
    expect(read(out).releases[0].notes).toBe(`Instructions work on this Mac. ${NOTE}`);
  });

  describe('--arch', () => {
    it('is arm64 unless given, and the notes then end with the Apple silicon line, once', () => {
      const out = path.join(dir, 'new.json');
      add('--out', out, ...fields('0.2.0'));
      expect(read(out).releases[0]).toMatchObject({ arch: 'arm64', notes: `Updates now arrive inside the app. ${NOTE}` });
      add('--out', out, ...fields('0.2.1', `Faster. ${NOTE}`), '--arch', 'arm64');
      expect(read(out).releases[0]).toMatchObject({ arch: 'arm64', notes: `Faster. ${NOTE}` });
      add('--out', out, ...fields('0.2.2', ''));
      expect(read(out).releases[0]).toMatchObject({ arch: 'arm64', notes: NOTE });
    });

    it('universal writes the arch and leaves the notes alone', () => {
      const out = path.join(dir, 'new.json');
      add('--out', out, ...fields('0.2.0'), '--arch', 'universal');
      expect(read(out).releases[0]).toMatchObject({ arch: 'universal', notes: 'Updates now arrive inside the app.' });
      expect(lines).toEqual([`${out}: 0.2.0 (universal, the first release).`]);
      add('--out', out, ...fields('0.2.1', ''), '--arch', 'universal');
      expect(read(out).releases[0]).not.toHaveProperty('notes');
    });

    it('refuses an arch it does not know, writing nothing', () => {
      const out = path.join(dir, 'new.json');
      expect(() => add('--out', out, ...fields('0.2.0'), '--arch', 'x64')).toThrow('The arch "x64" isn\'t one of arm64, universal.');
      expect(() => add('--dry-run', ...fields('0.2.0'), '--arch', 'Intel')).toThrow('The arch "Intel" isn\'t one of arm64, universal.');
      expect(fs.existsSync(out)).toBe(false);
    });

    it('a bucket manifest with an arch it does not know stops the release', () => {
      const file = path.join(dir, 'releases.json');
      fs.writeFileSync(file, JSON.stringify({ currentRelease: '0.2.0', releases: [release('0.2.0', { arch: 'x86_64' })] }));
      expect(() => add('--in', file, '--dry-run', ...fields('0.2.1'))).toThrow("The arch of releases.json's release 1 \"x86_64\" isn't one of arm64, universal.");
      expect(() => manifest.cli(['next', '--in', file, '--floor', '0.2.0'], { log })).toThrow('arch of releases.json');
    });
  });

  it('commit-notes: makes the notes from the messages on standard input, each ended by a NUL', () => {
    const input = 'feat: review each run (UA-404)\n\nRelease-note: A finished run can be reviewed for learnings.\n\0'
      + 'ci(desktop): counts itself (UA-426)\n\0'
      + 'fix(desktop): OpenCode ends a command (UA-417)\n\nRelease-note: OpenCode runs stop when the command ends.\n\0';
    expect(manifest.cli(['commit-notes'], { log, readInput: () => input })).toBe('A finished run can be reviewed for learnings. OpenCode runs stop when the command ends.');
    expect(manifest.cli(['commit-notes'], { log, readInput: () => 'fix(desktop): the toast names the version once\n\0' })).toBe('');
    expect(lines).toEqual(['A finished run can be reviewed for learnings. OpenCode runs stop when the command ends.', '']);
    expect(() => manifest.cli(['commit-notes', '--in', 'x'], { log, readInput: () => '' })).toThrow('Unknown option --in');
  });

  it('commit-notes runs as a script, reading git log\'s messages from a pipe', () => {
    const script = path.join(__dirname, '..', 'scripts', 'manifest.js');
    const input = 'fix(desktop): the toast names the version once (UA-433)\n\nRelease-note: The update message names the version once.\n\0docs: x\n\0';
    const run = spawnSync(process.execPath, [script, 'commit-notes'], { input, encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('The update message names the version once.\n');
  });

  it('says so when --in is not JSON', () => {
    const file = path.join(dir, 'releases.json');
    fs.writeFileSync(file, '<Error>AccessDenied</Error>');
    expect(() => add('--in', file, '--dry-run', ...fields('0.2.0'))).toThrow(`${file} isn't JSON`);
  });

  describe('--notes-file', () => {
    let notesFile: string;
    beforeEach(() => {
      notesFile = path.join(dir, 'release-notes.json');
      fs.writeFileSync(notesFile, JSON.stringify({ '0.2.0': { notes: 'From the file.', minimumVersion: '0.2.0' } }));
    });

    it('fills empty notes and minimum from the version\'s entry', () => {
      const out = path.join(dir, 'new.json');
      add('--out', out, ...fields('0.2.0', ''), '--minimum', '', '--notes-file', notesFile);
      expect(read(out)).toMatchObject({ minimumVersion: '0.2.0', releases: [{ notes: `From the file. ${NOTE}` }] });
    });

    it('lets notes and a minimum given by hand win', () => {
      const out = path.join(dir, 'new.json');
      add('--out', out, ...fields('0.2.0', 'By hand.'), '--minimum', '0.1.0', '--notes-file', notesFile);
      expect(read(out)).toMatchObject({ minimumVersion: '0.1.0', releases: [{ notes: `By hand. ${NOTE}` }] });
    });

    it('gives only the Apple silicon line for a version it doesn\'t list, with no commits\' notes', () => {
      const out = path.join(dir, 'new.json');
      add('--out', out, ...fields('0.2.1', ''), '--notes-file', notesFile);
      expect(read(out).releases[0].notes).toBe(NOTE);
    });
  });

  it('add-model: puts the entry file\'s model into the manifest under its key, checks on --dry-run, and refuses without --entry', () => {
    const file = path.join(dir, 'releases.json');
    const entryFile = path.join(dir, 'model.json');
    fs.writeFileSync(entryFile, JSON.stringify({
      id: 'qwen3-embedding-0.6b', version: '1', name: 'Qwen3', dims: 1024, maxTokens: 32768, pooling: 'last', license: 'Apache-2.0', variants: { int8: 'onnx/model_quantized.onnx' },
      files: [{ path: 'onnx/model_quantized.onnx', size: 5, sha256: 'a'.repeat(64) }], bytes: 7, sha256: 'b'.repeat(64),
    }));
    const key = 'models/qwen3-embedding-0.6b/1/package.zip';
    expect(() => manifest.cli(['add-model', '--in', file, '--dry-run', '--entry', entryFile, '--package', key], { log })).toThrow('release the app to this stage first');
    add('--in', file, '--out', file, ...fields('0.2.0'));
    manifest.cli(['add-model', '--in', file, '--dry-run', '--entry', entryFile, '--package', key], { log });
    expect(read(file)).not.toHaveProperty('models');
    expect(lines.pop()).toBe(`qwen3-embedding-0.6b 1 (7 bytes at ${key}) can be published.`);
    manifest.cli(['add-model', '--in', file, '--out', file, '--entry', entryFile, '--package', key, '--pub-date', '2026-12-22T10:00:00Z'], { log });
    expect(read(file)).toMatchObject({ currentRelease: '0.2.0', models: [expect.objectContaining({ id: 'qwen3-embedding-0.6b', package: key, pubDate: '2026-12-22T10:00:00Z', bytes: 7 })] });
    add('--in', file, '--out', file, ...fields('0.2.1'));
    expect(read(file)).toMatchObject({ currentRelease: '0.2.1', models: [{ id: 'qwen3-embedding-0.6b' }] });
    manifest.cli(['add-model', '--in', file, '--out', file, '--entry', entryFile, '--package', key], { log: () => undefined, now: new Date('2026-12-23T00:00:00Z') });
    expect(read(file).models![0].pubDate).toBe('2026-12-23T00:00:00Z');
    expect(read(file).models).toHaveLength(1);
    expect(() => manifest.cli(['add-model', '--in', file, '--out', file, '--package', key], { log })).toThrow('Give --entry model.json');
    expect(() => manifest.cli(['add-model', '--in', file, '--entry', entryFile, '--package', key], { log })).toThrow('Give --out new.json, or --dry-run.');
    expect(() => manifest.cli(['add-model', '--in', file, '--dry-run', '--entry', entryFile, '--package', key, '--version', '1'], { log })).toThrow('Unknown option --version');
  });

  it('says whether a version is released', () => {
    const file = path.join(dir, 'releases.json');
    expect(manifest.cli(['released', '--in', file, '--version', '0.2.0'], { log })).toBe(false);
    add('--in', file, '--out', file, ...fields('0.2.0'));
    expect(manifest.cli(['released', '--in', file, '--version', '0.2.0'], { log })).toBe(true);
    expect(lines).toEqual(['false', `${file}: 0.2.0 (arm64, the first release).`, 'true']);
    expect(() => manifest.cli(['released', '--in', file, '--version', '0.2.0', '--notes', 'x'], { log })).toThrow('Unknown option --notes');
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
    expect(again.stderr).toContain('0.2.0 is already released.');
  });
});

describe('engines and the release they pair with (UA-601, UA-603)', () => {
  const SHA = 'a'.repeat(64);
  const engineEntry = (version: string, extra: Record<string, unknown> = {}) => ({
    version, python: '3.11.18', minimumMacOS: '14.0', files: 22645, unpackedBytes: 518000000, bytes: 175000000, sha256: SHA, manifestSha256: 'b'.repeat(64), signed: true, ...extra,
  });
  const base = () => manifest.addRelease(null, release('0.4.0'));

  it('records the floor on every release, 14.0 unless given', () => {
    expect(manifest.addRelease(null, { ...release('0.4.0'), minimumMacOS: undefined }).releases[0].minimumMacOS).toBe('14.0');
    expect(manifest.addRelease(null, release('0.4.0', { minimumMacOS: '15.1' })).releases[0].minimumMacOS).toBe('15.1');
    expect(() => manifest.addRelease(null, release('0.4.0', { minimumMacOS: 'fourteen' }))).toThrow(/isn't a macOS version/);
  });

  it('lists an engine package by version, newest first, a version published again replacing its entry', () => {
    let next = manifest.addEngine(base(), engineEntry('1.0.0'), { packageKey: 'engines/1.0.0/engine.zip', pubDate: '2026-12-24T10:00:00Z' });
    next = manifest.addEngine(next, engineEntry('1.1.0'), { packageKey: 'engines/1.1.0/engine.zip', pubDate: '2026-12-24T11:00:00Z' });
    next = manifest.addEngine(next, engineEntry('1.0.0', { bytes: 9 }), { packageKey: 'engines/1.0.0/engine.zip', pubDate: '2026-12-24T12:00:00Z' });
    expect((next.engines as { version: string; bytes: number }[]).map((e) => [e.version, e.bytes])).toEqual([['1.1.0', 175000000], ['1.0.0', 9]]);
    expect(next.releases).toEqual(base().releases);
  });

  it('refuses an engine entry that the app could not check, an unsigned one, and one before any release', () => {
    expect(() => manifest.addEngine(base(), engineEntry('1.0.0', { manifestSha256: 'x' }), { packageKey: 'k', pubDate: '2026-12-24T10:00:00Z' })).toThrow(/manifestSha256/);
    expect(() => manifest.addEngine(base(), engineEntry('1.0.0', { signed: false }), { packageKey: 'k', pubDate: '2026-12-24T10:00:00Z' })).toThrow(/not signed/);
    expect(() => manifest.addEngine(null, engineEntry('1.0.0'), { packageKey: 'k', pubDate: '2026-12-24T10:00:00Z' })).toThrow(/release the app to this stage first/);
  });

  it('pairs a release with a listed engine, and refuses one the feed has no package for', () => {
    const withEngine = manifest.addEngine(base(), engineEntry('1.0.0'), { packageKey: 'engines/1.0.0/engine.zip', pubDate: '2026-12-24T10:00:00Z' });
    const paired = manifest.addRelease(withEngine, release('0.4.1', { engine: '1.0.0' }));
    expect(paired.releases[0]).toMatchObject({ version: '0.4.1', engine: '1.0.0', minimumMacOS: '14.0' });
    expect(() => manifest.addRelease(withEngine, release('0.4.1', { engine: '2.0.0' }))).toThrow(/isn't in releases.json's engines/);
  });

  it('takes --engine and --minimum-macos on add, and add-engine from the command line', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-engine-'));
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    try {
      const file = path.join(dir, 'releases.json');
      const entry = path.join(dir, 'engine.json');
      fs.writeFileSync(entry, JSON.stringify(engineEntry('1.0.0')));
      const zip = path.join(dir, 'app.zip');
      fs.writeFileSync(zip, 'zip');
      manifest.cli(['add', '--in', file, '--out', file, '--version', '0.4.0', '--build', '1', '--zip', 'z', '--zip-file', zip, '--dmg', 'd', '--pub-date', '2026-12-24T10:00:00Z'], { log });
      manifest.cli(['add-engine', '--in', file, '--out', file, '--entry', entry, '--package', 'engines/1.0.0/engine.zip', '--pub-date', '2026-12-24T10:00:00Z'], { log });
      const next = manifest.cli(['add', '--in', file, '--dry-run', '--version', '0.4.1', '--build', '2', '--zip', 'z', '--zip-file', zip, '--dmg', 'd', '--engine', '1.0.0', '--minimum-macos', '14.4', '--pub-date', '2026-12-24T10:00:00Z'], { log }) as Manifest;
      expect(next.releases[0]).toMatchObject({ engine: '1.0.0', minimumMacOS: '14.4' });
      expect(lines[1]).toBe(`${file}: engine 1.0.0 (175000000 bytes at engines/1.0.0/engine.zip).`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('the lowest engine the app works with', () => {
    let dir: string;
    let file: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-lowest-'));
      file = path.join(dir, 'releases.json');
      const listed = ['0.9.9', '1.2.9', '1.2.10', '1.3.0'].reduce<Manifest>((next, version) => manifest.addEngine(next, engineEntry(version), { packageKey: `engines/${version}/engine.zip`, pubDate: '2026-12-24T10:00:00Z' }), base());
      fs.writeFileSync(file, JSON.stringify(listed));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const fields = ['--version', '0.4.1', '--build', '2', '--zip', 'z', '--dmg', 'd'];
    const add = (...args: string[]) => manifest.cli(['add', '--in', file, ...fields, ...args], { log: () => undefined, lowestEngine: '1.2.10' }) as Manifest;

    it.each(['1.2.10', '1.3.0'])('releases with engine %s, the lowest or newer', (engine) => {
      expect(add('--dry-run', '--engine', engine).releases[0].engine).toBe(engine);
    });

    it.each([['1.2.9', 'engine 1.2.9'], ['0.9.9', 'engine 0.9.9'], ['', 'no engine'], [' ', 'no engine']])('refuses the pin "%s", in the dry run and in the release itself, and says what to do', (engine, pins) => {
      const refusal = `This app needs engine 1.2.10 or newer, but resources/engine/engine.json pins ${pins}. Until it pins one, no Mac app is released, and this failure is meant. `
        + "If production's feed doesn't list engine 1.2.10 yet, publish it once all of its code is on main, by raising genai-engine/hosts/mac/VERSION to it. "
        + "Then commit the pin that Mac Engine Publish shows in its run's summary.";
      expect(() => add('--dry-run', '--engine', engine)).toThrow(refusal);
      const out = path.join(dir, 'new.json');
      const zip = path.join(dir, 'app.zip');
      fs.writeFileSync(zip, 'zip');
      expect(() => add('--out', out, '--zip-file', zip, '--engine', engine)).toThrow(refusal);
      expect(fs.existsSync(out)).toBe(false);
    });

    it('is package.json\'s number when the script runs, and must be a version', () => {
      const { lowestEngine } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as { lowestEngine: string };
      const script = path.join(__dirname, '..', 'scripts', 'manifest.js');
      const run = spawnSync(process.execPath, [script, 'add', '--in', file, '--dry-run', ...fields, '--engine', '0.0.0'], { encoding: 'utf8' });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`This app needs engine ${lowestEngine} or newer, but resources/engine/engine.json pins engine 0.0.0.`);
      expect(() => manifest.cli(['add', '--in', file, '--dry-run', ...fields, '--engine', '1.3.0'], { log: () => undefined, lowestEngine: 'newest' })).toThrow('The lowestEngine in desktop-app/package.json "newest" isn\'t major.minor.patch');
    });

    it('is checked by the release workflow each time it adds a release, without a pin too', () => {
      const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'mac-app-release.yml'), 'utf8').replace(/\\\n\s*/g, '');
      const adds = workflow.split('\n').filter((line) => line.includes('manifest.js add '));
      expect(adds.map((line) => [line.includes('--dry-run'), line.includes('--engine "$ENGINE"')])).toEqual([[true, true], [false, true]]);
      expect(workflow.indexOf(adds[0])).toBeLessThan(workflow.indexOf('run: npm ci'));
    });
  });
});

describe("a release's zip SHA-256 (UA-711)", () => {
  it('add computes it from the built zip, and refuses a release without one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-sha-'));
    try {
      const zip = path.join(dir, 'Unbiase Code-0.5.0.zip');
      fs.writeFileSync(zip, Buffer.alloc(3 * 1024 * 1024 + 7, 0x5a));
      const expected = createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
      expect(manifest.fileSha256(zip)).toBe(expected);
      const base = ['--in', path.join(dir, 'releases.json'), '--dry-run', '--version', '0.5.0', '--build', '1', '--zip', '0.5.0/a.zip', '--dmg', '0.5.0/a.dmg'];
      const next = manifest.cli(['add', ...base, '--zip-file', zip], { log: () => undefined }) as Manifest;
      expect(next.releases[0].sha256).toBe(expected);
      // The workflow's dry run comes before the build: it checks the rest without the zip.
      expect((manifest.cli(['add', ...base], { log: () => undefined }) as Manifest).releases[0].sha256).toBeUndefined();
      const out = ['--in', path.join(dir, 'releases.json'), '--out', path.join(dir, 'new.json'), '--version', '0.5.0', '--build', '1', '--zip', '0.5.0/a.zip', '--dmg', '0.5.0/a.dmg'];
      expect(() => manifest.cli(['add', ...out], { log: () => undefined })).toThrow('Give --zip-file');
      expect(fs.existsSync(path.join(dir, 'new.json'))).toBe(false);
      expect(() => manifest.cli(['add', ...base, '--zip-file', path.join(dir, 'missing.zip')], { log: () => undefined })).toThrow('ENOENT');
      expect(() => manifest.addRelease(null, release('0.5.0', { sha256: undefined }))).toThrow("The ZIP's SHA-256 is missing");
      expect(() => manifest.addRelease(null, release('0.5.0', { sha256: 'abc' }))).toThrow("The ZIP's SHA-256 is missing");
      expect(manifest.addRelease(null, release('0.5.0', { sha256: ZIP_SHA.toUpperCase() })).releases[0].sha256).toBe(ZIP_SHA);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
