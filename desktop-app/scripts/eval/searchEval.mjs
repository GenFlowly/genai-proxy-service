/*
 * The retrieval quality eval (UA-470): Recall@10 and MRR over a gold set for keyword search, vector
 * search and their hybrid, on a copy of an agent data folder. Needs `npm run build` first, and the
 * model from `node scripts/models/fetch.mjs` (`--fp32` there too for the fp32 comparison).
 *
 *   node scripts/eval/searchEval.mjs [--agent-data <folder>] [--fixtures] [--fp32] [--count 50] [--seed 42]
 *                                    [--gold <file>] [--out out/eval]
 *
 * The folder is read only: its index.sqlite and store.json are copied under --out and everything
 * happens on the copy. Without --agent-data it takes the E2E profile's folder, then the app's, then
 * the test fixtures. The gold set and the report go under --out, which is not committed.
 */
/* global clearInterval, console, performance, process, setInterval */
import { fork } from 'child_process';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST = path.join(ROOT, 'dist');
if (!fs.existsSync(path.join(DIST, 'search', 'chunks.js'))) {
  console.error('Build first: npm run build');
  process.exit(1);
}
const { AgentDataStore } = require(path.join(DIST, 'agent-data', 'store.js'));
const { vendorHomes } = require(path.join(DIST, 'agent-data', 'paths.js'));
const { importers } = require(path.join(DIST, 'agent-data', 'importers', 'registry.js'));
const { MAX_PAGE, MAX_WINDOW } = require(path.join(DIST, 'agent-data', 'historyIndex.js'));
const { ChunkIndex } = require(path.join(DIST, 'search', 'chunks.js'));
const { indexAgentData } = require(path.join(DIST, 'search', 'indexer.js'));
const { VectorStore } = require(path.join(DIST, 'search', 'hybrid.js'));
const { readInstalled } = require(path.join(DIST, 'search', 'embedding', 'registry.js'));
const { connectEmbeddingModel } = require(path.join(DIST, 'search', 'embedClient.js'));
const { buildGoldSet } = require(path.join(DIST, 'search', 'eval', 'goldSet.js'));
const { runEval, formatReport } = require(path.join(DIST, 'search', 'eval', 'runEval.js'));

function argValue(name, fallback) {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}
const flags = new Set(process.argv.slice(2));

const PROFILES = [
  path.join(os.homedir(), 'Library', 'Application Support', 'Unbiase Code E2E', 'agent-data'),
  path.join(os.homedir(), 'Library', 'Application Support', 'Unbiase Code', 'agent-data'),
];

function sourceFolder() {
  const given = argValue('--agent-data');
  if (given) return { kind: 'folder', dir: path.resolve(given) };
  if (!flags.has('--fixtures')) for (const dir of PROFILES) if (fs.existsSync(path.join(dir, 'index.sqlite'))) return { kind: 'folder', dir };
  return { kind: 'fixtures', dir: path.join(ROOT, 'test', 'fixtures', 'agent-data') };
}

/** A copy of the folder's index and store under the work dir, leaving the folder untouched. */
function copyFolder(source, workRoot) {
  fs.mkdirSync(workRoot, { recursive: true });
  for (const name of ['index.sqlite', 'index.sqlite-wal', 'index.sqlite-shm', 'store.json']) {
    const from = path.join(source, name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(workRoot, name));
  }
}

/** The fixture homes imported into a fresh store, for an eval with no real folder. */
async function importFixtures(fixturesDir, store) {
  const all = importers();
  for (const [vendor, versions] of [['codex', 'codex'], ['opencode', 'opencode']]) {
    const base = path.join(fixturesDir, versions);
    if (!fs.existsSync(base)) continue;
    for (const version of fs.readdirSync(base)) {
      const home = path.join(base, version);
      const importer = all[vendor];
      if (!importer || !fs.existsSync(path.join(home, 'manifest.json'))) continue;
      await importer.run({ store, homes: vendorHomes({}, home, home), progress: () => {}, cancelled: () => false, log: () => {}, now: () => new Date() });
    }
  }
}

function* everyTurn(store) {
  for (let offset = 0; ; offset += MAX_PAGE) {
    const page = store.index.listConversations({ offset, limit: MAX_PAGE });
    for (const conversation of page.items) {
      for (let from = 1; from <= Math.max(1, conversation.turns); from += MAX_WINDOW) {
        const turns = store.index.turns(conversation.id, from, from + MAX_WINDOW - 1);
        for (const turn of turns) yield { conversationId: conversation.id, role: turn.role, text: turn.text };
        if (turns.length < MAX_WINDOW) break;
      }
    }
    if (page.items.length < MAX_PAGE) return;
  }
}

