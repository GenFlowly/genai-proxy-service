/*
 * Runs the unpackaged app under its own name and icon. macOS names an app in the menu bar and the
 * Dock after the running bundle, which for `electron .` is Electron's own Electron.app. This keeps
 * an APFS clone of it in .dev-app/ named Unbiase Code Local (or the target's name), with the app's icon and bundle ID, rebuilt
 * when Electron or the icon changes; node_modules is never touched.
 *
 *   node scripts/devApp.js [electron args...]   prepares the clone, then runs it on this folder
 */
const { execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { appName, bundleId, TARGETS } = require('./package');
const { targetIcon } = require('./targetIcon');
/** The target the clone runs as: GENFLOWLY_BUILD_TARGET (`npm run start:prod`), else local. */
const TARGET = TARGETS.includes(process.env.GENFLOWLY_BUILD_TARGET) ? process.env.GENFLOWLY_BUILD_TARGET : 'local';
const BUNDLE_ID = bundleId(TARGET);

function hashFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** What the clone was made from; a change in any of it makes a new clone. */
function stampFor({ electronApp, icon, name }) {
  return {
    name,
    bundleId: BUNDLE_ID,
    electron: hashFile(path.join(electronApp, 'Contents', 'Info.plist')),
    icon: hashFile(icon),
  };
}

function plist(file, key, value) {
  execFileSync('plutil', ['-replace', key, '-string', value, file]);
}

/**
 * Makes `<devDir>/<name>.app` from Electron.app unless an up-to-date one is there. Returns its
 * executable. `sign` re-signs the clone ad hoc, which Apple silicon needs after the edits.
 */
function prepareDevApp({ electronApp, icon, devDir, name = appName(TARGET), sign = true }) {
  const app = path.join(devDir, `${name}.app`);
  const stampFile = path.join(devDir, 'stamp.json');
  const stamp = stampFor({ electronApp, icon, name });
  const executable = path.join(app, 'Contents', 'MacOS', 'Electron');
  let current;
  try {
    current = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  } catch {
    current = null;
  }
  if (current && JSON.stringify(current) === JSON.stringify(stamp) && fs.existsSync(executable)) return executable;

  fs.rmSync(devDir, { recursive: true, force: true });
  fs.mkdirSync(devDir, { recursive: true });
  // -c clones on APFS: instant and takes no space until a file changes.
  execFileSync('cp', ['-cR', electronApp, app]);
  const info = path.join(app, 'Contents', 'Info.plist');
  plist(info, 'CFBundleName', name);
  plist(info, 'CFBundleDisplayName', name);
  plist(info, 'CFBundleIdentifier', BUNDLE_ID);
  plist(info, 'CFBundleIconFile', 'app.icns');
  fs.copyFileSync(icon, path.join(app, 'Contents', 'Resources', 'app.icns'));
  if (sign) execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'ignore' });
  fs.writeFileSync(stampFile, JSON.stringify(stamp));
  return executable;
}

/**
 * The app's environment. `npm start` is a person's launch, so the window shows as always; a test
 * passes GENFLOWLY_HIDDEN=1 (UA-466) and nothing of the run is seen. The test harness and the
 * packaged smokes set it themselves.
 */
function appEnv(env) {
  return { ...env };
}

/** The web app, beside this one in the repository. */
const WEB_APP = path.join(ROOT, '..', 'genai-react-app');
/** The Mac web build each target shows: prod-local shows production's. */
const WEB_TARGET = { development: 'development', production: 'production', 'prod-local': 'production' };

/** The newest change under `dir`, in ms. */
function newest(dir) {
  let latest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    latest = Math.max(latest, entry.isDirectory() ? newest(full) : fs.statSync(full).mtimeMs);
  }
  return latest;
}

/**
 * The web build a target other than local shows: the Mac web build a release bundles, not the live site. On the live site
 * the site's own sign-in lives only in the page's memory (no token may be kept in browser storage), so a reload or a new
 * launch signs the person out; with the bundled page the app signs in itself and keeps it in the Keychain, as a release
 * does. Built again when it is missing, was made for another target, or the web app's source is newer.
 * GENFLOWLY_WEB_BUILD_DIR, when set, is used as it is.
 */
function releaseWebBuild({ target, env, webApp = WEB_APP, stampFile = path.join(ROOT, '.dev-app', 'web-build.json'), build }) {
  const webTarget = WEB_TARGET[target];
  if (!webTarget || env.GENFLOWLY_WEB_BUILD_DIR) return env.GENFLOWLY_WEB_BUILD_DIR ?? null;
  const dir = path.join(webApp, 'build-mac');
  let stamp;
  try {
    stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  } catch {
    stamp = null;
  }
  const sourceChanged = newest(path.join(webApp, 'src'));
  const built = fs.existsSync(path.join(dir, 'index.html')) && stamp?.target === webTarget && stamp.builtAt >= sourceChanged;
  if (!built) {
    build(webTarget, webApp);
    fs.mkdirSync(path.dirname(stampFile), { recursive: true });
    fs.writeFileSync(stampFile, JSON.stringify({ target: webTarget, builtAt: Date.now() }));
  }
  return dir;
}

function buildWeb(webTarget, webApp) {
  console.log(`Building the Mac web build for ${webTarget} (genai-react-app build:mac:${webTarget})...`);
  execFileSync('npm', ['run', `build:mac:${webTarget}`], { cwd: webApp, stdio: 'inherit' });
}

function electronAppPath() {
  // The electron package exports the path of its binary: <...>/Electron.app/Contents/MacOS/Electron.
  return path.resolve(require('electron'), '..', '..', '..');
}

function main() {
  if (process.platform !== 'darwin') {
    console.error('devApp.js is for macOS; elsewhere run `electron .`');
    process.exit(64);
  }
  const executable = prepareDevApp({
    electronApp: electronAppPath(),
    icon: targetIcon(TARGET),
    devDir: path.join(ROOT, '.dev-app'),
  });
  const webBuildDir = releaseWebBuild({ target: TARGET, env: process.env, build: buildWeb });
  const env = { ...appEnv(process.env), ...(webBuildDir && { GENFLOWLY_WEB_BUILD_DIR: webBuildDir }) };
  const child = spawn(executable, ['.', ...process.argv.slice(2)], { cwd: ROOT, stdio: 'inherit', env });
  child.on('exit', (code, signal) => process.exit(signal ? 1 : code ?? 0));
}

module.exports = { prepareDevApp, appEnv, releaseWebBuild, BUNDLE_ID };

if (require.main === module) main();
