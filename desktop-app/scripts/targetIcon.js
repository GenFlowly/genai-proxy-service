/*
 * The icon a target's app shows. Production's is assets/icon.icns, and so are development's and
 * local's. A prod-local build (Unbiase Code Prod) gets the same icon in grayscale, so the Dock and
 * the switcher tell it from the installed app it sits next to. The gray icon is made here from the
 * original with macOS's own tools: iconutil unpacks the sizes, sips matches each to the system's
 * gray profile (the alpha channel survives), iconutil packs them again. It is made once per source
 * and kept in out/icons/.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ICON = path.join(ROOT, 'assets', 'icon.icns');
const GRAY_PROFILE = '/System/Library/ColorSync/Profiles/Generic Gray Profile.icc';
/** The targets whose icon is the gray one; src/main/dockIcon.ts GRAY_ICON_TARGETS is the same list for an unpackaged run. */
const GRAY_TARGETS = ['prod-local'];

function grayscaleIcns(source, icon) {
  const iconset = `${icon.slice(0, -'.icns'.length)}.iconset`;
  fs.rmSync(iconset, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(icon), { recursive: true });
  execFileSync('iconutil', ['-c', 'iconset', source, '-o', iconset]);
  for (const name of fs.readdirSync(iconset)) {
    if (!name.endsWith('.png')) continue;
    const png = path.join(iconset, name);
    execFileSync('sips', ['-m', GRAY_PROFILE, png, '--out', png], { stdio: 'ignore' });
  }
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', icon]);
  fs.rmSync(iconset, { recursive: true, force: true });
}

/**
 * The .icns for a target: the original for most, the gray copy for GRAY_TARGETS, made under
 * `outDir` unless one newer than the source is already there.
 */
function targetIcon(target, { source = ICON, outDir = path.join(ROOT, 'out', 'icons') } = {}) {
  if (!GRAY_TARGETS.includes(target)) return source;
  const icon = path.join(outDir, `${target}.icns`);
  const fresh = fs.existsSync(icon) && fs.statSync(icon).mtimeMs >= fs.statSync(source).mtimeMs;
  if (!fresh) grayscaleIcns(source, icon);
  return icon;
}

module.exports = { targetIcon, GRAY_TARGETS, ICON };
