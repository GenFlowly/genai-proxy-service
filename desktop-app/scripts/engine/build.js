/*
 * Builds the engine package (UA-600, I-9 rule 16): the Python engine as the Mac app runs it, a
 * signed CPython 3.11 tree for Apple silicon with the engine's code and its packages, zipped.
 *
 *   node scripts/engine/build.js [--version <must match hosts/mac/VERSION>] [--out out/engine] [--source ../genai-engine]
 *     [--identity "Developer ID Application: …" | --unsigned] [--cache <dir>] [--import hosts.mac,…]
 *     [--zip <file>] [--entry <file>]
 *
 * 1. python-build-standalone's CPython 3.11 aarch64-apple-darwin `install_only` tarball, the pinned
 *    release (PYTHON), checked against its sha256.
 * 2. The Mac host's lock, genai-engine/hosts/mac/requirements.lock.txt (the one source of the Mac
 *    tree's packages, compiled by the Python side against the cloud lock), installed with --no-deps
 *    --only-binary=:all: --platform macosx_14_0_arm64 into the tree's own site-packages. The build
 *    first checks it against the cloud lock: none of the cloud-only packages (CLOUD_ONLY), and every
 *    package both name at the same version; otherwise it stops.
 * 3. The engine's code (genai-engine without its tests, evals and deploy files) at the package's
 *    root, where `bin/python3.11 -m hosts.mac` finds it (cwd = the root), and beside it our library's
 *    source, encoding_library, from the encoding-library folder next to the source: no index has it.
 *    tiktoken_cache holds the token encoding its chunker counts with, loaded once by the build to
 *    check it against its own sha256 (the sidecar has no network to fetch one).
 * 4. Pruned: caches, tests, pip, Tcl/Tk, headers, the static libpython, every bin/ entry but the
 *    interpreter, .dist-info cruft. No symlink may remain: the zip carries files only.
 * 5. Bytecode for every module the Mac host imports (--import), every module of our own
 *    packages (OWN_PACKAGES) and the heavy packages it imports lazily (WARM_IMPORTS), unchecked-hash .pyc beside each
 *    source, so nothing is compiled at launch and nothing is ever written into the tree: the app runs
 *    it with PYTHONDONTWRITEBYTECODE, and the hash check at launch covers the .pyc files too.
 * 6. THIRD_PARTY_LICENSES.txt from every installed distribution's metadata and licence files, and
 *    CPython's; our own packages are named there as ours.
 * 7. Every Mach-O file thinned to arm64 and signed deepest first with the hardened runtime, a secure
 *    timestamp, no entitlements and its own --identifier; each verified with codesign --strict.
 * 8. engine-manifest.json: every file's path, size, sha256 and whether it is executable. The app pins
 *    the manifest's sha256 (resources/engine/engine.json) and checks every file against it before
 *    each launch.
 * 9. The zip (deflated, no zip64, as src/models/zip.ts reads it) and the feed entry
 *    (scripts/manifest.js add-engine).
 */
