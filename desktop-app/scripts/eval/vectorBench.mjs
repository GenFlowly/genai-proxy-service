/*
 * Hybrid search at scale: fills a chunk index with synthetic chunks and a vectors table with random
 * unit vectors, then times filtered hybrid queries (keyword + brute-force cosine + fusion), for the
 * target of p95 under 100 ms at 150k chunks × 384 dims. Needs `npm run build` first.
 *
 *   node scripts/eval/vectorBench.mjs [--chunks 150000] [--dims 384] [--queries 100]
 */
/* global console, performance, process */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { ChunkIndex, metaTokens } = require(path.join(ROOT, 'dist', 'search', 'chunks.js'));
const { identifiers } = require(path.join(ROOT, 'dist', 'search', 'chunker.js'));
const { VectorStore, fuse } = require(path.join(ROOT, 'dist', 'search', 'hybrid.js'));
const { normalize, vectorToHalfBlob } = require(path.join(ROOT, 'dist', 'search', 'embedding', 'types.js'));

function argValue(name, fallback) {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] ? Number(process.argv[at + 1]) : fallback;
}

let seed = 11;
const random = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const SYLLABLES = ['ka', 'to', 'ri', 'ne', 'su', 'mo', 'la', 'vi', 'de', 'po', 'an', 'ex', 'ur', 'im', 'ol'];
const VOCABULARY = Array.from({ length: 3000 }, () => Array.from({ length: 2 + Math.floor(random() * 3) }, () => pick(SYLLABLES)).join(''));
const COMMON = ['index', 'sqlite', 'turn', 'event', 'runner', 'agent', 'folder', 'import', 'vendor', 'note', 'memory', 'skill', 'draft', 'window', 'bridge', 'facade', 'test', 'build', 'error', 'file'];
const VENDORS = ['claude-code', 'codex', 'opencode'];
const KINDS = ['turn', 'turn', 'turn', 'message', 'note'];

function randomUnit(dims) {
  const v = new Float32Array(dims);
  for (let i = 0; i < dims; i++) v[i] = random() * 2 - 1;
  return normalize(v);
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function main() {
  const total = argValue('--chunks', 150_000);
  const dims = argValue('--dims', 384);
  const queryCount = argValue('--queries', 100);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vector-bench-'));
  const index = new ChunkIndex(path.join(dir, 'index.sqlite'));
  const vectors = new VectorStore(index, 'bench-model', dims);
  console.log(`indexing ${total} chunks with ${dims}-dimensional vectors…`);
  const started = performance.now();
  index.db.exec('begin');
  const insert = index.db.prepare('insert into chunks (account_id, workspace_id, kind, source_id, source_ref, vendor, created_at, text, tokens, meta) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const trigram = index.db.prepare('insert into chunks_trigram (rowid, idents, meta) values (?, ?, ?)');
  const putVector = index.db.prepare('insert into vectors_bench_model (chunk_id, vector) values (?, ?)');
  for (let i = 0; i < total; i++) {
    const words = [];
    for (let j = 0; j < 220; j++) words.push(random() < 0.15 ? pick(COMMON) : pick(VOCABULARY));
    words.push(`useThing${i % 5000}`, `module${i % 3000}.ts`);
    const text = words.join(' ');
    const kind = KINDS[i % 5];
    const source = {
      kind, sourceId: `conv${i % 1000}`, accountId: kind === 'message' ? 'acct' : null, workspaceId: `ws${i % 20}`, vendor: VENDORS[i % 3],
      createdAt: `2026-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}T10:00:00.000Z`,
    };
    const meta = metaTokens(source);
    const id = Number(insert.run(source.accountId, source.workspaceId, kind, source.sourceId, String(i), source.vendor, source.createdAt, text, Math.ceil(text.length / 4), meta.join(' ')).lastInsertRowid);
    trigram.run(id, identifiers(text).join(' '), meta.map((t) => `|${t}|`).join(' '));
    putVector.run(id, vectorToHalfBlob(randomUnit(dims)));
    if (i % 10_000 === 9_999) {
      index.db.exec('commit');
      index.db.exec('begin');
      console.log(`  ${i + 1}`);
    }
  }
  index.db.exec('commit');
  console.log(`indexed in ${((performance.now() - started) / 1000).toFixed(1)}s`);
  const file = path.join(dir, 'index.sqlite');
  const size = fs.statSync(file).size + (fs.existsSync(`${file}-wal`) ? fs.statSync(`${file}-wal`).size : 0);
  console.log(`${(size / 1048576).toFixed(0)} MB on disk`);

  const loadStarted = performance.now();
  vectors.search(randomUnit(dims), {}, 1);
  console.log(`first load of the matrix: ${(performance.now() - loadStarted).toFixed(0)} ms, ${(vectors.loadedRows().bytes / 1048576).toFixed(0)} MB in memory`);

  const queryText = () => (random() < 0.5 ? `${pick(COMMON)} ${pick(VOCABULARY)}` : pick(VOCABULARY).slice(0, 4));
  const categories = {
    'keyword only, no filter': (_q, text) => index.keywordSearch(text, {}, 50),
    'keyword only, vendor + date': (_q, text) => index.keywordSearch(text, { vendor: pick(VENDORS), from: '2026-04-01T00:00:00.000Z', to: '2026-09-30T23:59:59.000Z' }, 50),
    'keyword only, account (messages)': (_q, text) => index.keywordSearch(text, { accountId: 'acct', kind: 'message' }, 50),
    'vector only, no filter': (q) => vectors.search(q, {}, 50),
    'vector only, kind + workspace': (q) => vectors.search(q, { kind: 'turn', workspaceId: `ws${Math.floor(random() * 20)}` }, 50),
    'vector only, account (messages)': (q) => vectors.search(q, { accountId: 'acct' }, 50),
    'hybrid, no filter': (q, text) => fuse(index, index.keywordSearch(text, {}, 50), vectors.search(q, {}, 50), 20),
    'hybrid, vendor + date': (q, text) => {
      const filters = { vendor: pick(VENDORS), from: '2026-04-01T00:00:00.000Z', to: '2026-09-30T23:59:59.000Z' };
      return fuse(index, index.keywordSearch(text, filters, 50), vectors.search(q, filters, 50), 20);
    },
    'hybrid, account (Build search)': (q, text) => {
      const filters = { accountId: 'acct', kind: 'message' };
      return fuse(index, index.keywordSearch(text, filters, 50), vectors.search(q, filters, 50), 20);
    },
  };
  const all = [];
  for (const [name, run] of Object.entries(categories)) {
    const times = [];
    for (let i = 0; i < queryCount; i++) {
      const q = randomUnit(dims);
      const text = queryText();
      const t = performance.now();
      run(q, text);
      times.push(performance.now() - t);
    }
    all.push(...times);
    console.log(`${name.padEnd(36)} p50 ${percentile(times, 0.5).toFixed(1).padStart(7)} ms   p95 ${percentile(times, 0.95).toFixed(1).padStart(7)} ms   max ${Math.max(...times).toFixed(1).padStart(7)} ms`);
  }
  console.log(`${'all'.padEnd(36)} p50 ${percentile(all, 0.5).toFixed(1).padStart(7)} ms   p95 ${percentile(all, 0.95).toFixed(1).padStart(7)} ms   max ${Math.max(...all).toFixed(1).padStart(7)} ms`);
  vectors.close();
  index.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

main();
