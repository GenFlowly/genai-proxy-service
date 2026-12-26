/** The app's name, as the Mac shows it (package.json productName) and its own pages say it. */
export const APP_NAME = 'Unbiase Code';

/**
 * Which web app a build shows: the local dev server, development, or production. prod-local is a
 * build made on this Mac, with no release, that talks to production's web app, API and Auth0 under
 * its own name, to try a change against production (`npm run package:prod`, `npm run start:prod`).
 */
export type BuildTarget = 'local' | 'development' | 'production' | 'prod-local';

export const BUILD_TARGETS: readonly BuildTarget[] = ['local', 'development', 'production', 'prod-local'];

/** The web app's origins per build. The first one is where the window starts. */
export const APP_ORIGINS: Record<BuildTarget, readonly string[]> = {
  local: ['http://localhost:3500'],
  development: ['https://development.genflowly.com'],
  production: ['https://genflowly.com', 'https://www.genflowly.com'],
  'prod-local': ['https://genflowly.com', 'https://www.genflowly.com'],
};

/**
 * Where each build's web app calls our API (REACT_APP_BACKEND_URL in its deploy workflow; the local dev server proxies
 * /api to the local stack). The runner reads the window's token from these calls and makes its own.
 */
export const API_ORIGINS: Record<BuildTarget, string> = {
  local: 'http://localhost:3500',
  development: 'https://api-development.genflowly.com',
  production: 'https://api.genflowly.com',
  'prod-local': 'https://api.genflowly.com',
};

/** Our Auth0, where the web app's sign-in starts. */
export const AUTH0_ORIGIN = 'https://auth.genflowly.com';

/** The scheme the packaged web build is served from, and the page's origin on it (UA-443). */
export const APP_SCHEME = 'unbiase-app';
export const APP_SCHEME_HOST = 'app';
export const APP_SCHEME_ORIGIN = `${APP_SCHEME}://${APP_SCHEME_HOST}`;
export const APP_START_URL = `${APP_SCHEME_ORIGIN}/`;

/** Where the packaged app keeps the web build, under the bundle's Resources. */
export const WEB_BUILD_RESOURCE = 'web';

/** An Auth0 application: the tenant's domain, the application's client id, and our API's audience. */
export interface Auth0Target {
  domain: string;
  clientId: string;
  audience: string;
}

/**
 * The Auth0 application each build signs in with: the web app's own for the target (its deploy's
 * REACT_APP_AUTH0_*), so the account is the same as on the website. The local target takes
 * GENFLOWLY_AUTH0_DOMAIN, _CLIENT_ID and _AUDIENCE from the environment, else development's.
 */
export const AUTH0_TARGETS: Record<Exclude<BuildTarget, 'local'>, Auth0Target> = {
  development: { domain: 'auth.genflowly.com', clientId: 'VSKaAyEXLKM0LuZzJVhvH6RTT11LiNgE', audience: 'https://api-development.genflowly.com' },
  production: { domain: 'auth.genflowly.com', clientId: 'or3B2COf3BZX5HFPLHNVppkZanQYY8h1', audience: 'https://api.genflowly.com' },
  // prod-local is production's web app, so it signs in with production's application.
  'prod-local': { domain: 'auth.genflowly.com', clientId: 'or3B2COf3BZX5HFPLHNVppkZanQYY8h1', audience: 'https://api.genflowly.com' },
};

/**
 * The return page a sign-in comes back to, on this Mac: every target's Auth0 application lists it
 * under Allowed Callback URLs (the web app's REACT_APP_DESKTOP_SIGNIN_CALLBACK names the same).
 */
export const SIGN_IN_CALLBACK_PORT = 47103;
export const SIGN_IN_REDIRECT_URI = `http://127.0.0.1:${SIGN_IN_CALLBACK_PORT}/callback`;

/** The scopes a sign-in asks for: the profile for the display fields, offline_access for the refresh token. */
export const SIGN_IN_SCOPE = 'openid profile email offline_access';

export function auth0Target(target: BuildTarget, env: Record<string, string | undefined>): Auth0Target {
  if (target !== 'local') return AUTH0_TARGETS[target];
  const fallback = AUTH0_TARGETS.development;
  return {
    domain: env.GENFLOWLY_AUTH0_DOMAIN || fallback.domain,
    clientId: env.GENFLOWLY_AUTH0_CLIENT_ID || fallback.clientId,
    audience: env.GENFLOWLY_AUTH0_AUDIENCE || fallback.audience,
  };
}

