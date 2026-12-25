/*
 * Puts an embedding model's files in resources/models/<id>/ for the app and its tests, and makes
 * the package the Mac Model Publish workflow publishes (UA-476).
 *   node scripts/models/fetch.mjs                                   granite's int8 ONNX export and tokenizer (~54 MB)
 *   node scripts/models/fetch.mjs --fp32                            also granite's fp32 export, for the eval's comparison (~195 MB)
 *   node scripts/models/fetch.mjs --model qwen3-embedding-0.6b      Qwen3-Embedding-0.6B, int8 (~625 MB)
 *   node scripts/models/fetch.mjs --model <id> --write-manifest     records what was downloaded as the pinned manifest
 *   node scripts/models/fetch.mjs --model <id> --package out.zip --entry out.json
 *                                                                   also zips the package and writes its releases.json entry
 *
 * The files come from one pinned revision of the onnx-community export of each model (the
 * upstream repos ship safetensors only; onnx-community publishes the ONNX exports made with
 * Optimum, the int8 ones by dynamic quantization). The manifest committed next to the files pins
 * every file's size and sha256; a download that doesn't match it fails, and nothing but the
 * manifest is committed. The package is the model folder zipped (scripts/models/zip.mjs), and
 * the entry is what `scripts/manifest.js add-model` puts in the stage's releases.json.
 */
/* global Buffer, console, fetch, process */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { writeZip } from './zip.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MODELS_DIR = path.join(ROOT, 'resources', 'models');

const TOKENIZER_FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json'];

export const GRANITE = {
  id: 'granite-embedding-small-english-r2',
  name: 'Granite Embedding small English r2',
  /** The package's version: raise it when the revision or the files change. */
  version: '1',
  /** Whether a merge to main publishes this version to production's feed (Mac Model Publish); a run by hand publishes it either way. */
  ship: false,
  repo: 'onnx-community/granite-embedding-small-english-r2-ONNX',
  revision: '1dc7835ba0cb9c76a3618d0bf0c427c97671b3c8',
  upstream: 'ibm-granite/granite-embedding-small-english-r2',
  license: 'Apache-2.0',
  dims: 384,
  maxTokens: 8192,
  /** The model pools with its CLS token, and the export's sentence_embedding output already does so. */
  pooling: 'cls',
  documentPrefix: '',
  queryPrefix: '',
  /** The weights each variant loads (as Transformers.js names the dtypes), and the files it needs. */
  variants: {
    int8: { weights: 'onnx/model_quantized.onnx', files: ['onnx/model_quantized.onnx', 'onnx/model_quantized.onnx_data'] },
    fp32: { weights: 'onnx/model.onnx', files: ['onnx/model.onnx', 'onnx/model.onnx_data'] },
  },
  /** The variants the package and the default fetch carry. */
  packaged: ['int8'],
  tokenizerFiles: TOKENIZER_FILES,
};

/**
 * Qwen3-Embedding-0.6B: 1,024 dimensions, 32k tokens, multilingual, Apache-2.0. Its card pools
 * with the last token (the tokenizer appends <|endoftext|>, padding on the left), takes documents
 * plain, and puts an instruction before a query: "Instruct: <task>\nQuery:<query>". The int8
 * export embeds its weights (no external data file).
 */
export const QWEN3 = {
  id: 'qwen3-embedding-0.6b',
  name: 'Qwen3 Embedding 0.6B',
  version: '1',
  ship: false,
  repo: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
  revision: 'c25a394dd583836952667c12f008335071b3f43d',
  upstream: 'Qwen/Qwen3-Embedding-0.6B',
  license: 'Apache-2.0',
  dims: 1024,
  maxTokens: 32768,
  pooling: 'last',
  documentPrefix: '',
  queryPrefix: 'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:',
  variants: {
    int8: { weights: 'onnx/model_quantized.onnx', files: ['onnx/model_quantized.onnx'] },
    fp16: { weights: 'onnx/model_fp16.onnx', files: ['onnx/model_fp16.onnx', 'onnx/model_fp16.onnx_data'] },
  },
  packaged: ['int8'],
  tokenizerFiles: TOKENIZER_FILES,
};

export const MODELS = { [GRANITE.id]: GRANITE, [QWEN3.id]: QWEN3 };

export function modelById(id = GRANITE.id) {
  const model = MODELS[id];
  if (!model) throw new Error(`No model is called ${id}; one of ${Object.keys(MODELS).join(', ')}.`);
  return model;
}

/** The files a fetch brings: the tokenizer and the packaged variants, plus any variants asked for. */
export function fileList(model = GRANITE, { fp32 = false, variants = [] } = {}) {
  const wanted = new Set([...model.packaged, ...variants, ...(fp32 && model.variants.fp32 ? ['fp32'] : [])]);
  const files = [...model.tokenizerFiles];
  for (const name of wanted) {
    const variant = model.variants[name];
    if (!variant) throw new Error(`${model.id} has no ${name} variant.`);
    files.push(...variant.files);
  }
  return files;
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

/** Downloads one file; an error names the file and the status, never the URL, so the logs stay quiet about addresses. */
async function download(url, target, name) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`${name}: HTTP ${response.status} from the model's repository`);
  const temporary = `${target}.part`;
  const out = fs.createWriteStream(temporary);
  for await (const chunk of response.body) {
    if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
  }
  await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
  fs.renameSync(temporary, target);
}