/* global Buffer, URL, fetch */
const { execFileSync, spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..', '..');
const REPO = path.join(ROOT, '..');

/** python-build-standalone's release, pinned with its sha256 (the release's SHA256SUMS). */
const PYTHON = {
  version: '3.11.18',
  release: '20261215',
  url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.11.18%2B20261215-aarch64-apple-darwin-install_only.tar.gz',
  sha256: 'd9fcb9ccd4e3bc66bc775bdf595789bc5bd1a12716d2742a0f071e7f8502446f',
};

/** The wheels' platform: the app's floor (scripts/package.js MINIMUM_MACOS), Apple silicon. */
const PLATFORM = 'macosx_14_0_arm64';
const MINIMUM_MACOS = '14.0';

/**
 * Packages only the cloud host imports, lazily (I-9 rule 10): S3 and KMS, the customer's Zilliz,
 * the Postgres checkpointer and pool, the metrics middleware. The Mac lock may name none of them.
 */
const CLOUD_ONLY = ['boto3', 'botocore', 's3transfer', 'jmespath', 'pymilvus', 'langgraph-checkpoint-postgres', 'psycopg-pool', 'prometheus-fastapi-instrumentator'];

/** The Mac host's lock, relative to genai-engine. */
const MAC_LOCK = path.join('hosts', 'mac', 'requirements.lock.txt');

/** The module the Mac host runs as, and so the imports the bytecode is made for. */
const HOST_MODULE = 'hosts.mac';
/** Our library's package, in the encoding-library folder's src/ and at the package's root. */
const LIBRARY_PACKAGE = 'encoding_library';
/** Our own packages, every module of which gets bytecode too. */
const OWN_PACKAGES = ['engine', 'ports', 'hosts', LIBRARY_PACKAGE];
/** Their licence, the repository's LICENSE. */
const OWN_LICENCE = 'AGPL-3.0-only';
/**
 * The folder of the exported token encoding, in encoding-library and at the package's root: what
 * RAG_TIKTOKEN_CACHE_DIR names on the Mac.
 */
const TIKTOKEN_CACHE = 'tiktoken_cache';
/** The heavy packages the engine imports lazily, at a turn's first call: their bytecode is made too, so no turn compiles them. */
const WARM_IMPORTS = ['litellm', 'langchain_openai', 'langchain_anthropic', 'langchain_google_genai', 'langchain_litellm', 'langgraph.checkpoint.sqlite.aio', 'dbos', 'onnxruntime', 'tokenizers', 'numpy', 'uvicorn', 'fastapi', 'httpx', 'mcp', 'PIL.Image', 'pypdfium2', 'xhtml2pdf'];

/** What of genai-engine stays out of the package. */
const SOURCE_EXCLUDED = [/^tests?$/, /^evals$/, /^Dockerfile$/, /^fly(\..+)?\.toml$/, /\.md$/, /^requirements.*\.txt$/, /^__pycache__$/, /^\.pytest_cache$/, /^\.venv$/, /^\./];

/** Paths under the tree removed outright: never imported by the engine. */
const PRUNED = [
  'include', 'share', 'lib/pkgconfig', 'lib/libpython3.11.dylib', 'lib/libpython3.dylib',
  'lib/python3.11/config-3.11-darwin', 'lib/python3.11/idlelib', 'lib/python3.11/tkinter', 'lib/python3.11/turtledemo',
  'lib/python3.11/ensurepip', 'lib/python3.11/lib2to3', 'lib/python3.11/turtle.py', 'lib/python3.11/pydoc_data',
  'lib/python3.11/site-packages/pip', 'lib/python3.11/site-packages/setuptools', 'lib/python3.11/site-packages/_distutils_hack',
  'lib/python3.11/site-packages/distutils-precedence.pth',
];
/** Names pruned wherever they are: test suites, caches, the Tcl/Tk runtime, tkinter's binding. */
const PRUNED_NAMES = [/^__pycache__$/, /^tests?$/, /^tcl\d/, /^tk\d/, /^itcl\d/, /^thread\d/, /^libtcl/, /^libtk/, /^_tkinter\./, /^pip-.*\.dist-info$/, /^setuptools-.*\.dist-info$/];
/** .dist-info files the runtime never reads; METADATA and the licences stay. */
const DIST_INFO_CRUFT = new Set(['RECORD', 'INSTALLER', 'REQUESTED', 'direct_url.json']);

/** The file the package lists itself in, at its root; the app reads the same name (src/engine/package.ts). */
const ENGINE_MANIFEST = 'engine-manifest.json';
const LICENSES_FILE = 'THIRD_PARTY_LICENSES.txt';
const MANIFEST_FORMAT = 1;
/** Every Mach-O file's --identifier starts so, then its path in the package. */
const IDENTIFIER_PREFIX = 'com.unbiase.engine';

function log(line) {
  console.log(line);
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, ...options });
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(1 << 20);
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** A normalized distribution name, as PEP 503 compares them. */
function normalize(name) {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

/**
 * A pip-compile lock's pins with what each is there for: `name==version` lines, each followed by
 * `# via` lines naming the packages that need it (`-r requirements.txt` for a direct one).
 */
function parseLock(text) {
  const entries = [];
  let current = null;
  let inVia = false;
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    const pin = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?==([^\s;]+)/.exec(line);
    if (pin) {
      current = { name: normalize(pin[1]), version: pin[3], via: [] };
      entries.push(current);
      inVia = false;
      continue;
    }
    if (!current) continue;
    const via = /^\s+#\s+via\s*(.*)$/.exec(line);
    if (via) {
      inVia = true;
      if (via[1]) current.via.push(via[1].trim());
      continue;
    }
    const more = /^\s+#\s+(\S.*)$/.exec(line);
    if (inVia && more) current.via.push(more[1].trim());
  }
  for (const entry of entries) entry.via = entry.via.map((v) => (v.startsWith('-r ') || v.startsWith('-c ') ? v : normalize(v)));
  return entries;
}

