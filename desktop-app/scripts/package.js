/*
 * Makes the Mac app in out/<target>/. The target decides which API the app talks to, and which
 * web app the window shows when no web build is packaged:
 *   node scripts/package.js               -> http://localhost:3500, the local stack (local)
 *   node scripts/package.js development   -> https://development.genflowly.com, the dev Fly apps
 *   node scripts/package.js production    -> https://genflowly.com (a release's build; needs the web build)
 *   node scripts/package.js prod-local    -> https://genflowly.com too, as Unbiase Code Prod: a build of this
 *                                            Mac's code against production, next to the installed app
 * Local is the default so a build made to try something out never wakes the development apps,
 * which stop when idle. Unsigned and for this Mac's architecture. A signed, notarized release for
 * Apple silicon is scripts/release.js.
 *
 * `--web <dir>` (or GENFLOWLY_WEB_BUILD_DIR) packages a build of the web app into the bundle's
 * Resources/web, which the app then serves from its own scheme and starts on (UA-443). A
 * production build must have one; the other targets may leave it out for now and show the live site.
 *
 * The search's embedding model (UA-469) goes into Resources/models from resources/models, once
 * `node scripts/models/fetch.mjs --model granite-embedding-small-english-r2` has fetched its files;
 * a production build must have it. Its runtime is the app's first native code: the ONNX Runtime
 * and sharp addons stay outside app.asar (asar.unpack), where Node can dlopen them, and the
 * binaries for other platforms stay out of the bundle.
 */
const fs = require('fs');
const path = require('path');

const TARGETS = ['local', 'development', 'production', 'prod-local'];
const ROOT = path.join(__dirname, '..');
const { productName, version } = require(path.join(ROOT, 'package.json'));
const TEAM_ID = 'FQ229A9NBM';
/** Where the packaged web build goes, as src/main/config.ts WEB_BUILD_RESOURCE reads it. */
const WEB_BUILD_RESOURCE = 'web';
/** The models' folder in the checkout, and their name under Resources, as src/main/main.ts BUNDLED_MODELS reads it. */
const MODELS_DIR = path.join(ROOT, 'resources', 'models');
const MODELS_RESOURCE = 'models';
/** The model every build carries. */
const BUNDLED_MODEL = 'granite-embedding-small-english-r2';

/**
 * What stays outside app.asar, in app.asar.unpacked: native addons and the libraries they load,
 * which Node can only open from a real file. The worker's JavaScript stays in the asar. The
 * patterns are @electron/asar's, relative to the app folder.
 */
const ASAR = {
  unpack: '**/*.{node,dylib,so,dll}',
  unpackDir: '{node_modules/onnxruntime-node/bin,node_modules/@img,node_modules/sharp/vendor}{,/**}',
};

/**
 * The native binaries a build needs for each architecture, relative to node_modules: the ONNX
 * Runtime addon and sharp's. onnxruntime-node's tarball carries darwin/arm64 on any host; sharp's
 * platform packages are optional dependencies, and `npm ci` installs the host's only, so an arm64
 * build on an Intel runner adds them with addonsInstall('arm64'). A universal app needs both sets,
 * and onnxruntime-node's npm package carries no darwin/x64 binary at all.
 */
function nativeBinaries(arch) {
  return [
    path.join('onnxruntime-node', 'bin', 'napi-v6', 'darwin', arch, 'onnxruntime_binding.node'),
    path.join('@img', `sharp-darwin-${arch}`, 'package.json'),
    path.join('@img', `sharp-libvips-darwin-${arch}`, 'package.json'),
  ];
}
/**
 * The native binaries of the other Mac architecture, which a single-architecture build leaves out of
 * the bundle: a cross-build from an Intel runner has sharp's x64 packages in node_modules, and the
 * arm64 app would otherwise carry an x86_64 .node and a libvips dylib as dead weight under
 * app.asar.unpacked. A universal build keeps both sets; a build for this Mac leaves out the other's.
 */