/** The embed worker as a Node child, vectors crossing as typed arrays; its RSS is sampled while it works. */
function spawnWorker(sample) {
  const child = fork(path.join(DIST, 'search', 'embedWorker.js'), [], { serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const timer = setInterval(() => {
    try {
      const kb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }).trim());
      if (kb) sample(kb / 1024);
    } catch {
      clearInterval(timer);
    }
  }, 1000);
  timer.unref();
  child.on('exit', () => clearInterval(timer));
  return {
    send: (message) => child.send(message),
    onMessage: (listener) => child.on('message', listener),
    onExit: (listener) => child.on('exit', listener),
    kill: () => child.kill(),
  };
}

async function vectorSystem(index, modelDir, variant, out) {
  const installed = readInstalled(modelDir, 'bundled', variant);
  if (!installed || installed.variant !== variant) return null;
  let rssPeak = 0;
  const started = performance.now();
  const model = await connectEmbeddingModel(installed, { spawn: () => spawnWorker((mb) => (rssPeak = Math.max(rssPeak, mb))), batchSize: 8 });
  const loadMs = Math.round(performance.now() - started);
  const store = new VectorStore(index, `${installed.id}-${variant}`, installed.dims);
  const fillStarted = performance.now();
  let tokens = 0;
  const filled = await store.fill(model, {
    batch: 64,
    progress: (done) => {
      if (done % 1024 === 0) console.log(`  ${variant}: ${done} chunks embedded`);
    },
  });
  for (const row of index.db.prepare('select sum(tokens) as t from chunks').all()) tokens = Number(row.t);
  const fillSeconds = (performance.now() - fillStarted) / 1000;
  const timing = { variant, loadMs, chunks: filled, seconds: Math.round(fillSeconds), chunksPerSecond: Math.round((filled / Math.max(fillSeconds, 0.001)) * 10) / 10, estimatedTokens: tokens, workerRssPeakMb: Math.round(rssPeak) };
  out.push(timing);
  console.log(`  ${variant}: loaded in ${loadMs} ms, ${filled} chunks in ${timing.seconds}s (${timing.chunksPerSecond}/s), worker RSS peak ${timing.workerRssPeakMb} MB`);
  return { name: variant, store, model };
}

async function main() {
  const source = sourceFolder();
  const outDir = path.resolve(ROOT, argValue('--out', path.join('out', 'eval')));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const workRoot = path.join(outDir, `work-${stamp}`, 'agent-data');
  console.log(`source: ${source.kind} ${source.dir}`);
  console.log(`work:   ${workRoot}`);
  let store;
  if (source.kind === 'folder') {
    copyFolder(source.dir, workRoot);
    store = new AgentDataStore(workRoot);
  } else {
    store = new AgentDataStore(workRoot);
    await importFixtures(source.dir, store);
  }
  const index = new ChunkIndex(store.paths.indexFile);
  const timings = { indexing: null, embedding: [] };
  const started = performance.now();
  const indexed = await indexAgentData(store, index, { progress: (p) => (p.done % 100 === 0 ? console.log(`  ${p.phase}: ${p.done}/${p.total}`) : null) });
  timings.indexing = { ...indexed, seconds: Math.round((performance.now() - started) / 10) / 100, chunksTotal: index.count() };
  console.log(`indexed ${indexed.conversations} conversations, ${indexed.turns} turns into ${index.count()} chunks in ${timings.indexing.seconds}s`);

  const goldFile = argValue('--gold');
  let gold;
  if (goldFile) gold = JSON.parse(fs.readFileSync(goldFile, 'utf8'));
  else {
    const turns = [...everyTurn(store)];
    gold = buildGoldSet(turns, index, { count: Number(argValue('--count', '50')), seed: Number(argValue('--seed', '42')), source: source.kind });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, `goldSet-${stamp}.json`), `${JSON.stringify(gold, null, 2)}\n`);
  }
  console.log(`gold set: ${gold.queries.length} queries (${gold.queries.filter((q) => q.kind === 'exact').length} exact, ${gold.queries.filter((q) => q.kind === 'paraphrase').length} paraphrases)`);

  const modelDir = path.join(ROOT, 'resources', 'models', 'granite-embedding-small-english-r2');
  const systems = [];
  for (const variant of ['int8', ...(flags.has('--fp32') ? ['fp32'] : [])]) {
    const system = await vectorSystem(index, modelDir, variant, timings.embedding);
    if (system) systems.push(system);
    else console.log(`  ${variant}: not installed (node scripts/models/fetch.mjs${variant === 'fp32' ? ' --fp32' : ''})`);
  }
  const report = await runEval(index, gold, systems);
  console.log(formatReport(report));
  fs.writeFileSync(path.join(outDir, `report-${stamp}.json`), `${JSON.stringify({ source: source.kind, timings, report }, null, 2)}\n`);
  console.log(`report: ${path.join(outDir, `report-${stamp}.json`)}`);
  for (const system of systems) await system.model.close();
  index.close();
  store.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
