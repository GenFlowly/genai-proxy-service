/*
 * Keyword search at scale: fills a chunk index with synthetic chunks and times the queries, for the
 * target of p95 under 100 ms at 150k chunks. Needs `npm run build` first.
 *
 *   node scripts/eval/keywordBench.mjs [--chunks 150000] [--queries 200]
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

function argValue(name, fallback) {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] ? Number(process.argv[at + 1]) : fallback;
}

let seed = 7;
const random = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const SYLLABLES = ['ka', 'to', 'ri', 'ne', 'su', 'mo', 'la', 'vi', 'de', 'po', 'an', 'ex', 'ur', 'im', 'ol'];
const VOCABULARY = Array.from({ length: 3000 }, () => Array.from({ length: 2 + Math.floor(random() * 3) }, () => pick(SYLLABLES)).join(''));
const COMMON = ['index', 'sqlite', 'turn', 'event', 'runner', 'agent', 'folder', 'import', 'vendor', 'note', 'memory', 'skill', 'draft', 'window', 'bridge', 'facade', 'test', 'build', 'error', 'file'];
const VENDORS = ['claude-code', 'codex', 'opencode'];

function chunkText(i) {
  const words = [];
  for (let j = 0; j < 220; j++) words.push(random() < 0.15 ? pick(COMMON) : pick(VOCABULARY));
  words.push(`useThing${i % 5000}`, `module${i % 3000}.ts`, `ERR_CASE_${i % 800}`, `src/area${i % 40}/part${i % 700}`);
  return words.join(' ');
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function main() {
  const total = argValue('--chunks', 150_000);
  const queryCount = argValue('--queries', 200);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyword-bench-'));
  const index = new ChunkIndex(path.join(dir, 'index.sqlite'));
  console.log(`indexing ${total} chunks…`);
  const started = performance.now();
  index.db.exec('begin');
  const insert = index.db.prepare('insert into chunks (account_id, workspace_id, kind, source_id, source_ref, vendor, created_at, text, tokens, meta) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const trigram = index.db.prepare('insert into chunks_trigram (rowid, idents, meta) values (?, ?, ?)');
  const { identifiers } = require(path.join(ROOT, 'dist', 'search', 'chunker.js'));
  for (let i = 0; i < total; i++) {
    const text = chunkText(i);
    const day = String(1 + (i % 28)).padStart(2, '0');
    const month = String(1 + (i % 12)).padStart(2, '0');
    const source = { kind: 'turn', sourceId: `conv${i % 1000}`, accountId: null, workspaceId: `ws${i % 20}`, vendor: VENDORS[i % 3], createdAt: `2026-${month}-${day}T10:00:00.000Z` };
    const meta = metaTokens(source);
    const id = Number(insert.run(null, source.workspaceId, 'turn', source.sourceId, String(i), source.vendor, source.createdAt, text, Math.ceil(text.length / 4), meta.join(' ')).lastInsertRowid);
    trigram.run(id, identifiers(text).join(' '), meta.map((t) => `|${t}|`).join(' '));
    if (i % 10_000 === 9_999) {
      index.db.exec('commit');
      index.db.exec('begin');
      console.log(`  ${i + 1}`);
    }
  }
  index.db.exec('commit');
  const indexSeconds = (performance.now() - started) / 1000;
  const size = fs.statSync(path.join(dir, 'index.sqlite')).size + (fs.existsSync(path.join(dir, 'index.sqlite-wal')) ? fs.statSync(path.join(dir, 'index.sqlite-wal')).size : 0);
  console.log(`indexed in ${indexSeconds.toFixed(1)}s, ${(size / 1048576).toFixed(0)} MB on disk`);

  const categories = {
    'one common word': () => [pick(COMMON), {}],
    'two words': () => [`${pick(COMMON)} ${pick(VOCABULARY)}`, {}],
    'rare word prefix': () => [pick(VOCABULARY).slice(0, 4), {}],
    'identifier': () => [`useThing${Math.floor(random() * 5000)}`, {}],
    'identifier part (trigram)': () => [`Thing${Math.floor(random() * 5000)}`, {}],
    'error code': () => [`ERR_CASE_${Math.floor(random() * 800)}`, {}],
    'word, filtered by workspace and vendor': () => [pick(COMMON), { workspaceId: `ws${Math.floor(random() * 20)}`, vendor: pick(VENDORS) }],
    'word, filtered by date': () => [pick(COMMON), { from: '2026-06-01T00:00:00.000Z', to: '2026-09-30T23:59:59.000Z' }],
  };
  const all = [];
  for (const [name, make] of Object.entries(categories)) {
    const times = [];
    for (let i = 0; i < queryCount; i++) {
      const [query, filters] = make();
      const t = performance.now();
      index.keywordSearch(query, filters, 20);
      times.push(performance.now() - t);
    }
    all.push(...times);
    console.log(`${name.padEnd(42)} p50 ${percentile(times, 0.5).toFixed(1).padStart(7)} ms   p95 ${percentile(times, 0.95).toFixed(1).padStart(7)} ms   max ${Math.max(...times).toFixed(1).padStart(7)} ms`);
  }
  console.log(`${'all'.padEnd(42)} p50 ${percentile(all, 0.5).toFixed(1).padStart(7)} ms   p95 ${percentile(all, 0.95).toFixed(1).padStart(7)} ms   max ${Math.max(...all).toFixed(1).padStart(7)} ms`);
  index.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

main();
