/*
 * releases.json, the list of Mac app releases at the root of a stage's releases bucket. The proxy
 * reads it to tell the app about updates; the release workflow adds each release to it.
 *
 *   { "currentRelease": "0.2.1", "minimumVersion": "0.2.0",
 *     "releases": [ { "version": "0.2.1", "build": "57", "pubDate": "2026-12-22T10:00:00Z", "commit": "8cd7b7cb…",
 *                     "arch": "arm64", "notes": "…", "zip": "0.2.1/Unbiase Code-0.2.1.zip", "sha256": "…",
 *                     "dmg": "0.2.1/Unbiase Code-0.2.1.dmg" } ] }
 *
 * Newest release first. Versions are major.minor.patch, compared number by number. minimumVersion
 * is optional: apps below it must update. `commit` is what the release was built from; the next
 * release's notes may come from the commits since it. `notes` is left out when there are none, and the
 * update toast then names only the version. `arch` is which Macs the release runs on: "arm64"
 * (Apple silicon only, every release since 2026-12-23) or "universal" (Apple silicon and Intel);
 * a release without it is universal, from before the key. The proxy passes it through the feed and
 * an Intel Mac's app declines a release it can't run instead of downloading it. `sha256` is the
 * zip's SHA-256, computed by `add` from the built zip (--zip-file); the proxy passes it through the
 * feed and the app refuses an update whose zip doesn't match it, or that has none (UA-711).
 *
 * `models` (optional) lists the embedding model packages the Mac app may download (UA-475,
 * UA-476), one entry per model id, as scripts/models/fetch.mjs --entry writes them plus the
 * package's key and date:
 *   { "id": "qwen3-embedding-0.6b", "version": "1", "name": "…", "dims": 1024, "maxTokens": 32768, "pooling": "last",
 *     "license": "Apache-2.0", "queryPrefix": "…", "variants": { "int8": "onnx/model_quantized.onnx" },
 *     "files": [ { "path": "…", "size": 1, "sha256": "…" } ], "bytes": 1, "sha256": "…",
 *     "package": "models/qwen3-embedding-0.6b/1/package.zip", "pubDate": "2026-12-22T10:00:00Z" }
 * The proxy's feed passes each entry on with `packageUrl`, a link to its package. Publishing a
 * model again replaces its entry.
 *
 * `engines` (optional) lists the engine packages (UA-601), one entry per engine version, as
 * scripts/engine/build.js --entry writes them plus the package's key and date:
 *   { "version": "1.0.0", "python": "3.11.18", "minimumMacOS": "14.0", "files": 22645, "unpackedBytes": 1,
 *     "bytes": 1, "sha256": "…", "manifestSha256": "…", "package": "engines/1.0.0/engine.zip", "pubDate": "…" }
 * A release names the engine version it is paired with (`engine`, from resources/engine/engine.json) and
 * the oldest macOS it runs on (`minimumMacOS`, scripts/package.js MINIMUM_MACOS): the updater
 * downloads that engine before it installs the release, and a Mac below the floor declines it.
 *
 *   node scripts/manifest.js next [--in releases.json] --floor <package.json's version>
 *   node scripts/manifest.js last-commit [--in releases.json]
 *   node scripts/manifest.js add [--in releases.json] [--out new.json | --dry-run]
 *     --version 0.2.1 --build 57 [--commit <sha>] [--notes "…"] [--minimum 0.2.0] [--notes-file release-notes.json]
 *     [--commit-notes "…"] --zip <key> --zip-file <the built zip> --dmg <key> [--pub-date <ISO>] [--arch arm64|universal]
 *     [--engine <engine version>] [--minimum-macos 14.0]
 *   node scripts/manifest.js released [--in releases.json] --version 0.2.1
 *   git log --format=%B%x00 <last commit>..HEAD -- . | node scripts/manifest.js commit-notes
 *   node scripts/manifest.js add-model [--in releases.json] [--out new.json | --dry-run] --entry model.json --package <key> [--pub-date <ISO>]
 *   node scripts/manifest.js add-engine [--in releases.json] [--out new.json | --dry-run] --entry engine.json --package <key> [--pub-date <ISO>]
 *
 * --in may name a file that doesn't exist: the first release. `next` prints the version to release:
 * one patch above the stage's newest release, or --floor when the stage has none or is below it, so
 * a bump of package.json's minor or major still takes effect. `last-commit` prints the current
 * release's commit, or nothing. --dry-run checks and writes nothing. Notes and a minimum left empty
 * come from the version's entry in --notes-file; notes still empty are --commit-notes (what
 * commit-notes printed), and else none. Written notes win over the commits. An entry in
 * --notes-file for a higher major or minor than --version stops `add` (see unreachedNotes).
 * `released` prints true when the manifest already lists the version, else false. `commit-notes`
 * reads commit messages, newest first and each ended by a NUL, and prints their `Release-note:`
 * lines as the notes (see notesFromCommits), or nothing when none has one.
 * --arch is arm64 unless given; an arm64 release's notes end with ARCH_NOTE, added once.
 * `add-model` puts a model package's entry (--entry, from fetch.mjs) into `models` under the
 * package's key, replacing the model's earlier entry; the releases are left as they are, and the
 * stage must have one already. `add-engine` does the same for an engine package, by version; an
 * entry for a version already listed replaces it. A release given --engine needs that version listed,
 * and one that isn't older than package.json's lowestEngine; an empty --engine, a build without a
 * pin, is refused too. Only a first release by hand, on a stage that lists no engine yet, leaves
 * --engine out.
 */
