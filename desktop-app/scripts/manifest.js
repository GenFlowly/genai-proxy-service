/*
 * releases.json, the list of Mac app releases at the root of a stage's releases bucket. The proxy
 * reads it to tell the app about updates; the release workflow adds each release to it.
 *
 *   { "currentRelease": "0.2.1", "minimumVersion": "0.2.0",
 *     "releases": [ { "version": "0.2.1", "build": "57", "pubDate": "2026-12-22T10:00:00Z",
 *                     "notes": "…", "zip": "0.2.1/Unbiase Code-0.2.1.zip", "dmg": "0.2.1/Unbiase Code-0.2.1.dmg" } ] }
 *
 * Newest release first. Versions are major.minor.patch, compared number by number. minimumVersion
 * is optional: apps below it must update.
 *
 *   node scripts/manifest.js add [--in releases.json] [--out new.json | --dry-run]
 *     --version 0.2.1 --build 57 --notes "…" [--minimum 0.2.0] --zip <key> --dmg <key> [--pub-date <ISO>]
 *
 * --in may name a file that doesn't exist: the first release. --dry-run checks and writes nothing.
 */
const fs = require('fs');

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const BUILD = /^\d+(\.\d+){0,2}$/;

function isVersion(value) {
  return typeof value === 'string' && VERSION.test(value);
}

function parseVersion(value, what = 'version') {
  if (!isVersion(value)) throw new Error(`The ${what} "${value}" isn't major.minor.patch, like 0.2.1.`);
  return value.split('.').map(Number);
}

/** Negative when a is older than b, 0 when they're the same, positive when a is newer. */
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

/** Checks a manifest read from the bucket, so a broken one stops the release instead of being replaced. */
function checkManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('releases.json is not a JSON object.');
  if (!Array.isArray(manifest.releases)) throw new Error('releases.json has no "releases" list.');
  parseVersion(manifest.currentRelease, 'currentRelease in releases.json');
  if (manifest.minimumVersion !== undefined) parseVersion(manifest.minimumVersion, 'minimumVersion in releases.json');
  manifest.releases.forEach((release, index) => {
    if (!release || typeof release !== 'object') throw new Error(`releases.json's release ${index + 1} is not an object.`);
    parseVersion(release.version, `version of releases.json's release ${index + 1}`);
  });
}

function required(value, what) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new Error(`The release needs ${what}.`);
  return text;
}

/**
 * The manifest with one more release, newest first. `manifest` is the current one, or null for the
 * first release. `minimumVersion` empty or left out keeps the current minimum. Throws when the
 * version is malformed, already released or not above the newest release, when the notes are empty,
 * or when the minimum is malformed or above the new version.
 */
function addRelease(manifest, release, { minimumVersion } = {}) {
  if (manifest !== null && manifest !== undefined) checkManifest(manifest);
  const { version, build, pubDate, notes, zip, dmg } = release || {};
  parseVersion(version);
  const releases = manifest ? manifest.releases : [];
  if (releases.some((listed) => compareVersions(listed.version, version) === 0)) {
    throw new Error(`${version} is already released. Bump "version" in desktop-app/package.json.`);
  }
  const known = manifest ? [manifest.currentRelease, ...releases.map((listed) => listed.version)] : [];
  const newest = known.length ? known.reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b)) : null;
  if (newest && compareVersions(version, newest) <= 0) {
    throw new Error(`${version} is not above the current release ${newest}. Bump "version" in desktop-app/package.json.`);
  }
  const buildNumber = required(build == null ? '' : String(build), 'a build number');
  if (!BUILD.test(buildNumber)) throw new Error(`The build number "${buildNumber}" isn't a number like 57.`);
  if (typeof pubDate !== 'string' || Number.isNaN(Date.parse(pubDate))) throw new Error(`The release date "${pubDate}" isn't a date.`);
  const entry = {
    version,
    build: buildNumber,
    pubDate,
    notes: required(notes, 'notes'),
    zip: required(zip, 'the ZIP\'s key'),
    dmg: required(dmg, 'the DMG\'s key'),
  };

  const minimum = typeof minimumVersion === 'string' ? minimumVersion.trim() : '';
  let nextMinimum = manifest ? manifest.minimumVersion : undefined;
  if (minimum) {
    parseVersion(minimum, 'minimum version');
    nextMinimum = minimum;
  }
  if (nextMinimum !== undefined && compareVersions(nextMinimum, version) > 0) {
    throw new Error(`The minimum version ${nextMinimum} is above the release ${version}.`);
  }

  const next = { ...(manifest || {}), currentRelease: version };
  if (nextMinimum === undefined) delete next.minimumVersion;
  else next.minimumVersion = nextMinimum;
  next.releases = [entry, ...releases].sort((a, b) => compareVersions(b.version, a.version));
  return next;
}

/** The time now as the manifest writes it: ISO 8601 in UTC, to the second. */
function releaseDate(now = new Date()) {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument "${arg}".`);
    const name = arg.slice(2);
    if (name === 'dry-run') {
      options.dryRun = true;
      continue;
    }
    if (i + 1 >= rest.length) throw new Error(`${arg} needs a value.`);
    options[name] = rest[i + 1];
    i += 1;
  }
  return { command, options };
}

const KNOWN = ['in', 'out', 'version', 'build', 'notes', 'minimum', 'zip', 'dmg', 'pub-date', 'dryRun'];

/** The CLI; returns the new manifest. */
function cli(argv, { now = new Date(), log = console.log } = {}) {
  const { command, options } = parseArgs(argv);
  if (command !== 'add') throw new Error('Usage: node scripts/manifest.js add [--in old.json] (--out new.json | --dry-run) --version … --build … --notes … [--minimum …] --zip … --dmg …');
  const unknown = Object.keys(options).filter((name) => !KNOWN.includes(name));
  if (unknown.length) throw new Error(`Unknown option ${unknown.map((name) => `--${name}`).join(', ')}.`);
  if (!options.out && !options.dryRun) throw new Error('Give --out new.json, or --dry-run.');

  let current = null;
  if (options.in && fs.existsSync(options.in)) {
    try {
      current = JSON.parse(fs.readFileSync(options.in, 'utf8'));
    } catch (error) {
      throw new Error(`${options.in} isn't JSON: ${error.message}`, { cause: error });
    }
  }
  const next = addRelease(current, {
    version: options.version,
    build: options.build,
    pubDate: options['pub-date'] || releaseDate(now),
    notes: options.notes,
    zip: options.zip,
    dmg: options.dmg,
  }, { minimumVersion: options.minimum });

  const minimum = next.minimumVersion ? `, minimum ${next.minimumVersion}` : '';
  const first = current ? `after ${current.currentRelease}` : 'the first release';
  if (options.dryRun) {
    log(`${next.currentRelease} can be released (${first}${minimum}).`);
  } else {
    fs.writeFileSync(options.out, `${JSON.stringify(next, null, 2)}\n`);
    log(`${options.out}: ${next.currentRelease} (${first}${minimum}).`);
  }
  return next;
}

module.exports = { compareVersions, isVersion, addRelease, releaseDate, cli };

if (require.main === module) {
  try {
    cli(process.argv.slice(2));
  } catch (error) {
    // In Actions, an error annotation puts the reason on the run's summary page.
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${error.message || error}`);
    process.exit(1);
  }
}