/**
 * The Mac lock held to the cloud lock: none of the cloud-only packages, and every package both name
 * at the same version. The problems found, empty when it holds.
 */
function checkMacLock(mac, cloud, cloudOnly = CLOUD_ONLY) {
  const problems = [];
  const banned = new Set(cloudOnly.map(normalize));
  const cloudVersions = new Map(cloud.map((e) => [e.name, e.version]));
  for (const entry of mac) {
    if (banned.has(entry.name)) problems.push(`${entry.name} is cloud-only but in the Mac lock`);
    const cloudVersion = cloudVersions.get(entry.name);
    if (cloudVersion && cloudVersion !== entry.version) problems.push(`${entry.name} is ${entry.version} in the Mac lock and ${cloudVersion} in the cloud lock`);
  }
  return problems;
}

/** Every file and symlink under a folder, as paths relative to it with forward slashes. */
function walk(root) {
  const files = [];
  const links = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) links.push(rel);
      else if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.push(rel);
    }
  };
  visit(root);
  return { files: files.sort(), links: links.sort() };
}

const MACHO_MAGICS = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe]);
const FAT_MAGICS = new Set([0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);

/**
 * Whether a file's first bytes are a Mach-O header: thin (32 or 64 bit, either byte order) or fat.
 * A fat header is told from a Java class file (the same magic) by its architecture count.
 */
function isMachO(head) {
  if (head.length < 8) return false;
  const magic = head.readUInt32BE(0);
  if (MACHO_MAGICS.has(magic)) return true;
  if (!FAT_MAGICS.has(magic)) return false;
  const count = magic === 0xcafebabe || magic === 0xcafebabf ? head.readUInt32BE(4) : head.readUInt32LE(4);
  return count > 0 && count < 20;
}

function readHead(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(8);
    const read = fs.readSync(fd, head, 0, 8, 0);
    return head.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/** The Mach-O files among `files`, deepest path first, the interpreter last: the order they are signed in. */
function signOrder(files) {
  const depth = (file) => file.split('/').length;
  return [...files].sort((a, b) => {
    if (a === 'bin/python3.11') return 1;
    if (b === 'bin/python3.11') return -1;
    return depth(b) - depth(a) || a.localeCompare(b);
  });
}

/** A Mach-O file's signing identifier: the prefix, then its path with every other character made a dot. */
function identifierFor(rel) {
  return `${IDENTIFIER_PREFIX}.${rel.replace(/[^A-Za-z0-9]+/g, '.').replace(/^\.|\.$/g, '')}`;
}

function removeIfThere(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

/** Removes what the engine never uses (PRUNED, PRUNED_NAMES, DIST_INFO_CRUFT, bin/ but the interpreter); what it removed. */
function prune(root) {
  let removed = 0;
  for (const rel of PRUNED) {
    const target = path.join(root, rel);
    if (fs.existsSync(target) || isLink(target)) {
      removeIfThere(target);
      removed += 1;
    }
  }
  const bin = path.join(root, 'bin');
  for (const name of fs.readdirSync(bin)) {
    if (name === 'python3.11') continue;
    removeIfThere(path.join(bin, name));
    removed += 1;
  }
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (PRUNED_NAMES.some((pattern) => pattern.test(entry.name)) && path.relative(root, full) !== 'bin/python3.11') {
        removeIfThere(full);
        removed += 1;
      } else if (entry.isDirectory()) {
        if (entry.name.endsWith('.dist-info')) {
          for (const name of fs.readdirSync(full)) {
            if (DIST_INFO_CRUFT.has(name)) {
              fs.rmSync(path.join(full, name), { force: true });
              removed += 1;
            }
          }
        }
        visit(full);
      }
    }
  };
  visit(root);
  return removed;
}

function isLink(target) {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The engine's code from genai-engine, copied to the package's root; the names copied. */
function copySource(source, root) {
  const copied = [];
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (SOURCE_EXCLUDED.some((pattern) => pattern.test(entry.name))) continue;
    if (!entry.isDirectory() && !entry.name.endsWith('.py') && !entry.name.endsWith('.json')) continue;
    const target = path.join(root, entry.name);
    if (fs.existsSync(target)) throw new Error(`genai-engine's ${entry.name} would replace the Python tree's own ${entry.name}.`);
    fs.cpSync(path.join(source, entry.name), target, {
      recursive: true,
      filter: (src) => !SOURCE_EXCLUDED.some((pattern) => pattern.test(path.basename(src))) || src === path.join(source, entry.name),
    });
    copied.push(entry.name);
  }
  return copied.sort();
}

/**
 * Our library from the encoding-library folder: its package's source and the exported token encoding,
 * copied to the package's root; the names copied.
 */
function copyLibrary(library, root) {
  const copied = [[path.join(library, 'src', LIBRARY_PACKAGE), LIBRARY_PACKAGE], [path.join(library, TIKTOKEN_CACHE), TIKTOKEN_CACHE]];
  for (const [from, name] of copied) {
    if (!fs.existsSync(from)) throw new Error(`No ${from}: the engine package takes our library from the checkout.`);
    const target = path.join(root, name);
    if (fs.existsSync(target)) throw new Error(`The library's ${name} would replace the tree's own.`);
    fs.cpSync(from, target, { recursive: true, filter: (src) => !SOURCE_EXCLUDED.some((pattern) => pattern.test(path.basename(src))) });
  }
  return copied.map(([, name]) => name);
}

/** The Python run in the tree to load the exported encoding: the library checks it against its sha256. */
const CHECK_ENCODING = `
import sys
from encoding_library.core.chunk.recursive import encoding
assert encoding(cache_dir=sys.argv[1]).encode_ordinary('hello world') == [31373, 995]
`;

/**
 * The Python run in the tree to make the bytecode: imports the modules, and every module of our
 * own packages (the host imports much of the engine lazily, at start), then compiles every
 * source they loaded from the tree. A module of the packages that can't be imported is named on
 * stderr; one named on the command line stops the build.
 */
const PRECOMPILE = `
import importlib, importlib.util, os, pkgutil, py_compile, sys
root = os.path.realpath(sys.argv[1])
for name in sys.argv[2].split(','):
    importlib.import_module(name)
for name in filter(None, sys.argv[4].split(',')):
    try:
        importlib.import_module(name)
    except Exception as error:
        print('not imported:', name, type(error).__name__, file=sys.stderr)
for package in filter(None, sys.argv[3].split(',')):
    base = importlib.import_module(package)
    for info in pkgutil.walk_packages(base.__path__, package + '.'):
        if '.tests' in info.name or info.name.endswith('.__main__'):
            continue
        try:
            importlib.import_module(info.name)
        except Exception as error:
            print('not imported:', info.name, type(error).__name__, file=sys.stderr)
done = 0
for module in list(sys.modules.values()):
    source = getattr(module, '__file__', None)
    if not source or not source.endswith('.py'):
        continue
    source = os.path.realpath(source)
    if not source.startswith(root + os.sep):
        continue
    py_compile.compile(source, cfile=importlib.util.cache_from_source(source), doraise=True,
                       invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)
    done += 1
print(done)
`;

/** A clean environment for the tree's own Python: nothing of the builder's, no user site, no bytecode written while importing. */
function treeEnv(root) {
  return { HOME: os.homedir(), PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', LITELLM_LOCAL_MODEL_COST_MAP: 'True', TMPDIR: os.tmpdir(), PYTHONPATH: root };
}

/** Makes unchecked-hash .pyc files for what the modules import; how many. */
function precompile(root, modules, packages) {
  const present = packages.filter((name) => fs.existsSync(path.join(root, name, '__init__.py')));
  const out = run(path.join(root, 'bin', 'python3.11'), ['-c', PRECOMPILE, root, modules.join(','), present.join(','), WARM_IMPORTS.join(',')], { cwd: root, env: treeEnv(root), stdio: ['ignore', 'pipe', 'inherit'] });
  return Number(out.trim().split('\n').pop());
}

/** One distribution's METADATA headers that matter for its licence. */
function metadataOf(text) {
  const head = text.split(/\r?\n\r?\n/)[0];
  const fields = { name: null, version: null, license: null, expression: null, classifiers: [] };
  for (const line of head.split(/\r?\n/)) {
    const match = /^([A-Za-z-]+):\s?(.*)$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    if (key === 'Name') fields.name = value.trim();
    else if (key === 'Version') fields.version = value.trim();
    else if (key === 'License') fields.license = value.trim();
    else if (key === 'License-Expression') fields.expression = value.trim();
    else if (key === 'Classifier' && value.startsWith('License ::')) fields.classifiers.push(value.replace(/^License ::\s*(OSI Approved ::\s*)?/, '').trim());
  }
  return fields;
}

/** The licence files a .dist-info holds: licenses/ (PEP 639) and LICENSE*, COPYING*, NOTICE* beside METADATA. */
function licenceFiles(distInfo) {
  const found = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (dir !== distInfo || /^(LICEN[CS]E|COPYING|NOTICE|AUTHORS)/i.test(entry.name)) found.push(full);
    }
  };
  visit(distInfo);
  return found.sort();
}