const crypto = require('crypto');
const fs = require('fs');

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const BUILD = /^\d+(\.\d+){0,2}$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
/** Which Macs a release runs on; a release without `arch` is universal. */
const ARCHES = ['arm64', 'universal'];
const DEFAULT_ARCH = 'arm64';
/** The line an arm64 release's notes end with, so the toast says it before anyone downloads. */
const ARCH_NOTE = 'Requires a Mac with Apple silicon.';
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const POOLINGS = ['cls', 'mean', 'last'];
/** A macOS version as Info.plist's LSMinimumSystemVersion writes it: 14.0, 14.4, 15.1.2. */
const MACOS = /^\d{2}(\.\d+){0,2}$/;
const { MINIMUM_MACOS } = require('./package');
/** The oldest engine this app's code works with; see the README's Releasing for when to raise it. */
const { lowestEngine: LOWEST_ENGINE } = require('../package.json');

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
    if (release.arch !== undefined) parseArch(release.arch, `arch of releases.json's release ${index + 1}`);
    if (release.minimumMacOS !== undefined) parseMacOS(release.minimumMacOS, `minimumMacOS of releases.json's release ${index + 1}`);
    if (release.engine !== undefined) parseVersion(release.engine, `engine of releases.json's release ${index + 1}`);
  });
  if (manifest.engines !== undefined) {
    if (!Array.isArray(manifest.engines)) throw new Error('releases.json\'s "engines" is not a list.');
    manifest.engines.forEach((engine, index) => checkEngine(engine, `releases.json's engine ${index + 1}`));
  }
  if (manifest.models !== undefined) {
    if (!Array.isArray(manifest.models)) throw new Error('releases.json\'s "models" is not a list.');
    manifest.models.forEach((model, index) => checkModel(model, `releases.json's model ${index + 1}`));
  }
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

