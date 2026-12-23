/*
 * Makes the Mac app in out/<target>/. The target decides which API the app talks to, and which
 * web app the window shows when no web build is packaged:
 *   node scripts/package.js               -> http://localhost:3500, the local stack (local)
 *   node scripts/package.js development   -> https://development.genflowly.com, the dev Fly apps
 *   node scripts/package.js production    -> https://genflowly.com (a release's build; needs the web build)
 *   node scripts/package.js prod-local    -> https://genflowly.com too, as Unbiase Code Prod: a build of this
 *                                            Mac's code against production, next to the installed app
 * Local is the default so a build made to try something out never wakes the development apps,
 * which stop when idle. Unsigned and for this Mac's architecture. A signed, notarized universal
 * release is scripts/release.js.
 *
 * `--web <dir>` (or GENFLOWLY_WEB_BUILD_DIR) packages a build of the web app into the bundle's
 * Resources/web, which the app then serves from its own scheme and starts on (UA-443). A
 * production build must have one; the other targets may leave it out for now and show the live site.
 */
const fs = require('fs');
const path = require('path');

const TARGETS = ['local', 'development', 'production', 'prod-local'];
const ROOT = path.join(__dirname, '..');
const { productName, version } = require(path.join(ROOT, 'package.json'));
const TEAM_ID = 'FQ229A9NBM';
/** Where the packaged web build goes, as src/main/config.ts WEB_BUILD_RESOURCE reads it. */
const WEB_BUILD_RESOURCE = 'web';
const MINIMUM_MACOS = '13.0';
const ENTITLEMENTS = path.join(ROOT, 'distribution', 'entitlements.mac.plist');
const { targetIcon } = require('./targetIcon');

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
  return { production: productName, development: `${productName} Dev`, local: `${productName} Local`, 'prod-local': `${productName} Prod` }[target];
}

/**
 * The options @electron/packager builds with: the app's manifest (Info.plist), what goes in it,
 * and, for a release, how it's signed and notarized.
 *   arch    'universal' for a release, else this Mac's.
 *   build   the build number (CFBundleVersion); the version itself is package.json's.
 *   icon    the .icns to use; the target's own (scripts/targetIcon.js: gray for prod-local) by default.
 *   sign    { identity } signs with the hardened runtime and our entitlements.
 *   notarize { appleApiKey, appleApiKeyId, appleApiIssuer } notarizes and staples the app.
 */
function packagerOptions(target, { arch = process.arch, build, sign, notarize, now = new Date(), webBuild, icon } = {}) {
  const options = { arch, build, sign, notarize, now, webBuild, icon };
  return {
    dir: ROOT,
    name: appName(target),
    out: path.join(ROOT, 'out', target),
    overwrite: true,
    platform: 'darwin',
    arch,
    icon: options.icon || targetIcon(target),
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
    // A folder's own name is kept under Resources, so the web build is staged as `web` first.
    ...(webBuild && { extraResource: [webBuild] }),
    ...(sign && {
      osxSign: {
        identity: sign.identity,
        optionsForFile: () => ({ hardenedRuntime: true, entitlements: ENTITLEMENTS }),
      },
    }),
    ...(notarize && { osxNotarize: notarize }),
  };
}

/**
 * The web build to package, checked and staged under its resource name: a copy in
 * out/<target>-web/web, so the packager keeps the folder's name. Null when none was given and the
 * target may do without (a note says so); a production build without one is refused.
 */
function stageWebBuild(target, webDir, { stageRoot = path.join(ROOT, 'out'), log = console.log } = {}) {
  if (!webDir) {
    if (target === 'production') throw new Error('A production build needs the web build: pass --web <dir> (a genai-react-app build) or set GENFLOWLY_WEB_BUILD_DIR.');
    log(`Note: no web build given (--web <dir>); the ${target} app will show the live site.`);
    return null;
  }
  if (!fs.existsSync(path.join(webDir, 'index.html'))) throw new Error(`Not a web build: ${webDir} has no index.html.`);
  const staged = path.join(stageRoot, `${target}-web`, WEB_BUILD_RESOURCE);
  fs.rmSync(path.dirname(staged), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(staged), { recursive: true });
  fs.cpSync(webDir, staged, { recursive: true });
  return staged;
}

/** The target and the web build from the command line: `[target] [--web <dir>]`, the dir also from GENFLOWLY_WEB_BUILD_DIR. */
function parseArgs(argv, env = process.env) {
  let target = 'local';
  let web = env.GENFLOWLY_WEB_BUILD_DIR || null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--web') web = argv[++i] || null;
    else if (argv[i].startsWith('--web=')) web = argv[i].slice('--web='.length) || null;
    else target = argv[i];
  }
  return { target, web };
}

/** Builds with the target written where the app reads it, then removes it so unpackaged runs stay local. */
async function packageApp(target, options = {}) {
  if (!TARGETS.includes(target)) throw new Error(`Unknown target "${target}". Use one of: ${TARGETS.join(', ')}`);
  const webBuild = stageWebBuild(target, options.web);
  const marker = path.join(ROOT, 'dist', 'build-target.json');
  fs.writeFileSync(marker, JSON.stringify({ target }));
  try {
    const { packager } = await import('@electron/packager');
    return await packager(packagerOptions(target, { ...options, webBuild }));
  } finally {
    fs.rmSync(marker, { force: true });
  }
}

module.exports = { TARGETS, TEAM_ID, MINIMUM_MACOS, ENTITLEMENTS, FUSES, WEB_BUILD_RESOURCE, bundleId, appName, packagerOptions, packageApp, stageWebBuild, parseArgs };

if (require.main === module) {
  const { target, web } = parseArgs(process.argv.slice(2));
  packageApp(target, { web })
    .then((paths) => console.log(`Built ${paths.join(', ')}`))
    .catch((error) => {
      console.error(error.message || error);
      process.exit(1);
    });
}