/** THIRD_PARTY_LICENSES.txt: what is our own, CPython's licence, then each distribution's name, version, licence and licence files. */
function licences(root) {
  const sitePackages = path.join(root, 'lib', 'python3.11', 'site-packages');
  const own = OWN_PACKAGES.filter((name) => fs.existsSync(path.join(root, name))).map((name) => `${name}/`);
  const parts = [`Third-party software in the Unbiase Code engine package.\n\nNot third-party: ${own.join(', ')} at the package's root are Unbiase Code's own code, ${OWN_LICENCE}.`];
  if (fs.existsSync(path.join(root, TIKTOKEN_CACHE))) parts.push(`${TIKTOKEN_CACHE}/ holds the token table of OpenAI's GPT-2 (github.com/openai/gpt-2, Modified MIT License, Copyright (c) 2019 OpenAI), as tiktoken gives it.`);
  parts.push(`CPython ${PYTHON.version} (python-build-standalone ${PYTHON.release})`);
  const cpython = path.join(root, 'lib', 'python3.11', 'LICENSE.txt');
  if (fs.existsSync(cpython)) parts.push(fs.readFileSync(cpython, 'utf8'));
  const dists = fs.readdirSync(sitePackages).filter((name) => name.endsWith('.dist-info')).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
  for (const dist of dists) {
    const dir = path.join(sitePackages, dist);
    const metadata = path.join(dir, 'METADATA');
    if (!fs.existsSync(metadata)) continue;
    const fields = metadataOf(fs.readFileSync(metadata, 'utf8'));
    const named = fields.expression || (fields.license && fields.license.length < 200 ? fields.license : null) || fields.classifiers.join(', ') || 'see the licence text below';
    parts.push(`${'='.repeat(78)}\n${fields.name} ${fields.version}\nLicence: ${named}`);
    for (const file of licenceFiles(dir)) parts.push(`--- ${path.relative(dir, file)} ---\n${fs.readFileSync(file, 'utf8').trim()}`);
  }
  return `${parts.join('\n\n')}\n`;
}

