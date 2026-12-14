/*
 * Makes the release people download: a universal Unbiase Code.app (Apple silicon and Intel), signed
 * with our Developer ID under the hardened runtime, notarized and stapled, in a signed, notarized
 * and stapled Unbiase Code.dmg in out/release/. Then checks it the way Gatekeeper will.
 *
 *   node scripts/release.js [production|development] [--unsigned | --require-signed]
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
const { packageApp, TEAM_ID, MINIMUM_MACOS, FUSES, bundleId } = require('./package');

const ROOT = path.join(__dirname, '..');
const { productName, version } = require(path.join(ROOT, 'package.json'));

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

/** A compressed DMG holding the app and a link to /Applications to drag it to. */
function makeDmg(app, dmg) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-dmg-'));
  try {
    run('ditto', [app, path.join(staging, path.basename(app))]);
    fs.symlinkSync('/Applications', path.join(staging, 'Applications'));
    fs.rmSync(dmg, { force: true });
    run('hdiutil', ['create', '-volname', productName, '-srcfolder', staging, '-ov', '-format', 'UDZO', '-fs', 'HFS+', dmg]);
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

function verify({ app, dmg, target, signed, notarized }) {
  const info = path.join(app, 'Contents', 'Info.plist');
  const key = (name) => run('plutil', ['-extract', name, 'raw', info]).trim();
  const unsigned = signed ? null : 'not signed';
  const unnotarized = notarized ? null : 'not notarized';
  return [
    check('universal: arm64 and x86_64', null, () => {
      const archs = run('lipo', ['-archs', path.join(app, 'Contents', 'MacOS', productName)]).trim();
      if (!/arm64/.test(archs) || !/x86_64/.test(archs)) throw new Error(`archs: ${archs}`);
      return archs;
    }),
    check('manifest', null, () => {
      const expected = {
        CFBundleName: productName, CFBundleIdentifier: bundleId(target), CFBundleShortVersionString: version,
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
  ];
}

async function main() {
  const args = process.argv.slice(2);
  const target = args.find((arg) => !arg.startsWith('--')) || 'production';
  const identity = args.includes('--unsigned') ? null : findIdentity();
  const credentials = identity ? notarizeCredentials() : null;
  if (args.includes('--require-signed') && (!identity || !credentials)) {
    console.error(identity
      ? 'No App Store Connect API key (APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER) to notarize with.'
      : `No Developer ID Application identity for team ${TEAM_ID} to sign with.`);
    process.exit(1);
  }
  if (!identity) console.warn('No Developer ID Application identity for team %s: building unsigned.', TEAM_ID);
  else if (!credentials) console.warn('No App Store Connect API key (APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER): signing without notarizing.');

  const [appDir] = await packageApp(target, {
    arch: 'universal',
    build: process.env.BUILD_NUMBER,
    sign: identity && { identity },
    notarize: credentials,
  });
  const app = path.join(appDir, `${productName}.app`);
  const releaseDir = path.join(ROOT, 'out', 'release');
  fs.mkdirSync(releaseDir, { recursive: true });
  const dmg = path.join(releaseDir, `${productName}${target === 'production' ? '' : ` (${target})`}.dmg`);
  makeDmg(app, dmg);
  if (identity) run('codesign', ['--sign', identity, '--timestamp', dmg]);
  if (credentials) notarizeDmg(dmg, credentials);

  const results = verify({ app, dmg, target, signed: Boolean(identity), notarized: Boolean(credentials) });
  for (const [name, status, detail] of results) console.log(`${status.toUpperCase().padEnd(4)}  ${name}${detail ? `  — ${detail.trim().split('\n')[0]}` : ''}`);
  console.log(`\n${dmg}`);
  if (results.some(([, status]) => status === 'fail')) process.exit(1);
}

module.exports = { pickIdentity, findIdentity, notarizeCredentials, makeDmg, verify };

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
