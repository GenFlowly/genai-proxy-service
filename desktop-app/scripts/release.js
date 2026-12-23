/*
 * Makes the release: Unbiase Code.app for Apple silicon (arm64), signed with our Developer ID under
 * the hardened runtime, notarized and stapled. In out/release/ it puts the app in
 * Unbiase Code-<version>.dmg, signed, notarized and stapled, which people download, and in
 * Unbiase Code-<version>.zip, which the app's updater installs from. Then checks both the way
 * Gatekeeper will. A development release is Unbiase Code Dev.app, in Unbiase Code Dev-<version>.dmg
 * and .zip.
 *
 *   node scripts/release.js [production|development] [--unsigned | --require-signed] [--arch arm64|universal]
 *
 * --arch is arm64 unless given: the Mac app ships for Apple silicon only, because the local search's
 * embedding runtime (onnxruntime-node) has no Intel macOS binary. --arch universal (Apple silicon and
 * Intel, the shape of the 0.2.x releases) needs the native search addons for both architectures in
 * node_modules; scripts/package.js checkNativeBinaries stops the build and says what is missing.
 *
 * Signing uses APPLE_SIGNING_IDENTITY, or else the keychain's "Developer ID Application" identity
 * for our team. Notarizing uses an App Store Connect API key: APPLE_API_KEY (the .p8 file's path),
 * APPLE_API_KEY_ID and APPLE_API_ISSUER. BUILD_NUMBER sets CFBundleVersion. With --unsigned, or
 * without an identity, it makes the same app and DMG unsigned and skips the signing checks.
 * --require-signed (CI) stops before building unless it can both sign and notarize.
 */
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { packageApp, TEAM_ID, MINIMUM_MACOS, FUSES, MODELS_RESOURCE, BUNDLED_MODEL, bundleId, appName } = require('./package');

const ROOT = path.join(__dirname, '..');
const { version } = require(path.join(ROOT, 'package.json'));

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
}

/** Our team's Developer ID Application identity in `security find-identity` output, if listed. */
function pickIdentity(output, team = TEAM_ID) {
  const found = output
    .split('\n')
    .map((line) => line.match(/"(Developer ID Application: .+ \((\w+)\))"/))
    .find((match) => match && match[2] === team);
  return found ? found[1] : null;
}

function findIdentity(env = process.env) {
  if (env.APPLE_SIGNING_IDENTITY) return env.APPLE_SIGNING_IDENTITY;
  return pickIdentity(run('security', ['find-identity', '-v', '-p', 'codesigning']));
}

function notarizeCredentials(env = process.env) {
  const { APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER } = env;
  if (!APPLE_API_KEY || !APPLE_API_KEY_ID || !APPLE_API_ISSUER) return null;
  return { appleApiKey: APPLE_API_KEY, appleApiKeyId: APPLE_API_KEY_ID, appleApiIssuer: APPLE_API_ISSUER };
}

/** The release's files in out/release/, named by the target's app and the version; the bucket keeps them under <version>/. */
function releaseFiles(releaseVersion = version, target = 'production') {
  const name = appName(target);
  return { zip: `${name}-${releaseVersion}.zip`, dmg: `${name}-${releaseVersion}.dmg` };
}

/** The app zipped the way Squirrel.Mac installs it: the .app at the top, its metadata kept. */
function makeZip(app, zip) {
  fs.rmSync(zip, { force: true });
  run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip]);
}