/** The fat Mach-O files cut down to their arm64 slice; how many were. */
function thin(root, machO) {
  let thinned = 0;
  for (const rel of machO) {
    const file = path.join(root, rel);
    const archs = run('lipo', ['-archs', file]).trim().split(/\s+/);
    if (archs.length < 2) continue;
    if (!archs.includes('arm64')) throw new Error(`${rel} has no arm64 slice (${archs.join(' ')}).`);
    run('lipo', [file, '-thin', 'arm64', '-output', `${file}.thin`]);
    fs.renameSync(`${file}.thin`, file);
    thinned += 1;
  }
  return thinned;
}

/** Signs each Mach-O file with the hardened runtime, a timestamp and its identifier, a depth at a time, in parallel within one. */
async function sign(root, machO, identity, parallel = 8) {
  const ordered = signOrder(machO);
  const one = (rel) => new Promise((resolve, reject) => {
    const args = ['--force', '--options', 'runtime', '--timestamp', '--identifier', identifierFor(rel), '--sign', identity, path.join(root, rel)];
    const child = spawn('codesign', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`codesign ${rel}: ${stderr.trim()}`))));
  });
  const byDepth = [];
  for (const rel of ordered) {
    const depth = rel === 'bin/python3.11' ? -1 : rel.split('/').length;
    if (!byDepth.length || byDepth[byDepth.length - 1].depth !== depth) byDepth.push({ depth, files: [] });
    byDepth[byDepth.length - 1].files.push(rel);
  }
  for (const { files } of byDepth) {
    for (let i = 0; i < files.length; i += parallel) await Promise.all(files.slice(i, i + parallel).map(one));
  }
}