/** Checks one `models` entry: what the Mac app needs to download and verify the package. */
function checkModel(model, what) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) throw new Error(`${what} is not an object.`);
  if (typeof model.id !== 'string' || !MODEL_ID.test(model.id)) throw new Error(`${what} has no id.`);
  if (typeof model.version !== 'string' || !model.version.trim()) throw new Error(`${what} (${model.id}) has no version.`);
  if (!isCount(model.dims) || model.dims === 0) throw new Error(`${what} (${model.id}) has no dims.`);
  if (!isCount(model.maxTokens) || model.maxTokens === 0) throw new Error(`${what} (${model.id}) has no maxTokens.`);
  if (!POOLINGS.includes(model.pooling)) throw new Error(`${what} (${model.id}) pools with "${model.pooling}", not one of ${POOLINGS.join(', ')}.`);
  if (!model.variants || typeof model.variants !== 'object' || !Object.keys(model.variants).length) throw new Error(`${what} (${model.id}) has no variants.`);
  if (!Array.isArray(model.files) || !model.files.length) throw new Error(`${what} (${model.id}) lists no files.`);
  model.files.forEach((file, index) => {
    if (!file || typeof file !== 'object' || typeof file.path !== 'string' || !file.path || !isCount(file.size) || !SHA256.test(String(file.sha256))) {
      throw new Error(`${what} (${model.id}) file ${index + 1} needs a path, a size and a sha256.`);
    }
  });
  if (!isCount(model.bytes) || model.bytes === 0) throw new Error(`${what} (${model.id}) has no package size (bytes).`);
  if (!SHA256.test(String(model.sha256))) throw new Error(`${what} (${model.id}) has no package sha256.`);
  if (typeof model.package !== 'string' || !model.package.trim()) throw new Error(`${what} (${model.id}) has no package key.`);
  if (typeof model.pubDate !== 'string' || Number.isNaN(Date.parse(model.pubDate))) throw new Error(`${what} (${model.id}) has no date.`);
}

/**
 * The manifest with a model package listed, replacing the model's earlier entry, the models in
 * id order. The stage must have released the app already: the proxy reads a manifest only with
 * its current release, so a models-only one would offer nothing. Throws when the entry is
 * incomplete or the manifest is malformed.
 */
function addModel(manifest, entry, { packageKey, pubDate } = {}) {
  if (manifest === null || manifest === undefined) throw new Error('No releases.json yet: release the app to this stage first, so the feed has a current release.');
  checkManifest(manifest);
  const model = {
    ...(entry && typeof entry === 'object' ? entry : {}),
    package: typeof packageKey === 'string' ? packageKey.trim() : '',
    pubDate,
  };
  checkModel(model, 'The model entry');
  const rest = (manifest.models || []).filter((listed) => listed.id !== model.id);
  const next = { ...manifest };
  next.models = [...rest, model].sort((a, b) => a.id.localeCompare(b.id));
  return next;
}

/** A macOS version as the manifest writes it; throws when it isn't one. */
function parseMacOS(value, what = 'minimumMacOS') {
  if (typeof value !== 'string' || !MACOS.test(value)) throw new Error(`The ${what} "${value}" isn't a macOS version like 14.0.`);
  return value;
}

/** Checks one `engines` entry: what the Mac app needs to download and check the package. */
function checkEngine(engine, what) {
  if (!engine || typeof engine !== 'object' || Array.isArray(engine)) throw new Error(`${what} is not an object.`);
  parseVersion(engine.version, `version of ${what}`);
  if (!isCount(engine.bytes) || engine.bytes === 0) throw new Error(`${what} (${engine.version}) has no package size (bytes).`);
  if (!SHA256.test(String(engine.sha256))) throw new Error(`${what} (${engine.version}) has no package sha256.`);
  if (!SHA256.test(String(engine.manifestSha256))) throw new Error(`${what} (${engine.version}) has no manifestSha256.`);
  if (engine.minimumMacOS !== undefined) parseMacOS(engine.minimumMacOS, `minimumMacOS of ${what}`);
  if (engine.signed === false) throw new Error(`${what} (${engine.version}) is not signed: build it with --identity.`);
  if (typeof engine.package !== 'string' || !engine.package.trim()) throw new Error(`${what} (${engine.version}) has no package key.`);
  if (typeof engine.pubDate !== 'string' || Number.isNaN(Date.parse(engine.pubDate))) throw new Error(`${what} (${engine.version}) has no date.`);
}

/**
 * The manifest with an engine package listed, replacing an earlier entry of the same version, the
 * engines newest first. The stage must have released the app already, as for a model.
 */
function addEngine(manifest, entry, { packageKey, pubDate } = {}) {
  if (manifest === null || manifest === undefined) throw new Error('No releases.json yet: release the app to this stage first, so the feed has a current release.');
  checkManifest(manifest);
  const engine = {
    ...(entry && typeof entry === 'object' ? entry : {}),
    package: typeof packageKey === 'string' ? packageKey.trim() : '',
    pubDate,
  };
  checkEngine(engine, 'The engine entry');
  const rest = (manifest.engines || []).filter((listed) => listed.version !== engine.version);
  return { ...manifest, engines: [...rest, engine].sort((a, b) => compareVersions(b.version, a.version)) };
}

