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
 * The app's environment: hidden (UA-466) unless GENFLOWLY_VISIBLE=1 asks for the window. A run
 * from here is mostly a test on a Mac someone is working at, so nothing of it is seen by default.
 */
function appEnv(env) {
  return env.GENFLOWLY_VISIBLE === '1' ? { ...env } : { ...env, GENFLOWLY_HIDDEN: '1' };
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
  const child = spawn(executable, ['.', ...process.argv.slice(2)], { cwd: ROOT, stdio: 'inherit', env: appEnv(process.env) });
  child.on('exit', (code, signal) => process.exit(signal ? 1 : code ?? 0));
}

module.exports = { prepareDevApp, appEnv, BUNDLE_ID };

if (require.main === module) main();