/** The manifest as the app reads it (src/models/types.ts ModelManifest), for the files given. */
export function manifestFor(model, files) {
  return {
    id: model.id,
    name: model.name,
    version: model.version,
    dims: model.dims,
    maxTokens: model.maxTokens,
    pooling: model.pooling,
    license: model.license,
    ...(model.documentPrefix && { documentPrefix: model.documentPrefix }),
    ...(model.queryPrefix && { queryPrefix: model.queryPrefix }),
    upstream: model.upstream,
    source: { repo: model.repo, revision: model.revision },
    variants: Object.fromEntries(Object.entries(model.variants).map(([variant, { weights }]) => [variant, weights])),
    files: [...files].sort((a, b) => a.path.localeCompare(b.path)),
  };
}

/** Downloads what's missing or wrong, checks every file against the manifest, and gives back the file records. */
export async function fetchModel({ model = GRANITE, fp32 = false, variants = [], writeManifest = false, log = console.log } = {}) {
  const dir = path.join(MODELS_DIR, model.id);
  const manifest = readManifest(model.id);
  const pinned = Object.fromEntries((manifest?.files ?? []).map((f) => [f.path, f]));
  const files = [];
  for (const name of fileList(model, { fp32, variants })) {
    const target = path.join(dir, name);
    const expected = pinned[name];
    let have = fs.existsSync(target) ? { size: fs.statSync(target).size, sha256: sha256Of(target) } : null;
    if (have && expected && (have.size !== expected.size || have.sha256 !== expected.sha256)) have = null;
    if (!have) {
      const url = `https://huggingface.co/${model.repo}/resolve/${model.revision}/${name}`;
      log(`fetching ${name}`);
      await download(url, target, name);
      have = { size: fs.statSync(target).size, sha256: sha256Of(target) };
      if (expected && (have.size !== expected.size || have.sha256 !== expected.sha256)) {
        fs.rmSync(target, { force: true });
        throw new Error(`${name} does not match the pinned manifest (got ${have.sha256}, expected ${expected.sha256})`);
      }
    } else log(`have ${name}`);
    files.push({ path: name, size: have.size, sha256: have.sha256 });
  }
  if (writeManifest || !manifest) {
    const next = manifestFor(model, [...new Map([...(manifest?.files ?? []), ...files].map((f) => [f.path, f])).values()]);
    fs.writeFileSync(manifestPath(model.id), `${JSON.stringify(next, null, 2)}\n`);
    log(`wrote ${path.relative(ROOT, manifestPath(model.id))}`);
  }
  return files;
}

/**
 * The package Mac Model Publish publishes: the model folder's packaged files and a manifest.json
 * naming only them, zipped. Returns the releases.json entry for `scripts/manifest.js add-model`:
 * the manifest's fields plus the zip's size and sha256 (the `package` key is added there).
 */
export function packageModel(model, files, zipPath, { log = console.log } = {}) {
  const dir = path.join(MODELS_DIR, model.id);
  const packaged = new Set(fileList(model));
  const included = files.filter((f) => packaged.has(f.path));
  const manifest = manifestFor(model, included);
  const manifestFile = path.join(dir, 'manifest.package.json');
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  try {
    const bytes = writeZip(zipPath, [{ path: 'manifest.json', file: manifestFile }, ...included.map((f) => ({ path: f.path, file: path.join(dir, f.path) }))]);
    log(`wrote ${zipPath} (${bytes} bytes)`);
    const entry = { ...manifest, bytes, sha256: sha256Of(zipPath) };
    delete entry.upstream;
    delete entry.source;
    return entry;
  } finally {
    fs.rmSync(manifestFile, { force: true });
  }
}

function parseArgs(argv) {
  const options = { fp32: false, writeManifest: false, model: GRANITE.id, package: null, entry: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fp32') options.fp32 = true;
    else if (arg === '--write-manifest') options.writeManifest = true;
    else if (arg === '--model' || arg === '--package' || arg === '--entry') {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value.`);
      options[arg.slice(2)] = argv[i + 1];
      i += 1;
    } else throw new Error(`Unexpected argument "${arg}".`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  (async () => {
    const options = parseArgs(process.argv.slice(2));
    const model = modelById(options.model);
    const files = await fetchModel({ model, fp32: options.fp32, writeManifest: options.writeManifest });
    if (options.package) {
      const entry = packageModel(model, files, path.resolve(options.package));
      if (options.entry) {
        fs.writeFileSync(path.resolve(options.entry), `${JSON.stringify(entry, null, 2)}\n`);
        console.log(`wrote ${options.entry}`);
      }
    }
  })().catch((error) => {
    // A download that doesn't match the manifest, or can't be read, ends the run with a non-zero status.
    console.error(error.message || error);
    process.exit(1);
  });
}