/** A compressed DMG holding the app and a link to /Applications to drag it to. */
function makeDmg(app, dmg) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-dmg-'));
  try {
    run('ditto', [app, path.join(staging, path.basename(app))]);
    fs.symlinkSync('/Applications', path.join(staging, 'Applications'));
    fs.rmSync(dmg, { force: true });
    run('hdiutil', ['create', '-volname', path.basename(app, '.app'), '-srcfolder', staging, '-ov', '-format', 'UDZO', '-fs', 'HFS+', dmg]);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function notarizeDmg(dmg, credentials) {
  run('xcrun', ['notarytool', 'submit', dmg, '--key', credentials.appleApiKey, '--key-id', credentials.appleApiKeyId,
    '--issuer', credentials.appleApiIssuer, '--wait'], { stdio: 'inherit' });
  run('xcrun', ['stapler', 'staple', dmg], { stdio: 'inherit' });
}

/** Runs a check; returns [name, 'pass' | 'fail' | 'skip', detail]. */
function check(name, skip, fn) {
  if (skip) return [name, 'skip', skip];
  try {
    const detail = fn();
    return [name, 'pass', detail || ''];
  } catch (error) {
    return [name, 'fail', String(error.stderr || error.message).trim().split('\n').slice(-2).join(' ')];
  }
}

function plistKey(app, name) {
  return run('plutil', ['-extract', name, 'raw', path.join(app, 'Contents', 'Info.plist')]).trim();
}

/** Unpacks the ZIP the way the updater will, then checks the app in it: its version, signature and ticket. */
function verifyZip({ zip, name, unsigned, unnotarized }) {
  const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-zip-'));
  const app = path.join(unpacked, `${name}.app`);
  try {
    const unzips = check(`the ZIP unpacks to ${name}.app ${version}`, null, () => {
      run('ditto', ['-x', '-k', zip, unpacked]);
      const shown = plistKey(app, 'CFBundleShortVersionString');
      if (shown !== version) throw new Error(`its CFBundleShortVersionString is ${shown}, not ${version}`);
      return `${path.basename(zip)} ${shown}`;
    });
    const unzipped = unzips[1] === 'pass' ? null : "the ZIP didn't unpack";
    return [
      unzips,
      check("the ZIP's app: codesign --verify --deep --strict", unsigned || unzipped, () => run('codesign', ['--verify', '--deep', '--strict', app])),
      check("Gatekeeper accepts the ZIP's app (spctl)", unnotarized || unzipped, () => run('spctl', ['--assess', '--type', 'execute', '-vv', app])),
      check("ticket stapled to the ZIP's app", unnotarized || unzipped, () => run('xcrun', ['stapler', 'validate', app])),
    ];
  } finally {
    fs.rmSync(unpacked, { recursive: true, force: true });
  }
}

/** Every file under a folder with one of the extensions, for the native addons outside the asar. */
function filesUnder(dir, extensions) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(full, extensions);
    return extensions.some((ext) => entry.name.endsWith(ext)) ? [full] : [];
  });
}

/** The architectures a release may be built for; the default is Apple silicon alone. */
const ARCHES = ['arm64', 'universal'];
const DEFAULT_ARCH = 'arm64';

/**
 * The target and the architecture from the command line. --arch takes the next argument, which is
 * never read as the target; anything but arm64 or universal is refused.
 */
function parseArgs(args) {
  const archAt = args.indexOf('--arch');
  const arch = archAt >= 0 ? args[archAt + 1] : DEFAULT_ARCH;
  if (!ARCHES.includes(arch)) throw new Error(`--arch must be ${ARCHES.join(' or ')}, not "${arch ?? ''}".`);
  const positional = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--arch');
  return { target: positional[0] || 'production', arch, unsigned: args.includes('--unsigned'), requireSigned: args.includes('--require-signed') };
}

/**
 * The checks on the built release. The architecture check reads the executable with lipo: an arm64
 * release must hold arm64 and nothing else (a universal binary would run on Intel Macs, where the
 * search's runtime can't load), and a universal one both arm64 and x86_64.
 */