/**
 * Sign-in pages the window may show: Auth0, and the providers its sign-in page offers (Google,
 * Apple, GitHub), which Auth0 redirects to. Only the live site signs in inside the window; the
 * bundled web build signs in through the browser (browserSignIn.ts), so with it they never load
 * here and aren't allowed (UA-711).
 */
export const SIGN_IN_ORIGINS: readonly string[] = [
  AUTH0_ORIGIN,
  'https://accounts.google.com',
  'https://appleid.apple.com',
  'https://github.com',
];

export interface AppConfig {
  target: BuildTarget;
  startUrl: string;
  /**
   * The web app's own origins, sign-in pages left out: its pages there have its router, so the Go
   * menu changes page in place, and only they get the Settings bridge.
   */
  appOrigins: string[];
  /**
   * Origins the window may navigate to: the app's own, and on the live site its sign-in pages.
   * Anything else opens in the default browser. Only appOrigins get permissions.
   */
  allowedOrigins: string[];
  /** Where a sign-in starts: our Auth0, or a test's own page. */
  signInOrigin: string;
  /** Where the web app calls our API: the build's, or a test's own page. */
  apiOrigin: string;
  /** The Auth0 application the Mac app signs in with. In test mode, the test's own page. */
  auth0: Auth0Target;
  /**
   * The web build the app scheme serves, or null when the window shows the live site: a packaged
   * app's own copy, or GENFLOWLY_WEB_BUILD_DIR in an unpackaged one.
   */
  webBuildDir: string | null;
  /** True when a test pointed the window at its own page (never in a packaged app). */
  testMode: boolean;
  /**
   * The window shows the target's live site, which signs in with its own Auth0 (UA-446): no web
   * build and not a test. The bridge then announces no host identity, the app's own sign-in stays
   * out of it, and the runner takes the page's token.
   */
  liveSite: boolean;
  /** The runner reads the page's bearer from its API calls: on the live site, and on a test's page. Never with the bundled page. */
  captureToken: boolean;
}

/**
 * The build's API origin. An unpackaged app can be pointed elsewhere with GENFLOWLY_API_ORIGIN, for a
 * local web app whose REACT_APP_BACKEND_URL calls the backend directly instead of through :3500.
 */
function apiOrigin(options: { target: BuildTarget; isPackaged: boolean; env: Record<string, string | undefined> }): string {
  const override = options.isPackaged ? undefined : options.env.GENFLOWLY_API_ORIGIN;
  return override ? new URL(override).origin : API_ORIGINS[options.target];
}

export function isBuildTarget(value: unknown): value is BuildTarget {
  return typeof value === 'string' && (BUILD_TARGETS as readonly string[]).includes(value);
}

/**
 * The window's start page and allowed origins. With a web build (`webBuildDir`: the packaged
 * app's own, or GENFLOWLY_WEB_BUILD_DIR in an unpackaged one) the window starts on the app scheme
 * and the page is the only origin of ours; without one it shows the target's live site, as
 * `npm start` does. A test can point an unpackaged app at its own page with
 * GENFLOWLY_TEST_START_URL; a packaged app ignores it.
 */
export function resolveConfig(options: {
  target: BuildTarget;
  isPackaged: boolean;
  env: Record<string, string | undefined>;
  /** The packaged web build's folder when the bundle has one; unpackaged runs leave it out. */
  webBuildDir?: string | null;
}): AppConfig {
  const testUrl = options.isPackaged ? undefined : options.env.GENFLOWLY_TEST_START_URL;
  if (testUrl) {
    const origin = new URL(testUrl).origin;
    return {
      target: options.target,
      startUrl: testUrl,
      appOrigins: [origin],
      allowedOrigins: [origin],
      signInOrigin: origin,
      apiOrigin: origin,
      auth0: { domain: new URL(testUrl).host, clientId: 'test', audience: origin },
      webBuildDir: null,
      testMode: true,
      liveSite: false,
      captureToken: true,
    };
  }
  const webBuildDir = (options.isPackaged ? options.webBuildDir : options.env.GENFLOWLY_WEB_BUILD_DIR) || null;
  const origins = webBuildDir ? [APP_SCHEME_ORIGIN] : APP_ORIGINS[options.target];
  return {
    target: options.target,
    startUrl: webBuildDir ? APP_START_URL : origins[0],
    appOrigins: [...origins],
    allowedOrigins: webBuildDir ? [...origins] : [...origins, ...SIGN_IN_ORIGINS],
    signInOrigin: AUTH0_ORIGIN,
    apiOrigin: apiOrigin(options),
    auth0: auth0Target(options.target, options.env),
    webBuildDir,
    testMode: false,
    liveSite: !webBuildDir,
    captureToken: !webBuildDir,
  };
}
