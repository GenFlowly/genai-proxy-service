/*
 * Makes the Mac app in out/<target>/. The target decides which web app the window shows, and so
 * which API its runner heartbeats to:
 *   node scripts/package.js               -> http://localhost:3500, the local stack (local)
 *   node scripts/package.js development   -> https://development.genflowly.com, the dev Fly apps
 *   node scripts/package.js production    -> https://genflowly.com
 * Local is the default so a build made to try something out never wakes the development apps,
 * which stop when idle. Unsigned and for this Mac's architecture. A signed, notarized universal
 * release is scripts/release.js.
 */
const fs = require('fs');
const path = require('path');

const TARGETS = ['local', 'development', 'production'];
const ROOT = path.join(__dirname, '..');
const { productName, version } = require(path.join(ROOT, 'package.json'));
const TEAM_ID = 'FQ229A9NBM';
const MINIMUM_MACOS = '13.0';
const ENTITLEMENTS = path.join(ROOT, 'distribution', 'entitlements.mac.plist');

/**
 * Electron's switches built into its binary, set off where the app doesn't need them (Electron's
 * security checklist: change the fuses you can). Nothing can run the signed app as plain Node or hand
 * it NODE_OPTIONS or a debugger, it loads only its own checked app.asar, and its cookies are encrypted.
 */
const FUSES = {
  RunAsNode: false,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
  EnableCookieEncryption: true,
};

/**
 * Sets FUSES in each architecture's Electron before the app is merged and signed. A single Apple
 * silicon build gets its ad hoc signature back so it still opens unsigned; a universal one is merged
 * from both and signed whole, and the two halves must match.
 */
function setFuses({ universal }) {
  return async ({ buildPath, platform, arch }) => {
    const { flipFuses, FuseVersion, FuseV1Options } = await import('@electron/fuses');
    await flipFuses(path.join(buildPath, 'Electron.app'), {
      version: FuseVersion.V1,
      resetAdHocDarwinSignature: !universal && platform === 'darwin' && arch === 'arm64',
      ...Object.fromEntries(Object.entries(FUSES).map(([name, on]) => [FuseV1Options[name], on])),
    });
  };
}

function bundleId(target) {
  return target === 'production' ? 'com.unbiase.code' : `com.unbiase.code.${target}`;
}

/**
 * The app's name for a target, as src/main/buildTarget.ts's targetAppName gives it (a test checks
 * they agree): the bundle, its executable and the release's files are named after it, so a
 * development build installs next to the production one.
 */
function appName(target) {
  return { production: productName, development: `${productName} Dev`, local: `${productName} Local` }[target];
}

/**
 * The options @electron/packager builds with: the app's manifest (Info.plist), what goes in it,
 * and, for a release, how it's signed and notarized.
 *   arch    'universal' for a release, else this Mac's.
 *   build   the build number (CFBundleVersion); the version itself is package.json's.
 *   sign    { identity } signs with the hardened runtime and our entitlements.
 *   notarize { appleApiKey, appleApiKeyId, appleApiIssuer } notarizes and staples the app.
 */
function packagerOptions(target, { arch = process.arch, build, sign, notarize, now = new Date() } = {}) {
  return {
    dir: ROOT,
    name: appName(target),
    out: path.join(ROOT, 'out', target),
    overwrite: true,
    platform: 'darwin',
    arch,
    icon: path.join(ROOT, 'assets', 'icon.icns'),
    appBundleId: bundleId(target),
    appVersion: version,
    buildVersion: build || version,
    appCategoryType: 'public.app-category.developer-tools',
    appCopyright: `Copyright © ${now.getFullYear()} Unbiase AI`,
    darwinDarkModeSupport: true,
    extendInfo: {
      LSMinimumSystemVersion: MINIMUM_MACOS,
      // HTTPS only, which is exempt from export documentation.
      ITSAppUsesNonExemptEncryption: false,
      ElectronTeamID: TEAM_ID,
    },
    asar: true,
    prune: true,
    afterExtract: [setFuses({ universal: arch === 'universal' })],
    ignore: [
      /^\/src($|\/)/,
      /^\/test($|\/)/,
      /^\/scripts($|\/)/,
      /^\/distribution($|\/)/,
      /^\/(out|coverage|test-results|playwright-report|\.dev-app)($|\/)/,
      /^\/(tsconfig.*|jest\.config\.js|playwright\.config\.ts|eslint\.config\.mjs|README\.md|release-notes\.json|\.gitignore)$/,
    ],
    ...(sign && {
      osxSign: {
        identity: sign.identity,
        optionsForFile: () => ({ hardenedRuntime: true, entitlements: ENTITLEMENTS }),
      },
    }),
    ...(notarize && { osxNotarize: notarize }),
  };
}

/** Builds with the target written where the app reads it, then removes it so unpackaged runs stay local. */
async function packageApp(target, options) {
  if (!TARGETS.includes(target)) throw new Error(`Unknown target "${target}". Use one of: ${TARGETS.join(', ')}`);
  const marker = path.join(ROOT, 'dist', 'build-target.json');
  fs.writeFileSync(marker, JSON.stringify({ target }));
  try {
    const { packager } = await import('@electron/packager');
    return await packager(packagerOptions(target, options));
  } finally {
    fs.rmSync(marker, { force: true });
  }
}

module.exports = { TARGETS, TEAM_ID, MINIMUM_MACOS, ENTITLEMENTS, FUSES, bundleId, appName, packagerOptions, packageApp };

if (require.main === module) {
  packageApp(process.argv[2] || 'local')
    .then((paths) => console.log(`Built ${paths.join(', ')}`))
    .catch((error) => {
      console.error(error.message || error);
      process.exit(1);
    });
}
