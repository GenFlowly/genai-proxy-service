/*
 * Makes the Mac app in out/<target>/. The target decides which web app the window shows:
 *   node scripts/package.js development   -> https://development.genflowly.com
 *   node scripts/package.js production    -> https://genflowly.com
 * Unsigned and for this Mac's architecture. A signed, notarized universal release is
 * scripts/release.js.
 */
const fs = require('fs');
const path = require('path');

const TARGETS = ['local', 'development', 'production'];
const ROOT = path.join(__dirname, '..');
const { productName, version } = require(path.join(ROOT, 'package.json'));
const TEAM_ID = 'FQ229A9NBM';
const MINIMUM_MACOS = '12.0';
const ENTITLEMENTS = path.join(ROOT, 'distribution', 'entitlements.mac.plist');

function bundleId(target) {
  return target === 'production' ? 'com.unbiase.code' : `com.unbiase.code.${target}`;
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
    name: productName,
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
    ignore: [
      /^\/src($|\/)/,
      /^\/test($|\/)/,
      /^\/scripts($|\/)/,
      /^\/distribution($|\/)/,
      /^\/(out|coverage|test-results|playwright-report|\.dev-app)($|\/)/,
      /^\/(tsconfig.*|jest\.config\.js|playwright\.config\.ts|eslint\.config\.mjs|README\.md|\.gitignore)$/,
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

module.exports = { TARGETS, TEAM_ID, MINIMUM_MACOS, ENTITLEMENTS, bundleId, packagerOptions, packageApp };

if (require.main === module) {
  packageApp(process.argv[2] || 'development')
    .then((paths) => console.log(`Built ${paths.join(', ')}`))
    .catch((error) => {
      console.error(error.message || error);
      process.exit(1);
    });
}