/** codesign --verify --strict on each file, and the hardened runtime and identifier on each. */
function verifySignatures(root, machO) {
  for (const rel of machO) {
    const file = path.join(root, rel);
    run('codesign', ['--verify', '--strict', file]);
    const { stderr } = spawnSync('codesign', ['-d', '--verbose=2', file], { encoding: 'utf8' });
    if (!/flags=.*runtime/.test(stderr)) throw new Error(`${rel}: no hardened runtime`);
    if (!stderr.includes(`Identifier=${identifierFor(rel)}`)) throw new Error(`${rel}: not signed as ${identifierFor(rel)}`);
  }
}

/** engine-manifest.json's content for the tree: every file but the manifest itself, with its size, sha256 and executable bit. */
function manifestFor(root, version) {
  const { files, links } = walk(root);
  if (links.length) throw new Error(`The package may hold no symlinks; found ${links.slice(0, 5).join(', ')}${links.length > 5 ? '…' : ''}.`);
  return {
    format: MANIFEST_FORMAT,
    version,
    python: PYTHON.version,
    minimumMacOS: MINIMUM_MACOS,
    files: files.filter((rel) => rel !== ENGINE_MANIFEST).map((rel) => {
      const full = path.join(root, rel);
      const stat = fs.statSync(full);
      return { path: rel, size: stat.size, sha256: sha256File(full), ...((stat.mode & 0o111) && { executable: true }) };
    }),
  };
}

function writeManifest(root, version) {
  const manifest = manifestFor(root, version);
  const text = `${JSON.stringify(manifest)}\n`;
  fs.writeFileSync(path.join(root, ENGINE_MANIFEST), text);
  return { manifest, sha256: crypto.createHash('sha256').update(text).digest('hex') };
}

function zipHeader(signature, fields) {
  const out = Buffer.alloc(4 + fields.reduce((sum, [size]) => sum + size, 0));
  out.writeUInt32LE(signature, 0);
  let at = 4;
  for (const [size, value] of fields) {
    if (size === 2) out.writeUInt16LE(value, at);
    else out.writeUInt32LE(value >>> 0, at);
    at += size;
  }
  return out;
}

/**
 * A zip of the tree's files, each deflated (stored when that is no smaller), the manifest first:
 * local headers, the data, the central directory and its end record, no zip64 (src/models/zip.ts).
 */
function writeZip(root, files, zipPath) {
  const ordered = [ENGINE_MANIFEST, ...files.filter((rel) => rel !== ENGINE_MANIFEST)];
  if (ordered.length >= 0xffff) throw new Error(`${ordered.length} files: too many for a plain zip.`);
  const out = fs.openSync(zipPath, 'w');
  const central = [];
  let offset = 0;
  const put = (buffer) => {
    fs.writeSync(out, buffer);
    offset += buffer.length;
  };
  try {
    for (const rel of ordered) {
      const data = fs.readFileSync(path.join(root, rel));
      const deflated = zlib.deflateRawSync(data, { level: 9 });
      const [method, body] = deflated.length < data.length ? [8, deflated] : [0, data];
      const crc = zlib.crc32(data) >>> 0;
      const name = Buffer.from(rel, 'utf8');
      if (offset >= 0xffffffff || body.length >= 0xffffffff) throw new Error('The package is too large for a plain zip.');
      const start = offset;
      put(zipHeader(0x04034b50, [[2, 20], [2, 0x0800], [2, method], [2, 0], [2, 0x21], [4, crc], [4, body.length], [4, data.length], [2, name.length], [2, 0]]));
      put(name);
      put(body);
      central.push(zipHeader(0x02014b50, [[2, 0x0314], [2, 20], [2, 0x0800], [2, method], [2, 0], [2, 0x21], [4, crc], [4, body.length], [4, data.length], [2, name.length], [2, 0], [2, 0], [2, 0], [2, 0], [4, 0], [4, start]]), name);
    }
    const directoryStart = offset;
    for (const part of central) put(part);
    if (offset >= 0xffffffff) throw new Error('The package is too large for a plain zip.');
    put(zipHeader(0x06054b50, [[2, 0], [2, 0], [2, ordered.length], [2, ordered.length], [4, offset - directoryStart], [4, directoryStart], [2, 0]]));
  } finally {
    fs.closeSync(out);
  }
  return offset;
}

