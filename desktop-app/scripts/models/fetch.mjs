/*
 * Puts the bundled embedding model's files in resources/models/<id>/ for the app and its tests.
 *   node scripts/models/fetch.mjs                 the int8 ONNX export and the tokenizer (~54 MB)
 *   node scripts/models/fetch.mjs --fp32          also the fp32 export, for the eval's comparison (~195 MB)
 *   node scripts/models/fetch.mjs --write-manifest  records what was downloaded as the pinned manifest
 *
 * The files come from one pinned revision of the onnx-community export of IBM's
 * granite-embedding-small-english-r2 (Apache-2.0): the upstream repo ships safetensors only, and
 * onnx-community publishes the ONNX exports made with Optimum, with the int8 one made by dynamic
 * quantization (onnx/model_quantized.onnx + its external data). The manifest committed next to
 * the files pins every file's size and sha256; a download that doesn't match it fails, and nothing
 * but the manifest is committed.
 */
/* global Buffer, console, fetch, process */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MODELS_DIR = path.join(ROOT, 'resources', 'models');

export const GRANITE = {
  id: 'granite-embedding-small-english-r2',
  repo: 'onnx-community/granite-embedding-small-english-r2-ONNX',
  revision: '1dc7835ba0cb9c76a3618d0bf0c427c97671b3c8',
  upstream: 'ibm-granite/granite-embedding-small-english-r2',
  license: 'Apache-2.0',
  dims: 384,
  maxTokens: 8192,
  /** The model pools with its CLS token, and the export's sentence_embedding output already does so. */
  pooling: 'cls',
  /** The onnx-community export's dtype suffixes, as Transformers.js names them. */
  variants: { int8: 'model_quantized', fp32: 'model' },
  tokenizerFiles: ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json'],
};

function variantFiles(variant) {
  const base = GRANITE.variants[variant];
  return [`onnx/${base}.onnx`, `onnx/${base}.onnx_data`];
}

export function fileList({ fp32 = false } = {}) {
  return [...GRANITE.tokenizerFiles, ...variantFiles('int8'), ...(fp32 ? variantFiles('fp32') : [])];
}

export function sha256Of(file) {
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

export function manifestPath(id = GRANITE.id) {
  return path.join(MODELS_DIR, id, 'manifest.json');
}

export function readManifest(id = GRANITE.id) {
  const file = manifestPath(id);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

async function download(url, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`);
  const temporary = `${target}.part`;
  const out = fs.createWriteStream(temporary);
  for await (const chunk of response.body) out.write(chunk);
  await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
  fs.renameSync(temporary, target);
}

/** Downloads what's missing or wrong, checks every file against the manifest, and gives back the file records. */
export async function fetchModel({ fp32 = false, writeManifest = false, log = console.log } = {}) {
  const dir = path.join(MODELS_DIR, GRANITE.id);
  const manifest = readManifest();
  const pinned = Object.fromEntries((manifest?.files ?? []).map((f) => [f.path, f]));
  const files = [];
  for (const name of fileList({ fp32 })) {
    const target = path.join(dir, name);
    const expected = pinned[name];
    let have = fs.existsSync(target) ? { size: fs.statSync(target).size, sha256: sha256Of(target) } : null;
    if (have && expected && (have.size !== expected.size || have.sha256 !== expected.sha256)) have = null;
    if (!have) {
      const url = `https://huggingface.co/${GRANITE.repo}/resolve/${GRANITE.revision}/${name}`;
      log(`fetching ${name}`);
      await download(url, target);
      have = { size: fs.statSync(target).size, sha256: sha256Of(target) };
      if (expected && (have.size !== expected.size || have.sha256 !== expected.sha256)) {
        fs.rmSync(target, { force: true });
        throw new Error(`${name} does not match the pinned manifest (got ${have.sha256}, expected ${expected.sha256})`);
      }
    } else log(`have ${name}`);
    files.push({ path: name, size: have.size, sha256: have.sha256 });
  }
  if (writeManifest || !manifest) {
    const next = {
      id: GRANITE.id,
      name: 'Granite Embedding small English r2',
      dims: GRANITE.dims,
      maxTokens: GRANITE.maxTokens,
      pooling: GRANITE.pooling,
      license: GRANITE.license,
      upstream: GRANITE.upstream,
      source: { repo: GRANITE.repo, revision: GRANITE.revision },
      variants: Object.fromEntries(Object.entries(GRANITE.variants).map(([variant, base]) => [variant, `onnx/${base}.onnx`])),
      files: [...new Map([...(manifest?.files ?? []), ...files].map((f) => [f.path, f])).values()].sort((a, b) => a.path.localeCompare(b.path)),
    };
    fs.writeFileSync(manifestPath(), `${JSON.stringify(next, null, 2)}\n`);
    log(`wrote ${path.relative(ROOT, manifestPath())}`);
  }
  return files;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  fetchModel({ fp32: args.has('--fp32'), writeManifest: args.has('--write-manifest') }).catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
