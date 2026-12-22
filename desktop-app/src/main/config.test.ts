import fs from 'fs';
import os from 'os';
import path from 'path';
import { readBuildTarget, targetAppName } from './buildTarget';
import { APP_ORIGINS, AUTH0_ORIGIN, isBuildTarget, resolveConfig, SIGN_IN_ORIGINS } from './config';

describe('resolveConfig', () => {
  it.each([
    ['local', 'http://localhost:3500'],
    ['development', 'https://development.genflowly.com'],
    ['production', 'https://genflowly.com'],
  ] as const)('%s starts at %s', (target, url) => {
    const config = resolveConfig({ target, isPackaged: true, env: {} });
    expect(config.startUrl).toBe(url);
    expect(config.testMode).toBe(false);
  });

  it('allows the target origins and the sign-in pages, nothing else', () => {
    const config = resolveConfig({ target: 'production', isPackaged: true, env: {} });
    expect(config.allowedOrigins).toEqual([...APP_ORIGINS.production, ...SIGN_IN_ORIGINS]);
    expect(config.allowedOrigins).not.toContain('http://localhost:3500');
  });

  it("counts only the target's origins as the web app's, not the sign-in pages", () => {
    expect(resolveConfig({ target: 'production', isPackaged: true, env: {} }).appOrigins).toEqual(['https://genflowly.com', 'https://www.genflowly.com']);
    expect(resolveConfig({ target: 'local', isPackaged: false, env: {} }).appOrigins).toEqual(['http://localhost:3500']);
  });

  it.each([
    ['local', 'http://localhost:3500'],
    ['development', 'https://api-development.genflowly.com'],
    ['production', 'https://api.genflowly.com'],
  ] as const)("%s's API is at %s, as its web deploy's REACT_APP_BACKEND_URL", (target, origin) => {
    expect(resolveConfig({ target, isPackaged: true, env: {} }).apiOrigin).toBe(origin);
  });

  it('an unpackaged app takes its API origin from GENFLOWLY_API_ORIGIN; a packaged one never', () => {
    const env = { GENFLOWLY_API_ORIGIN: 'http://localhost:8083/whatever' };
    expect(resolveConfig({ target: 'local', isPackaged: false, env }).apiOrigin).toBe('http://localhost:8083');
    expect(resolveConfig({ target: 'production', isPackaged: true, env }).apiOrigin).toBe('https://api.genflowly.com');
  });

  it('starts sign-in at our Auth0, and allows the providers its sign-in page offers', () => {
    const config = resolveConfig({ target: 'local', isPackaged: false, env: {} });
    expect(config.signInOrigin).toBe(AUTH0_ORIGIN);
    expect(SIGN_IN_ORIGINS).toEqual([
      'https://auth.genflowly.com', 'https://accounts.google.com', 'https://appleid.apple.com', 'https://github.com',
    ]);
  });

  it('lets a test point an unpackaged app at its own page, allowing only that origin', () => {
    const config = resolveConfig({
      target: 'local',
      isPackaged: false,
      env: { GENFLOWLY_TEST_START_URL: 'http://127.0.0.1:5555/stub' },
    });
    expect(config).toEqual({
      target: 'local',
      startUrl: 'http://127.0.0.1:5555/stub',
      appOrigins: ['http://127.0.0.1:5555'],
      allowedOrigins: ['http://127.0.0.1:5555'],
      signInOrigin: 'http://127.0.0.1:5555',
      apiOrigin: 'http://127.0.0.1:5555',
      testMode: true,
    });
  });

  it('ignores the test page in a packaged app', () => {
    const config = resolveConfig({
      target: 'production',
      isPackaged: true,
      env: { GENFLOWLY_TEST_START_URL: 'http://127.0.0.1:5555/stub' },
    });
    expect(config.startUrl).toBe('https://genflowly.com');
    expect(config.testMode).toBe(false);
  });
});

describe('isBuildTarget', () => {
  it('knows the three targets and nothing else', () => {
    expect(['local', 'development', 'production'].every(isBuildTarget)).toBe(true);
    expect(isBuildTarget('staging')).toBe(false);
    expect(isBuildTarget(undefined)).toBe(false);
  });
});

describe('targetAppName', () => {
  it('is the product name for production, and its own name for each other target', () => {
    expect(targetAppName('Unbiase Code', 'production')).toBe('Unbiase Code');
    expect(targetAppName('Unbiase Code', 'development')).toBe('Unbiase Code Dev');
    expect(targetAppName('Unbiase Code', 'local')).toBe('Unbiase Code Local');
  });
});

describe('readBuildTarget', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-target-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads the target written by the package script', () => {
    fs.writeFileSync(path.join(dir, 'build-target.json'), JSON.stringify({ target: 'development' }));
    expect(readBuildTarget(dir, true)).toBe('development');
  });

  it('shows the local dev server when an unpackaged app has no file', () => {
    expect(readBuildTarget(dir, false)).toBe('local');
  });

  it('shows production when a packaged app has no file', () => {
    expect(readBuildTarget(dir, true)).toBe('production');
  });

  it('ignores a file with an unknown target or bad JSON', () => {
    fs.writeFileSync(path.join(dir, 'build-target.json'), JSON.stringify({ target: 'staging' }));
    expect(readBuildTarget(dir, true)).toBe('production');
    fs.writeFileSync(path.join(dir, 'build-target.json'), '{not json');
    expect(readBuildTarget(dir, false)).toBe('local');
  });
});