/** The interpreter tarball, from the cache when it is there and matches, else downloaded and checked. */
async function fetchPython(cache) {
  fs.mkdirSync(cache, { recursive: true });
  const file = path.join(cache, decodeURIComponent(path.basename(new URL(PYTHON.url).pathname)));
  if (fs.existsSync(file) && sha256File(file) === PYTHON.sha256) return file;
  log(`Downloading CPython ${PYTHON.version} (${PYTHON.release})…`);
  const response = await fetch(PYTHON.url);
  if (!response.ok) throw new Error(`The interpreter download answered ${response.status}.`);
  fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  const sum = sha256File(file);
  if (sum !== PYTHON.sha256) {
    fs.rmSync(file, { force: true });
    throw new Error(`The interpreter's sha256 is ${sum}, not the pinned ${PYTHON.sha256}.`);
  }
  return file;
}

function parseArgs(argv) {
  const options = { out: path.join(ROOT, 'out', 'engine'), source: path.join(REPO, 'genai-engine'), cache: path.join(os.homedir(), 'Library', 'Caches', 'unbiase-engine-build'), import: HOST_MODULE, unsigned: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--unsigned') {
      options.unsigned = true;
      continue;
    }
    if (!arg.startsWith('--') || i + 1 >= argv.length) throw new Error(`Unexpected argument "${arg}".`);
    options[arg.slice(2)] = argv[++i];
  }
  if (options.version !== undefined && !/^\d+\.\d+\.\d+$/.test(options.version)) throw new Error('--version is major.minor.patch, the engine version the app pins.');
  return options;
}

