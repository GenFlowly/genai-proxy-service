/** Which web app a build shows: the local dev server, development, or production. */
export type BuildTarget = 'local' | 'development' | 'production';

export const BUILD_TARGETS: readonly BuildTarget[] = ['local', 'development', 'production'];

/** The web app's origins per build. The first one is where the window starts. */
export const APP_ORIGINS: Record<BuildTarget, readonly string[]> = {
  local: ['http://localhost:3000'],
  development: ['https://development.genflowly.com'],
  production: ['https://genflowly.com', 'https://www.genflowly.com'],
};

/**
 * Sign-in pages the window may show: Auth0, and the providers its sign-in page offers (Google,
 * Apple, GitHub), which Auth0 redirects to.
 */
export const SIGN_IN_ORIGINS: readonly string[] = [
  'https://auth.genflowly.com',
  'https://accounts.google.com',
  'https://appleid.apple.com',
  'https://github.com',
];

export interface AppConfig {
  target: BuildTarget;
  startUrl: string;
  /** Origins the window may navigate to. Anything else opens in the default browser. */
  allowedOrigins: string[];
  /** True when a test pointed the window at its own page (never in a packaged app). */
  testMode: boolean;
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
      allowedOrigins: [new URL(testUrl).origin],
      testMode: true,
    };
  }
  const origins = APP_ORIGINS[options.target];
  return {
    target: options.target,
    startUrl: origins[0],
    allowedOrigins: [...origins, ...SIGN_IN_ORIGINS],
    testMode: false,
  };
}