function verify({ app, dmg, zip, target, signed, notarized, arch = DEFAULT_ARCH }) {
  const key = (name) => plistKey(app, name);
  const unsigned = signed ? null : 'not signed';
  const unnotarized = notarized ? null : 'not notarized';
  const name = appName(target);
  const unpacked = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked');
  const universal = arch === 'universal';
  const wanted = universal ? ['arm64', 'x86_64'] : ['arm64'];
  return [
    check(universal ? 'universal: arm64 and x86_64' : 'Apple silicon only: arm64', null, () => {
      const archs = run('lipo', ['-archs', path.join(app, 'Contents', 'MacOS', name)]).trim().split(/\s+/).filter(Boolean).sort();
      const same = archs.length === wanted.length && [...wanted].sort().every((one, i) => one === archs[i]);
      if (!same) throw new Error(`archs: ${archs.join(' ')}`);
      return archs.join(' ');
    }),
    check('native addons outside the asar, the worker inside it', null, () => {
      const addons = filesUnder(unpacked, ['.node', '.dylib']);
      if (!addons.some((file) => file.endsWith('onnxruntime_binding.node'))) throw new Error(`no onnxruntime_binding.node under ${unpacked}`);
      if (!fs.existsSync(path.join(app, 'Contents', 'Resources', 'app.asar'))) throw new Error('no app.asar');
      const listed = run('node', ['-e', 'const a=require("@electron/asar");console.log(a.listPackage(process.argv[1]).join("\\n"))', path.join(app, 'Contents', 'Resources', 'app.asar')], { cwd: ROOT });
      if (!listed.split('\n').some((line) => line.endsWith(path.join('dist', 'search', 'embedWorker.js')))) throw new Error('dist/search/embedWorker.js is not in app.asar');
      for (const one of wanted.map((a) => (a === 'x86_64' ? 'x64' : a))) {
        if (!fs.existsSync(path.join(unpacked, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', 'darwin', one, 'onnxruntime_binding.node'))) throw new Error(`no darwin/${one} ONNX Runtime addon`);
      }
      return `${addons.length} unpacked`;
    }),
    check('the bundled embedding model under Resources/models', null, () => {
      const manifest = path.join(app, 'Contents', 'Resources', MODELS_RESOURCE, BUNDLED_MODEL, 'manifest.json');
      if (!fs.existsSync(manifest)) throw new Error(`no ${manifest}`);
      const { variants } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      const weights = path.join(path.dirname(manifest), variants.int8);
      if (!fs.existsSync(weights)) throw new Error(`no ${weights}`);
      return BUNDLED_MODEL;
    }),
    check('unpacked native addons: signed, hardened runtime', unsigned, () => {
      const addons = filesUnder(unpacked, ['.node', '.dylib']);
      if (!addons.length) throw new Error('no native addons to check');
      for (const file of addons) {
        run('codesign', ['--verify', '--strict', file]);
        const { stderr } = spawnSync('codesign', ['-d', '--verbose=2', file], { encoding: 'utf8' });
        if (!/flags=.*runtime/.test(stderr)) throw new Error(`${path.relative(unpacked, file)}: no hardened runtime`);
      }
      return `${addons.length} signed`;
    }),
    check('manifest', null, () => {
      const expected = {
        CFBundleName: name, CFBundleIdentifier: bundleId(target), CFBundleShortVersionString: version,
        LSApplicationCategoryType: 'public.app-category.developer-tools', LSMinimumSystemVersion: MINIMUM_MACOS,
        ITSAppUsesNonExemptEncryption: 'false', ElectronTeamID: TEAM_ID,
      };
      const wrong = Object.entries(expected).filter(([name, value]) => key(name) !== value);
      if (wrong.length) throw new Error(wrong.map(([name, value]) => `${name} is ${key(name)}, not ${value}`).join('; '));
      return `${bundleId(target)} ${version} (${key('CFBundleVersion')})`;
    }),
    check('fuses: not runnable as Node, only its own app.asar', null, () => {
      const read = run(process.execPath, [path.join(ROOT, 'node_modules', '@electron', 'fuses', 'dist', 'bin.js'), 'read', '--app', app]);
      const wrong = Object.entries(FUSES).filter(([name, on]) => !read.includes(`${name} is ${on ? 'Enabled' : 'Disabled'}`));
      if (wrong.length) throw new Error(wrong.map(([name, on]) => `${name} isn't ${on ? 'on' : 'off'}`).join('; '));
      return Object.keys(FUSES).length + ' set';
    }),
    check('codesign --verify --deep --strict', unsigned, () => run('codesign', ['--verify', '--deep', '--strict', app])),
    check('hardened runtime, Developer ID, our team', unsigned, () => {
      // codesign -d describes the signature on stderr.
      const { stderr } = spawnSync('codesign', ['-d', '--verbose=2', app], { encoding: 'utf8' });
      if (!/flags=.*runtime/.test(stderr)) throw new Error('no hardened runtime');
      if (!/Authority=Developer ID Application/.test(stderr)) throw new Error('not signed with a Developer ID');
      if (!new RegExp(`TeamIdentifier=${TEAM_ID}`).test(stderr)) throw new Error(`not team ${TEAM_ID}`);
      return 'runtime';
    }),
    check('Gatekeeper accepts the app (spctl)', unnotarized, () => run('spctl', ['--assess', '--type', 'execute', '-vv', app], { stdio: ['ignore', 'pipe', 'pipe'] })),
    check('ticket stapled to the app', unnotarized, () => run('xcrun', ['stapler', 'validate', app])),
    check('Gatekeeper accepts the DMG (spctl)', unnotarized, () =>
      run('spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '-vv', dmg], { stdio: ['ignore', 'pipe', 'pipe'] })),
    check('ticket stapled to the DMG', unnotarized, () => run('xcrun', ['stapler', 'validate', dmg])),
    ...verifyZip({ zip, name, unsigned, unnotarized }),
  ];
}

async function main() {
  const { target, arch, unsigned, requireSigned } = parseArgs(process.argv.slice(2));
  const identity = unsigned ? null : findIdentity();
  const credentials = identity ? notarizeCredentials() : null;
  if (requireSigned && (!identity || !credentials)) {
    console.error(identity
      ? 'No App Store Connect API key (APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER) to notarize with.'
      : `No Developer ID Application identity for team ${TEAM_ID} to sign with.`);
    process.exit(1);
  }
  if (!identity) console.warn('No Developer ID Application identity for team %s: building unsigned.', TEAM_ID);
  else if (!credentials) console.warn('No App Store Connect API key (APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER): signing without notarizing.');

  const [appDir] = await packageApp(target, {
    web: process.env.GENFLOWLY_WEB_BUILD_DIR,
    arch,
    build: process.env.BUILD_NUMBER,
    sign: identity && { identity },
    notarize: credentials,
  });
  const app = path.join(appDir, `${appName(target)}.app`);
  const releaseDir = path.join(ROOT, 'out', 'release');
  fs.mkdirSync(releaseDir, { recursive: true });
  const files = releaseFiles(version, target);
  const zip = path.join(releaseDir, files.zip);
  const dmg = path.join(releaseDir, files.dmg);
  // packageApp has stapled the app, so the ZIP carries the ticket.
  makeZip(app, zip);
  makeDmg(app, dmg);
  if (identity) run('codesign', ['--sign', identity, '--timestamp', dmg]);
  if (credentials) notarizeDmg(dmg, credentials);

  const results = verify({ app, dmg, zip, target, signed: Boolean(identity), notarized: Boolean(credentials), arch });
  for (const [name, status, detail] of results) console.log(`${status.toUpperCase().padEnd(4)}  ${name}${detail ? `  — ${detail.trim().split('\n')[0]}` : ''}`);
  console.log(`\n${zip}\n${dmg}`);
  if (results.some(([, status]) => status === 'fail')) process.exit(1);
}

module.exports = { ARCHES, DEFAULT_ARCH, parseArgs, pickIdentity, findIdentity, notarizeCredentials, releaseFiles, makeZip, makeDmg, verify, filesUnder };

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