/** `arch` as the manifest writes it; throws when it isn't one of ARCHES. */
function parseArch(value, what = 'arch') {
  if (!ARCHES.includes(value)) throw new Error(`The ${what} "${value}" isn't one of ${ARCHES.join(', ')}.`);
  return value;
}

/** The notes with ARCH_NOTE at the end when the release is arm64, once; universal notes as they are. */
function notesForArch(notes, arch) {
  const text = typeof notes === 'string' ? notes.trim() : '';
  if (arch !== 'arm64' || text.includes(ARCH_NOTE)) return text;
  return text ? `${text} ${ARCH_NOTE}` : ARCH_NOTE;
}

/** Refuses a release whose pinned engine lacks what the app asks of it: it would start, and parts of it would fail. */
function checkLowestEngine(engine, lowest) {
  parseVersion(lowest, 'lowestEngine in desktop-app/package.json');
  const pinned = engine.trim();
  if (pinned && compareVersions(pinned, lowest) >= 0) return;
  throw new Error(`This app needs engine ${lowest} or newer, but resources/engine/engine.json pins ${pinned ? `engine ${pinned}` : 'no engine'}. `
    + `Until it pins one, no Mac app is released, and this failure is meant. If production's feed doesn't list engine ${lowest} yet, publish it once all of its code is on main, `
    + "by raising genai-engine/hosts/mac/VERSION to it. Then commit the pin that Mac Engine Publish shows in its run's summary.");
}

function required(value, what) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new Error(`The release needs ${what}.`);
  return text;
}

/**
 * The manifest with one more release, newest first. `manifest` is the current one, or null for the
 * first release. Empty notes are left out. `arch` left out is arm64. `minimumVersion` empty or left
 * out keeps the current minimum. Throws when the version is malformed, already released or not
 * above the newest release, when the arch isn't one of ARCHES, or when the minimum is malformed or
 * above the new version.
 */
function addRelease(manifest, release, { minimumVersion, requireSha256 = true } = {}) {
  if (manifest !== null && manifest !== undefined) checkManifest(manifest);
  const { version, build, pubDate, commit, notes, zip, sha256, dmg, arch = DEFAULT_ARCH, engine, minimumMacOS = MINIMUM_MACOS } = release || {};
  parseVersion(version);
  parseArch(arch);
  parseMacOS(minimumMacOS);
  if (engine !== undefined && engine !== null && engine !== '') {
    parseVersion(engine, 'engine version');
    if (!(manifest?.engines || []).some((listed) => listed.version === engine)) throw new Error(`The engine ${engine} the release is paired with isn't in releases.json's engines: publish it first (add-engine).`);
  }
  const releases = manifest ? manifest.releases : [];
  if (releases.some((listed) => compareVersions(listed.version, version) === 0)) {
    throw new Error(`${version} is already released.`);
  }
  const newest = newestVersion(manifest);
  if (newest && compareVersions(version, newest) <= 0) {
    throw new Error(`${version} is not above the current release ${newest}.`);
  }
  const buildNumber = required(build == null ? '' : String(build), 'a build number');
  if (!BUILD.test(buildNumber)) throw new Error(`The build number "${buildNumber}" isn't a number like 57.`);
  if (typeof pubDate !== 'string' || Number.isNaN(Date.parse(pubDate))) throw new Error(`The release date "${pubDate}" isn't a date.`);
  const sha = typeof commit === 'string' ? commit.trim().toLowerCase() : '';
  if (sha && !COMMIT.test(sha)) throw new Error(`The commit "${commit}" isn't a git SHA.`);
  const text = typeof notes === 'string' ? notes.trim() : '';
  const digest = typeof sha256 === 'string' ? sha256.trim().toLowerCase() : '';
  if (digest ? !SHA256.test(digest) : requireSha256) throw new Error("The ZIP's SHA-256 is missing or isn't 64 hex digits: give --zip-file, the built zip.");
  const entry = {
    version,
    build: buildNumber,
    pubDate,
    ...(sha ? { commit: sha } : {}),
    arch,
    minimumMacOS,
    ...(engine ? { engine } : {}),
    ...(text ? { notes: text } : {}),
    zip: required(zip, 'the ZIP\'s key'),
    ...(digest ? { sha256: digest } : {}),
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

/** The newest version the manifest knows, current or listed; null for the first release. */
function newestVersion(manifest) {
  if (manifest === null || manifest === undefined) return null;
  const known = [manifest.currentRelease, ...manifest.releases.map((listed) => listed.version)];
  return known.reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b));
}

