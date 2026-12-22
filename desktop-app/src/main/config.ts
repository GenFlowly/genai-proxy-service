/** The app's name, as the Mac shows it (package.json productName) and its own pages say it. */
export const APP_NAME = 'Unbiase Code';

/** Which web app a build shows: the local dev server, development, or production. */
export type BuildTarget = 'local' | 'development' | 'production';

export const BUILD_TARGETS: readonly BuildTarget[] = ['local', 'development', 'production'];

/** The web app's origins per build. The first one is where the window starts. */
export const APP_ORIGINS: Record<BuildTarget, readonly string[]> = {
  local: ['http://localhost:3500'],
  development: ['https://development.genflowly.com'],
  production: ['https://genflowly.com', 'https://www.genflowly.com'],
};

/**
 * Where each build's web app calls our API (REACT_APP_BACKEND_URL in its deploy workflow; the local dev server proxies
 * /api to the local stack). The runner reads the window's token from these calls and makes its own.
 */
export const API_ORIGINS: Record<BuildTarget, string> = {
  local: 'http://localhost:3500',
  development: 'https://api-development.genflowly.com',
  production: 'https://api.genflowly.com',
};

/** Our Auth0, where the web app's sign-in starts. */
export const AUTH0_ORIGIN = 'https://auth.genflowly.com';

/**
 * Sign-in pages the window may show: Auth0, and the providers its sign-in page offers (Google,
 * Apple, GitHub), which Auth0 redirects to. Used when the web app signs in inside the window; with
 * a browser sign-in they never load here.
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
  /** Origins the window may navigate to. Anything else opens in the default browser. */
  allowedOrigins: string[];
  /** Where a sign-in starts: our Auth0, or a test's own page. */
  signInOrigin: string;
  /** Where the web app calls our API: the build's, or a test's own page. */
  apiOrigin: string;
  /** True when a test pointed the window at its own page (never in a packaged app). */
  testMode: boolean;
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
 * The window's start page and allowed origins. A test can point an unpackaged app at its own
 * page with GENFLOWLY_TEST_START_URL; a packaged app ignores it.
 */
export function resolveConfig(options: {
  target: BuildTarget;
  isPackaged: boolean;
  env: Record<string, string | undefined>;
}): AppConfig {
  const testUrl = options.isPackaged ? undefined : options.env.GENFLOWLY_TEST_START_URL;
  if (testUrl) {
    return {
      target: options.target,
      startUrl: testUrl,
      appOrigins: [new URL(testUrl).origin],
      allowedOrigins: [new URL(testUrl).origin],
      signInOrigin: new URL(testUrl).origin,
      apiOrigin: new URL(testUrl).origin,
      testMode: true,
    };
  }
  const origins = APP_ORIGINS[options.target];
  return {
    target: options.target,
    startUrl: origins[0],
    appOrigins: [...origins],
    allowedOrigins: [...origins, ...SIGN_IN_ORIGINS],
    signInOrigin: AUTH0_ORIGIN,
    apiOrigin: apiOrigin(options),
    testMode: false,
  };
}
