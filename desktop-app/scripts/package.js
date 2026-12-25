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
 * a production build must have it. The engine sidecar runs it (UA-620); the app itself carries no
 * native code.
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
    asar: true,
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
      // The Sentry Node SDK's bundler plugins (its webpack, vite and esbuild entry points, which nothing here imports)
      // pull in oxc-parser's native binding; the release refuses native code beside the asar.
      /^\/node_modules\/(@sentry\/bundler-plugins|oxc-parser|@oxc-parser)($|\/)/,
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
 * them (src/models/registry.ts readInstalled checks sizes too).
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

/**
 * The deployment's command domains (UA-689): GENFLOWLY_COMMAND_DOMAINS, host names separated by
 * commas, read with the app's own parser from dist; null when it isn't set, and the app keeps its
 * default. A list the parser refuses stops the build.
 */
function commandDomains(env = process.env) {
  if (env.GENFLOWLY_COMMAND_DOMAINS === undefined) return null;
  const { parseCommandDomains } = require(path.join(ROOT, 'dist', 'adapters', 'commandRules.js'));
  const domains = parseCommandDomains(env.GENFLOWLY_COMMAND_DOMAINS);
  if (!domains) throw new Error('GENFLOWLY_COMMAND_DOMAINS must be host names separated by commas, such as registry.npmjs.org,*.pypi.org.');
  return domains;
}

/**
 * Where the bundled page may send an attachment's bytes: GENFLOWLY_ATTACHMENT_UPLOAD_ORIGINS, https
 * hosts separated by commas (the attachments bucket's, as the web build's ATTACHMENT_UPLOAD_ORIGINS),
 * read with the app's own parser from dist; null when it isn't set, and the app keeps its default.
 * A list the parser refuses stops the build.
 */
function attachmentOrigins(env = process.env) {
  if (env.GENFLOWLY_ATTACHMENT_UPLOAD_ORIGINS === undefined) return null;
  const { parseAttachmentOrigins } = require(path.join(ROOT, 'dist', 'main', 'appScheme.js'));
  const origins = parseAttachmentOrigins(env.GENFLOWLY_ATTACHMENT_UPLOAD_ORIGINS);
  if (!origins) throw new Error('GENFLOWLY_ATTACHMENT_UPLOAD_ORIGINS must be https hosts separated by commas, such as https://my-bucket.s3.amazonaws.com.');
  return origins;
}

/** Builds with the target written where the app reads it, then removes it so unpackaged runs stay local. */
async function packageApp(target, options = {}) {
  if (!TARGETS.includes(target)) throw new Error(`Unknown target "${target}". Use one of: ${TARGETS.join(', ')}`);
  const webBuild = stageWebBuild(target, options.web);
  const models = stageModels(target);
  const domains = commandDomains();
  const uploads = attachmentOrigins();
  const marker = path.join(ROOT, 'dist', 'build-target.json');
  fs.writeFileSync(marker, JSON.stringify({ target, ...(process.env.GENFLOWLY_SENTRY_DSN && { sentryDsn: process.env.GENFLOWLY_SENTRY_DSN }), ...(domains && { commandDomains: domains }), ...(uploads && { attachmentUploadOrigins: uploads }) }));
  try {
    const { packager } = await import('@electron/packager');
    return await packager(packagerOptions(target, { ...options, webBuild, models }));
  } finally {
    fs.rmSync(marker, { force: true });
  }
}

module.exports = { TARGETS, TEAM_ID, MINIMUM_MACOS, ENTITLEMENTS, FUSES, WEB_BUILD_RESOURCE, MODELS_RESOURCE, BUNDLED_MODEL, bundleId, appName, packagerOptions, packageApp, stageWebBuild, stageModels, modelFetched, parseArgs, commandDomains, attachmentOrigins };

if (require.main === module) {
  const { target, web } = parseArgs(process.argv.slice(2));
  packageApp(target, { web })
    .then((paths) => console.log(`Built ${paths.join(', ')}`))
    .catch((error) => {
      console.error(error.message || error);
      process.exit(1);
    });
}