/**
 * The version the next release gets: one patch above the stage's newest release, or `floor`
 * (desktop-app/package.json's version) when the stage has no release yet or is below it. So the
 * workflow counts patches by itself, and a bump of package.json's minor or major still takes effect.
 */
function nextVersion(manifest, floor) {
  parseVersion(floor, 'version in desktop-app/package.json');
  if (manifest !== null && manifest !== undefined) checkManifest(manifest);
  const newest = newestVersion(manifest);
  if (!newest || compareVersions(floor, newest) > 0) return floor;
  const [major, minor, patch] = parseVersion(newest);
  return `${major}.${minor}.${patch + 1}`;
}

/** The commit the current release was built from, or '' when the manifest doesn't record one. */
function lastCommit(manifest) {
  if (manifest === null || manifest === undefined) return '';
  checkManifest(manifest);
  const current = manifest.releases.find((listed) => compareVersions(listed.version, manifest.currentRelease) === 0);
  return current && typeof current.commit === 'string' ? current.commit : '';
}

/** Whether the manifest lists the version; null, the first release, lists none. */
function isReleased(manifest, version) {
  parseVersion(version);
  if (manifest === null || manifest === undefined) return false;
  checkManifest(manifest);
  return manifest.releases.some((listed) => compareVersions(listed.version, version) === 0);
}

/**
 * The notes and minimum version release-notes.json gives a version, either missing when it gives
 * none: { "0.2.1": { "notes": "…", "minimumVersion": "0.2.0" } }. A release pushed to development
 * takes them from there; one run by hand may give its own.
 */
function notesFor(notesFile, version) {
  if (!notesFile || typeof notesFile !== 'object' || Array.isArray(notesFile)) throw new Error('The release notes file is not a JSON object.');
  const entry = Object.prototype.hasOwnProperty.call(notesFile, version) ? notesFile[version] : undefined;
  if (entry === undefined) return {};
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`The release notes for ${version} are not an object with "notes".`);
  return { notes: entry.notes, minimumVersion: entry.minimumVersion };
}

/**
 * The versions release-notes.json gives notes for that a release of `version`'s line can never
 * reach: a higher major or minor. Counting only raises the patch, so they wait for package.json's
 * version to be raised, and `add` refuses to release without them. Empty for a malformed version,
 * which addRelease refuses itself.
 */
function unreachedNotes(notesFile, version) {
  if (!notesFile || typeof notesFile !== 'object' || Array.isArray(notesFile)) throw new Error('The release notes file is not a JSON object.');
  if (!isVersion(version)) return [];
  const [major, minor] = parseVersion(version);
  return Object.keys(notesFile).filter((listed) => {
    if (!isVersion(listed)) return false;
    const [listedMajor, listedMinor] = parseVersion(listed);
    return listedMajor > major || (listedMajor === major && listedMinor > minor);
  }).sort(compareVersions);
}

/** The line of a commit message that gives the update toast a sentence: "Release-note: …". */
const RELEASE_NOTE = /^release-note:[ \t]*(.*)$/i;
/** What a commit writes there when the person updating notices nothing. */
const NO_NOTE = /^(none|no|n\/a|-)\.?$/i;
/** A trailer line, such as "Co-Authored-By: …", which ends a release note wrapped over lines. */
const TRAILER = /^[A-Za-z][A-Za-z0-9-]*:\s/;
/** A list of Linear issue ids in parentheses: " (UA-404)", " (UA-409, UA-411)". */
const ISSUE_IDS = /\s*\((?:[A-Z][A-Z0-9]*-\d+)(?:\s*,\s*[A-Z][A-Z0-9]*-\d+)*\)/g;