function otherArchBinaries(arch) {
  if (arch === 'universal') return [];
  const other = arch === 'arm64' ? 'x64' : 'arm64';
  return [
    new RegExp(`^/node_modules/@img/sharp-darwin-${other}($|/)`),
    new RegExp(`^/node_modules/@img/sharp-libvips-darwin-${other}($|/)`),
    new RegExp(`^/node_modules/onnxruntime-node/bin/napi-v6/darwin/${other}($|/)`),
  ];
}

/** sharp's two platform packages for an architecture, as package-lock.json pins them (the release workflows read it too). */
function sharpPackages(arch) {
  const { packages } = require(path.join(ROOT, 'package-lock.json'));
  return [`@img/sharp-darwin-${arch}`, `@img/sharp-libvips-darwin-${arch}`].map((name) => `${name}@${packages[`node_modules/${name}`].version}`);
}

/**
 * The npm command that adds sharp's packages for another architecture next to the host's, at the
 * lockfile's versions, without touching package.json or the lockfile. npm refuses a named package
 * for another CPU even under --os/--cpu (notsup), so --force is what lifts that check.
 */
function addonsInstall(arch) {
  return `npm install --no-save --ignore-scripts --force --os=darwin --cpu=${arch} ${sharpPackages(arch).join(' ')}`;
}
/** The floor (I-9 rule 17): the engine's wheels need macOS 14 (onnxruntime 1.24 and later, numpy). */
const MINIMUM_MACOS = '14.0';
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
 *   arch    'arm64' for a release (Apple silicon only, scripts/release.js's default), 'universal'
 *           for one that also runs on Intel (needs both native sets), else this Mac's.
 *   build   the build number (CFBundleVersion); the version itself is package.json's.
 *   icon    the .icns to use; the target's own (scripts/targetIcon.js: gray for prod-local) by default.
 *   sign    { identity } signs with the hardened runtime and our entitlements.
 *   notarize { appleApiKey, appleApiKeyId, appleApiIssuer } notarizes and staples the app.
 *   webBuild the staged web build, and models the models folder, each an extra resource.
 */
function packagerOptions(target, { arch = process.arch, build, sign, notarize, now = new Date(), webBuild, models, icon } = {}) {
  return {
    dir: ROOT,
    name: appName(target),
    out: path.join(ROOT, 'out', target),
    overwrite: true,
    platform: 'darwin',
    arch,
    icon: icon || targetIcon(target),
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
    asar: ASAR,
    prune: true,
    afterExtract: [setFuses({ universal: arch === 'universal' })],
    ignore: [
      /^\/src($|\/)/,
      /^\/test($|\/)/,
      /^\/scripts($|\/)/,
      /^\/distribution($|\/)/,
      // The models go in as an extra resource, not into the asar; the bundled agents stay in it.
      /^\/resources\/models($|\/)/,
      /^\/(out|coverage|test-results|playwright-report|\.dev-app)($|\/)/,
      /^\/(tsconfig.*|jest\.config\.js|playwright\.config\.ts|eslint\.config\.mjs|README\.md|release-notes\.json|\.gitignore)$/,
      // The runtime's binaries for other platforms, and its browser build, which the worker never loads.
      /^\/node_modules\/onnxruntime-node\/bin\/napi-v6\/(linux|win32)($|\/)/,
      /^\/node_modules\/onnxruntime-web($|\/)/,
      /^\/node_modules\/@img\/sharp-wasm32($|\/)/,
      ...otherArchBinaries(arch),
    ],
    // A folder's own name is kept under Resources, so the web build is staged as `web` first; the models' folder is already named.
    ...((webBuild || models) && { extraResource: [...(webBuild ? [webBuild] : []), ...(models ? [models] : [])] }),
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

/**
 * Whether a model's files are in place: its manifest and the files it lists, as the registry reads
 * them (src/search/embedding/registry.ts readInstalled checks sizes too).
 */
function modelFetched(dir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const weights = (manifest.variants.int8 || Object.values(manifest.variants)[0]).replace(/\.onnx$/, '');
    const needed = manifest.files.filter((file) => !file.path.startsWith('onnx/') || file.path.startsWith(weights));
    return needed.length > 0 && needed.every((file) => fs.existsSync(path.join(dir, file.path)));
  } catch {
    return false;
  }
}

/**
 * The models folder to bundle, when the bundled model's files have been fetched: it goes under
 * Resources/models, where the app's registry reads it. A production build without the model is
 * refused; the other targets get a note and search without a model.
 */
function stageModels(target, { modelsDir = MODELS_DIR, log = console.log } = {}) {
  if (modelFetched(path.join(modelsDir, BUNDLED_MODEL))) return modelsDir;
  const fetch = `node scripts/models/fetch.mjs --model ${BUNDLED_MODEL}`;
  if (target === 'production') throw new Error(`A production build needs the bundled embedding model: run \`${fetch}\` first (resources/models/${BUNDLED_MODEL}).`);
  log(`Note: the embedding model isn't fetched (${fetch}); the ${target} app will have no search model.`);
  return null;
}

/**
 * The native binaries a build of this architecture needs, checked before anything is packaged: an
 * arm64 build needs exactly the Apple silicon set (the ONNX Runtime addon under darwin/arm64 and
 * sharp's two arm64 packages), a universal build the Intel set beside it. With any missing it stops
 * here with what to install, rather than ship an app that can't search.
 */
function checkNativeBinaries(arch, { nodeModules = path.join(ROOT, 'node_modules') } = {}) {
  const archs = arch === 'universal' ? ['arm64', 'x64'] : [arch];
  const missing = archs.flatMap((one) => nativeBinaries(one).filter((file) => !fs.existsSync(path.join(nodeModules, file))));
  if (!missing.length) return;
  const lines = [`The ${arch} build needs native binaries that aren't in node_modules:`, ...missing.map((file) => `  node_modules/${file}`)];
  if (arch === 'universal') {
    lines.push(
      `A universal app needs the Intel binaries next to the Apple silicon ones. sharp's come with \`${addonsInstall('x64')}\`;`,
      'onnxruntime-node\'s npm package has no darwin/x64 folder (bin/napi-v6/darwin holds arm64 only), so the x64 addon must be taken from an ONNX Runtime macOS x64 release of the same version and put under node_modules/onnxruntime-node/bin/napi-v6/darwin/x64/.',
      'Until then the release is Apple silicon only: node scripts/release.js --arch arm64 (the default).',
    );
  } else if (arch === 'arm64') {
    lines.push(
      `On an Intel Mac, \`npm ci\` installs sharp's x64 packages only; add the Apple silicon ones with \`${addonsInstall('arm64')}\`.`,
      'onnxruntime-node\'s darwin/arm64 addon comes with its package on any Mac: when it is missing, run `npm ci` in desktop-app/ again.',
    );
  } else {
    lines.push('Run `npm ci` in desktop-app/ on a Mac of this architecture.');
  }
  throw new Error(lines.join('\n'));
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
  checkNativeBinaries(options.arch ?? process.arch);
  const webBuild = stageWebBuild(target, options.web);
  const models = stageModels(target);
  const marker = path.join(ROOT, 'dist', 'build-target.json');
  fs.writeFileSync(marker, JSON.stringify({ target, ...(process.env.GENFLOWLY_SENTRY_DSN && { sentryDsn: process.env.GENFLOWLY_SENTRY_DSN }) }));
  try {
    const { packager } = await import('@electron/packager');
    return await packager(packagerOptions(target, { ...options, webBuild, models }));
  } finally {
    fs.rmSync(marker, { force: true });
  }
}

module.exports = { TARGETS, TEAM_ID, MINIMUM_MACOS, ENTITLEMENTS, FUSES, ASAR, WEB_BUILD_RESOURCE, MODELS_RESOURCE, BUNDLED_MODEL, sharpPackages, addonsInstall, bundleId, appName, packagerOptions, packageApp, stageWebBuild, stageModels, modelFetched, checkNativeBinaries, nativeBinaries, parseArgs };

if (require.main === module) {
  const { target, web } = parseArgs(process.argv.slice(2));
  packageApp(target, { web })
    .then((paths) => console.log(`Built ${paths.join(', ')}`))
    .catch((error) => {
      console.error(error.message || error);
      process.exit(1);
    });
}
