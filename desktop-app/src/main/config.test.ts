import fs from 'fs';
import os from 'os';
import path from 'path';
import { COMMAND_DOMAINS } from '../adapters/commandRules';
import { DEFAULT_ATTACHMENT_ORIGINS } from './appScheme';
import { readAttachmentOrigins, readBuildTarget, readCommandDomains, targetAppName } from './buildTarget';
import { APP_ORIGINS, APP_SCHEME_ORIGIN, APP_START_URL, AUTH0_ORIGIN, AUTH0_TARGETS, auth0Target, BuildTarget, isBuildTarget, resolveConfig, SIGN_IN_ORIGINS, SIGN_IN_REDIRECT_URI } from './config';

describe('resolveConfig', () => {
  it.each([
    ['local', 'http://localhost:3500'],
    ['development', 'https://development.genflowly.com'],
    ['production', 'https://genflowly.com'],
    ['prod-local', 'https://genflowly.com'],
  ] as const)('%s starts at %s', (target, url) => {
    const config = resolveConfig({ target, isPackaged: true, env: {} });
    expect(config.startUrl).toBe(url);
    expect(config.testMode).toBe(false);
  });

  it('on the live site, allows the target origins and the sign-in pages, nothing else', () => {
    const config = resolveConfig({ target: 'production', isPackaged: true, env: {} });
    expect(config.allowedOrigins).toEqual([...APP_ORIGINS.production, ...SIGN_IN_ORIGINS]);
    expect(config.allowedOrigins).not.toContain('http://localhost:3500');
    expect(config.webBuildDir).toBeNull();
  });

  it('a packaged app with its web build starts on the app scheme, the only origin it may show: no sign-in page loads in the window (UA-711)', () => {
    const config = resolveConfig({ target: 'production', isPackaged: true, env: {}, webBuildDir: '/Applications/Unbiase Code.app/Contents/Resources/web' });
    expect(config.startUrl).toBe(APP_START_URL);
    expect(config.startUrl).toBe('unbiase-app://app/');
    expect(config.appOrigins).toEqual([APP_SCHEME_ORIGIN]);
    expect(config.allowedOrigins).toEqual([APP_SCHEME_ORIGIN]);
    for (const origin of SIGN_IN_ORIGINS) expect(config.allowedOrigins).not.toContain(origin);
    expect(config.webBuildDir).toBe('/Applications/Unbiase Code.app/Contents/Resources/web');
    expect(config.apiOrigin).toBe('https://api.genflowly.com');
  });

  it('an unpackaged app serves GENFLOWLY_WEB_BUILD_DIR from the scheme; a packaged one ignores the variable', () => {
    const env = { GENFLOWLY_WEB_BUILD_DIR: '/work/genai-react-app/build-mac' };
    const unpackaged = resolveConfig({ target: 'local', isPackaged: false, env });
    expect(unpackaged.startUrl).toBe(APP_START_URL);
    expect(unpackaged.webBuildDir).toBe('/work/genai-react-app/build-mac');
    expect(unpackaged.apiOrigin).toBe('http://localhost:3500');
    expect(resolveConfig({ target: 'local', isPackaged: false, env: { GENFLOWLY_WEB_BUILD_DIR: '' } }).startUrl).toBe('http://localhost:3500');
    expect(resolveConfig({ target: 'production', isPackaged: true, env }).startUrl).toBe('https://genflowly.com');
  });

  it.each([
    ['development', 'VSKaAyEXLKM0LuZzJVhvH6RTT11LiNgE', 'https://api-development.genflowly.com'],
    ['production', 'or3B2COf3BZX5HFPLHNVppkZanQYY8h1', 'https://api.genflowly.com'],
    ['prod-local', 'or3B2COf3BZX5HFPLHNVppkZanQYY8h1', 'https://api.genflowly.com'],
  ] as const)("%s signs in with its web app's Auth0 application", (target, clientId, audience) => {
    const config = resolveConfig({ target, isPackaged: true, env: {} });
    expect(config.auth0).toEqual({ domain: 'auth.genflowly.com', clientId, audience });
    expect(`https://${config.auth0.domain}`).toBe(AUTH0_ORIGIN);
  });

  it("local signs in with the environment's Auth0 application, else development's", () => {
    expect(auth0Target('local', {})).toEqual(AUTH0_TARGETS.development);
    expect(auth0Target('local', { GENFLOWLY_AUTH0_DOMAIN: 'x.auth0.com', GENFLOWLY_AUTH0_CLIENT_ID: 'cid', GENFLOWLY_AUTH0_AUDIENCE: 'https://api.x' }))
      .toEqual({ domain: 'x.auth0.com', clientId: 'cid', audience: 'https://api.x' });
    expect(auth0Target('local', { GENFLOWLY_AUTH0_CLIENT_ID: 'cid' })).toEqual({ ...AUTH0_TARGETS.development, clientId: 'cid' });
    expect(SIGN_IN_REDIRECT_URI).toBe('http://127.0.0.1:47103/callback');
  });

  it("counts only the target's origins as the web app's, not the sign-in pages", () => {
    expect(resolveConfig({ target: 'production', isPackaged: true, env: {} }).appOrigins).toEqual(['https://genflowly.com', 'https://www.genflowly.com']);
    expect(resolveConfig({ target: 'local', isPackaged: false, env: {} }).appOrigins).toEqual(['http://localhost:3500']);
  });

  it.each([
    ['local', 'http://localhost:3500'],
    ['development', 'https://api-development.genflowly.com'],
    ['production', 'https://api.genflowly.com'],
    ['prod-local', 'https://api.genflowly.com'],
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
      auth0: { domain: '127.0.0.1:5555', clientId: 'test', audience: 'http://127.0.0.1:5555' },
      webBuildDir: null,
      testMode: true,
      liveSite: false,
      captureToken: true,
    });
  });

  it("knows the live site from the bundled page (UA-446): no host identity and the page's token on the live site and on a test page, the app's own sign-in with a web build", () => {
    const live = resolveConfig({ target: 'production', isPackaged: true, env: {} });
    expect([live.liveSite, live.captureToken]).toEqual([true, true]);
    const bundled = resolveConfig({ target: 'production', isPackaged: true, env: {}, webBuildDir: '/Applications/Unbiase Code.app/Contents/Resources/web' });
    expect([bundled.liveSite, bundled.captureToken]).toEqual([false, false]);
    const unpackagedBundled = resolveConfig({ target: 'local', isPackaged: false, env: { GENFLOWLY_WEB_BUILD_DIR: '/work/build-mac' } });
    expect([unpackagedBundled.liveSite, unpackagedBundled.captureToken]).toEqual([false, false]);
    const test = resolveConfig({ target: 'local', isPackaged: false, env: { GENFLOWLY_TEST_START_URL: 'http://127.0.0.1:5555/stub' } });
    expect([test.liveSite, test.captureToken]).toEqual([false, true]);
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
  it('knows the four targets and nothing else', () => {
    expect(['local', 'development', 'production', 'prod-local'].every(isBuildTarget)).toBe(true);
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

describe('readCommandDomains (UA-689)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-target-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("takes the deployment's list from the package script's file, else the default", () => {
    expect(readCommandDomains(dir, true)).toBe(COMMAND_DOMAINS);
    fs.writeFileSync(path.join(dir, 'build-target.json'), JSON.stringify({ target: 'production', commandDomains: ['registry.npmjs.org', 'pypi.org'] }));
    expect(readCommandDomains(dir, true)).toEqual(['registry.npmjs.org', 'pypi.org']);
    fs.writeFileSync(path.join(dir, 'build-target.json'), JSON.stringify({ target: 'production', commandDomains: [] }));
    expect(readCommandDomains(dir, true)).toEqual([]);
    fs.writeFileSync(path.join(dir, 'build-target.json'), JSON.stringify({ target: 'production' }));
    expect(readCommandDomains(dir, true)).toBe(COMMAND_DOMAINS);
  });

  it('an unpackaged app takes GENFLOWLY_COMMAND_DOMAINS; a packaged one never reads the environment', () => {
    expect(readCommandDomains(dir, false, fs.readFileSync, { GENFLOWLY_COMMAND_DOMAINS: 'pypi.org' })).toEqual(['pypi.org']);
    expect(readCommandDomains(dir, true, fs.readFileSync, { GENFLOWLY_COMMAND_DOMAINS: 'pypi.org' })).toBe(COMMAND_DOMAINS);
    expect(readCommandDomains(dir, false, fs.readFileSync, { GENFLOWLY_COMMAND_DOMAINS: '*' })).toBe(COMMAND_DOMAINS);
  });
});

describe('the prod-local target', () => {
  it("is production's web app, API and Auth0 under its own name, Unbiase Code Prod", () => {
    const config = resolveConfig({ target: 'prod-local', isPackaged: true, env: {} });
    expect(config.appOrigins).toEqual([...APP_ORIGINS.production]);
    expect(config.apiOrigin).toBe('https://api.genflowly.com');
    expect(config.auth0).toEqual(AUTH0_TARGETS.production);
    expect(targetAppName('Unbiase Code', 'prod-local')).toBe('Unbiase Code Prod');
    expect(new Set(['local', 'development', 'production', 'prod-local'].map((t) => targetAppName('Unbiase Code', t as BuildTarget))).size).toBe(4);
  });

  it('an unpackaged app takes GENFLOWLY_BUILD_TARGET, so npm run start:prod needs no package step; a packaged app never', () => {
    const noFile = () => { throw new Error('ENOENT'); };
    expect(readBuildTarget('/dist', false, noFile, { GENFLOWLY_BUILD_TARGET: 'prod-local' })).toBe('prod-local');
    expect(readBuildTarget('/dist', false, noFile, { GENFLOWLY_BUILD_TARGET: 'staging' })).toBe('local');
    expect(readBuildTarget('/dist', false, noFile, {})).toBe('local');
    expect(readBuildTarget('/dist', true, noFile, { GENFLOWLY_BUILD_TARGET: 'prod-local' })).toBe('production');
    const marked = (() => JSON.stringify({ target: 'development' })) as unknown as typeof fs.readFileSync;
    expect(readBuildTarget('/dist', true, marked, { GENFLOWLY_BUILD_TARGET: 'prod-local' })).toBe('development');
  });
});

describe('readAttachmentOrigins', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-target-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("takes the deployment's attachments host from the package script's file, else the default", () => {
    expect(readAttachmentOrigins(dir, true)).toBe(DEFAULT_ATTACHMENT_ORIGINS);
    fs.writeFileSync(path.join(dir, 'build-target.json'), JSON.stringify({ target: 'production', attachmentUploadOrigins: ['https://prod-attachments.s3.amazonaws.com'] }));
    expect(readAttachmentOrigins(dir, true)).toEqual(['https://prod-attachments.s3.amazonaws.com']);
    fs.writeFileSync(path.join(dir, 'build-target.json'), JSON.stringify({ target: 'production', attachmentUploadOrigins: ['http://evil.example'] }));
    expect(readAttachmentOrigins(dir, true)).toBe(DEFAULT_ATTACHMENT_ORIGINS);
  });

  it('an unpackaged app takes GENFLOWLY_ATTACHMENT_UPLOAD_ORIGINS; a packaged one never reads the environment', () => {
    expect(readAttachmentOrigins(dir, false, fs.readFileSync, { GENFLOWLY_ATTACHMENT_UPLOAD_ORIGINS: 'https://dev.s3.amazonaws.com' })).toEqual(['https://dev.s3.amazonaws.com']);
    expect(readAttachmentOrigins(dir, true, fs.readFileSync, { GENFLOWLY_ATTACHMENT_UPLOAD_ORIGINS: 'https://dev.s3.amazonaws.com' })).toBe(DEFAULT_ATTACHMENT_ORIGINS);
  });
});