/**
 * Release notes from commit messages, newest first: each `Release-note:` line, written for the
 * person updating, as a sentence without issue ids; at most `max`, once each. A note may wrap onto
 * the lines after it, up to a blank line or the next trailer. Subjects are never used: they are
 * written for whoever reads the code, and a line that only says "none" is no note. Empty when no message has a note.
 */
function notesFromCommits(messages, max = 3) {
  const lines = [];
  for (const message of messages) {
    const rows = message.split('\n');
    for (let i = 0; i < rows.length && lines.length < max; i += 1) {
      const match = RELEASE_NOTE.exec(rows[i].trim());
      if (!match) continue;
      let text = match[1];
      while (i + 1 < rows.length && rows[i + 1].trim() && !TRAILER.test(rows[i + 1].trim())) {
        i += 1;
        text = `${text} ${rows[i].trim()}`;
      }
      text = text.replace(ISSUE_IDS, '').replace(/\s+/g, ' ').trim();
      if (!text || NO_NOTE.test(text)) continue;
      const line = `${text[0].toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;
      if (!lines.includes(line)) lines.push(line);
    }
    if (lines.length >= max) break;
  }
  return lines.join(' ');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} isn't JSON: ${error.message}`, { cause: error });
  }
}

function given(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** A file's SHA-256, lowercase hex, read a piece at a time. */
function fileSha256(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = new Uint8Array(1 << 20);
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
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

const KNOWN = {
  add: ['in', 'out', 'version', 'build', 'commit', 'notes', 'minimum', 'notes-file', 'commit-notes', 'zip', 'zip-file', 'dmg', 'pub-date', 'arch', 'engine', 'minimum-macos', 'dryRun'],
  'add-model': ['in', 'out', 'entry', 'package', 'pub-date', 'dryRun'],
  'add-engine': ['in', 'out', 'entry', 'package', 'pub-date', 'dryRun'],
  released: ['in', 'version'],
  next: ['in', 'floor'],
  'last-commit': ['in'],
  'commit-notes': [],
};
const USAGE = 'Usage: node scripts/manifest.js add [--in old.json] (--out new.json | --dry-run) --version … --build … [--commit …] [--notes …] [--minimum …] [--notes-file …] [--commit-notes …] --zip … --zip-file … --dmg … [--arch arm64|universal]\n'
  + '       node scripts/manifest.js released [--in releases.json] --version …\n'
  + '       node scripts/manifest.js next [--in releases.json] --floor …\n'
  + '       node scripts/manifest.js last-commit [--in releases.json]\n'
  + '       git log --format=%B%x00 … | node scripts/manifest.js commit-notes\n'
  + '       node scripts/manifest.js add-model [--in old.json] (--out new.json | --dry-run) --entry model.json --package <key>\n'
  + '       node scripts/manifest.js add-engine [--in old.json] (--out new.json | --dry-run) --entry engine.json --package <key>';

/**
 * The CLI; `add` returns the new manifest, `released` whether the version is listed, `next` the
 * version to release, `last-commit` the current release's commit, `commit-notes` the notes made
 * from the commit messages on standard input.
 */
function cli(argv, { now = new Date(), log = console.log, readInput = () => fs.readFileSync(0, 'utf8'), lowestEngine = LOWEST_ENGINE } = {}) {
  const { command, options } = parseArgs(argv);
  if (!Object.prototype.hasOwnProperty.call(KNOWN, command)) throw new Error(USAGE);
  const unknown = Object.keys(options).filter((name) => !KNOWN[command].includes(name));
  if (unknown.length) throw new Error(`Unknown option ${unknown.map((name) => `--${name}`).join(', ')}.`);

  if (command === 'commit-notes') {
    const notes = notesFromCommits(readInput().split('\0').filter((message) => message.trim()));
    log(notes);
    return notes;
  }
  const current = options.in && fs.existsSync(options.in) ? readJson(options.in) : null;
  if (command === 'released') {
    const released = isReleased(current, options.version);
    log(String(released));
    return released;
  }
  if (command === 'next') {
    const version = nextVersion(current, options.floor);
    log(version);
    return version;
  }
  if (command === 'last-commit') {
    const commit = lastCommit(current);
    log(commit);
    return commit;
  }
  if (!options.out && !options.dryRun) throw new Error('Give --out new.json, or --dry-run.');

  if (command === 'add-model') {
    if (!options.entry) throw new Error('Give --entry model.json, as scripts/models/fetch.mjs --entry wrote it.');
    const next = addModel(current, readJson(options.entry), { packageKey: options.package, pubDate: options['pub-date'] || releaseDate(now) });
    const model = next.models.find((listed) => listed.package === (options.package || '').trim());
    const line = `${model.id} ${model.version} (${model.bytes} bytes at ${model.package})`;
    if (options.dryRun) {
      log(`${line} can be published.`);
    } else {
      fs.writeFileSync(options.out, `${JSON.stringify(next, null, 2)}\n`);
      log(`${options.out}: ${line}.`);
    }
    return next;
  }

  if (command === 'add-engine') {
    if (!options.entry) throw new Error('Give --entry engine.json, as scripts/engine/build.js wrote it.');
    const next = addEngine(current, readJson(options.entry), { packageKey: options.package, pubDate: options['pub-date'] || releaseDate(now) });
    const engine = next.engines.find((listed) => listed.package === (options.package || '').trim());
    const line = `engine ${engine.version} (${engine.bytes} bytes at ${engine.package})`;
    if (options.dryRun) {
      log(`${line} can be published.`);
    } else {
      fs.writeFileSync(options.out, `${JSON.stringify(next, null, 2)}\n`);
      log(`${options.out}: ${line}.`);
    }
    return next;
  }

  if (options.engine !== undefined) checkLowestEngine(options.engine, lowestEngine);
  const notesFile = options['notes-file'] ? readJson(options['notes-file']) : null;
  const unreached = notesFile ? unreachedNotes(notesFile, options.version) : [];
  if (unreached.length) {
    throw new Error(`${options['notes-file']} has notes for ${unreached.join(', ')}, which ${options.version} can't take: counting raises only the patch. `
      + `Raise package.json's version to ${unreached[0]} so this release is ${unreached[0]}.`);
  }
  const fromFile = notesFile ? notesFor(notesFile, options.version) : {};
  // A dry run before the build checks the rest; the release written always carries the zip's SHA-256.
  if (!options.dryRun && !given(options['zip-file'])) throw new Error('Give --zip-file, the built zip, so its SHA-256 goes in the release.');
  const sha256 = given(options['zip-file']) ? fileSha256(options['zip-file']) : undefined;
  const arch = parseArch(given(options.arch) ? options.arch.trim() : DEFAULT_ARCH, 'arch');
  const notes = notesForArch([options.notes, fromFile.notes, options['commit-notes']].find(given) ?? '', arch);
  const next = addRelease(current, {
    version: options.version,
    build: options.build,
    pubDate: options['pub-date'] || releaseDate(now),
    commit: options.commit,
    arch,
    notes,
    zip: options.zip,
    sha256,
    dmg: options.dmg,
    ...(given(options.engine) && { engine: options.engine.trim() }),
    ...(given(options['minimum-macos']) && { minimumMacOS: options['minimum-macos'].trim() }),
  }, { minimumVersion: given(options.minimum) ? options.minimum : fromFile.minimumVersion, requireSha256: !options.dryRun });

  const minimum = next.minimumVersion ? `, minimum ${next.minimumVersion}` : '';
  const first = current ? `after ${current.currentRelease}` : 'the first release';
  if (options.dryRun) {
    log(`${next.currentRelease} (${arch}) can be released (${first}${minimum}).`);
  } else {
    fs.writeFileSync(options.out, `${JSON.stringify(next, null, 2)}\n`);
    log(`${options.out}: ${next.currentRelease} (${arch}, ${first}${minimum}).`);
  }
  return next;
}

module.exports = { ARCHES, ARCH_NOTE, compareVersions, isVersion, addRelease, addModel, addEngine, isReleased, nextVersion, lastCommit, notesFor, notesForArch, notesFromCommits, unreachedNotes, releaseDate, fileSha256, cli };

if (require.main === module) {
  try {
    cli(process.argv.slice(2));
  } catch (error) {
    // In Actions, an error annotation puts the reason on the run's summary page.
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${error.message || error}`);
    process.exit(1);
  }
}