/** The version the Mac host says it is (hosts/mac/VERSION), which the package must carry: the host refuses a launch under another (exit 65). */
function hostVersion(source) {
  try {
    const version = fs.readFileSync(path.join(source, 'hosts', 'mac', 'VERSION'), 'utf8').trim();
    return /^\d+\.\d+\.\d+$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

async function build(given) {
  const started = Date.now();
  const declared = hostVersion(given.source);
  if (!declared) throw new Error(`No version in ${path.join(given.source, 'hosts', 'mac', 'VERSION')}: the engine's version is the Mac host's.`);
  if (given.version && given.version !== declared) throw new Error(`--version ${given.version} isn't the Mac host's ${declared} (hosts/mac/VERSION): the host would refuse to start under it.`);
  const options = { ...given, version: declared };
  const tree = path.join(options.out, 'engine');
  removeIfThere(options.out);
  fs.mkdirSync(options.out, { recursive: true });

  const tarball = await fetchPython(options.cache);
  run('tar', ['-xzf', tarball, '-C', options.out]);
  fs.renameSync(path.join(options.out, 'python'), tree);
  log(`CPython ${PYTHON.version} in ${tree}`);

  const requirements = path.join(options.source, MAC_LOCK);
  if (!fs.existsSync(requirements)) throw new Error(`No Mac lock at ${requirements}: the engine package is built from the Mac host's lock.`);
  const mac = parseLock(fs.readFileSync(requirements, 'utf8'));
  const cloud = parseLock(fs.readFileSync(path.join(options.source, 'requirements.lock.txt'), 'utf8'));
  const problems = checkMacLock(mac, cloud);
  if (problems.length) throw new Error(`The Mac lock doesn't agree with the cloud lock:\n  ${problems.join('\n  ')}`);
  log(`${mac.length} packages from ${MAC_LOCK} (${cloud.length} in the cloud lock)`);
  const sitePackages = path.join(tree, 'lib', 'python3.11', 'site-packages');
  run(path.join(tree, 'bin', 'python3.11'), ['-m', 'pip', 'install', '--no-deps', '--only-binary=:all:', '--platform', PLATFORM,
    '--implementation', 'cp', '--python-version', '3.11', '--abi', 'cp311', '--target', sitePackages, '--upgrade',
    '--disable-pip-version-check', '--no-compile', '--cache-dir', path.join(options.cache, 'pip'), '-r', requirements],
  { env: { ...treeEnv(tree), PIP_NO_INPUT: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
  fs.rmSync(path.join(sitePackages, 'bin'), { recursive: true, force: true });

  const copied = copySource(options.source, tree);
  log(`Engine code: ${copied.join(', ')}`);
  log(`Our library: ${copyLibrary(path.join(options.source, '..', 'encoding-library'), tree).join(', ')}`);
  run(path.join(tree, 'bin', 'python3.11'), ['-c', CHECK_ENCODING, path.join(tree, TIKTOKEN_CACHE)], { cwd: tree, env: treeEnv(tree), stdio: ['ignore', 'pipe', 'inherit'] });
  const removed = prune(tree);
  log(`Pruned ${removed} paths`);

  const modules = options.import.split(',').map((m) => m.trim()).filter(Boolean);
  const compiled = precompile(tree, modules, OWN_PACKAGES);
  log(`Bytecode for ${compiled} modules (${modules.join(', ')})`);
  fs.writeFileSync(path.join(tree, LICENSES_FILE), licences(tree));

  const machO = walk(tree).files.filter((rel) => isMachO(readHead(path.join(tree, rel))));
  log(`${machO.length} Mach-O files; ${thin(tree, machO)} thinned to arm64`);
  if (!options.unsigned) {
    if (!options.identity) throw new Error('Give --identity "Developer ID Application: … (FQ229A9NBM)", or --unsigned.');
    const signStart = Date.now();
    await sign(tree, machO, options.identity);
    verifySignatures(tree, machO);
    log(`Signed and verified ${machO.length} in ${Math.round((Date.now() - signStart) / 1000)} s`);
  }

  const { manifest, sha256: manifestSha256 } = writeManifest(tree, options.version);
  const bytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
  const zip = options.zip || path.join(options.out, `engine-${options.version}.zip`);
  const zipBytes = writeZip(tree, manifest.files.map((f) => f.path), zip);
  const entry = { version: options.version, python: PYTHON.version, minimumMacOS: MINIMUM_MACOS, files: manifest.files.length, unpackedBytes: bytes, bytes: zipBytes, sha256: sha256File(zip), manifestSha256, signed: !options.unsigned };
  fs.writeFileSync(options.entry || path.join(options.out, 'engine.json'), `${JSON.stringify(entry, null, 2)}\n`);
  log(`${manifest.files.length} files, ${(bytes / 1048576).toFixed(0)} MiB unpacked, ${(zipBytes / 1048576).toFixed(0)} MiB zipped in ${Math.round((Date.now() - started) / 1000)} s`);
  log(`manifest sha256 ${manifestSha256}\n${zip}`);
  return { tree, zip, entry, machO };
}

module.exports = {
  PYTHON, PLATFORM, CLOUD_ONLY, MAC_LOCK, HOST_MODULE, OWN_PACKAGES, LIBRARY_PACKAGE, TIKTOKEN_CACHE, ENGINE_MANIFEST, LICENSES_FILE, MANIFEST_FORMAT, IDENTIFIER_PREFIX, MINIMUM_MACOS,
  parseLock, checkMacLock, hostVersion, isMachO, signOrder, identifierFor, metadataOf, licences, prune, copySource, copyLibrary,
  manifestFor, writeManifest, writeZip, walk, sha256File, parseArgs, build,
};

if (require.main === module) {
  build(parseArgs(process.argv.slice(2))).catch((error) => {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${error.message || error}`);
    process.exit(1);
  });
}
