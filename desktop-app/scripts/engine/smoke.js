/*
 * Starts a built engine tree the way the app does and waits for its health (UA-600, UA-609):
 * the tree checked against its entry's manifest sha256, the supervisor's launch (token on stdin,
 * a fresh socket folder), the sidecar's Seatbelt profile, health with the paired version, a text cut
 * and found by its words, then quit. With --models, the folder that holds granite, by its meaning too.
 * Needs `npm run build` first (it runs dist/engine).
 *
 *   node scripts/engine/smoke.js --engine <tree> --entry <engine.json> [--models <folder>] [--no-sandbox] [--timeout-ms 180000]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIST = path.join(__dirname, '..', '..', 'dist', 'engine');

function parseArgs(argv) {
  const options = { sandbox: true, timeoutMs: 180_000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-sandbox') options.sandbox = false;
    else if (arg === '--engine') options.engine = argv[++i];
    else if (arg === '--entry') options.entry = argv[++i];
    else if (arg === '--models') options.models = fs.realpathSync(argv[++i]);
    else if (arg === '--timeout-ms') options.timeoutMs = Number(argv[++i]);
    else throw new Error(`Unexpected argument "${arg}".`);
  }
  if (!options.engine || !options.entry) throw new Error('Give --engine <tree> and --entry <engine.json>.');
  return options;
}

/** Longer than one chunk, with the last words in the last of them. */
const NOTE = `${'The dentist moved the appointment to Tuesday afternoon. '.repeat(250)}The invoice is in the blue folder.`;

/** The sidecar's own search over a note, which it cuts with the package's token table: nothing here can fetch one. */
async function searches(supervisor, semantic, timeoutMs) {
  const call = async (method, route, body) => {
    const reply = await supervisor.request({ method, path: route, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    if (reply.status !== 200) throw new Error(`${method} ${route} answered ${reply.status}.`);
    return JSON.parse(reply.body.toString('utf8'));
  };
  const until = async (what, done) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const status = await call('GET', '/engine/search/status');
      if (done(status)) return status;
      if (Date.now() > end) throw new Error(`${what} took too long: ${JSON.stringify(status)}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  await call('POST', '/engine/search/documents', { kind: 'note', documents: [{ path: 'smoke.md', text: NOTE, rev: '1', workspaceId: 'smoke' }] });
  const byWords = await call('POST', '/engine/search/query', { q: 'invoice blue folder', limit: 5 });
  const hit = byWords.hits[0];
  if (!hit || hit.sourceId !== 'smoke.md' || !(hit.chunk > 0)) throw new Error('The note was not cut and found by its words.');
  console.log(`found by words in chunk ${hit.chunk}`);
  if (!semantic) return;
  const status = await until('Embedding the note', ({ model, chunks }) => model && model.ready && chunks.total > 1 && chunks.indexed === chunks.total);
  const byMeaning = await call('POST', '/engine/search/query', { q: 'When do I have to see the doctor for my teeth?', limit: 5 });
  if (byMeaning.mode !== 'semantic' || !byMeaning.hits.some((found) => found.sourceId === 'smoke.md' && found.vectorRank !== null)) throw new Error('The note was not found by its meaning.');
  console.log(`found by meaning with ${status.model.id}, ${status.chunks.total} chunks`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { checkTree } = require(path.join(DIST, 'package.js'));
  const { EngineSupervisor } = require(path.join(DIST, 'supervisor.js'));
  const { sandboxed } = require(path.join(DIST, 'sandbox.js'));
  const entry = JSON.parse(fs.readFileSync(options.entry, 'utf8'));
  const root = fs.realpathSync(options.engine);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-smoke-'));
  const dataDir = path.join(work, 'data');
  const modelsDir = options.models ?? path.join(work, 'models');
  const pin = { version: entry.version, manifestSha256: entry.manifestSha256 };
  const started = Date.now();
  const problem = await checkTree(root, pin);
  if (problem) throw new Error(`The tree doesn't match its entry: ${JSON.stringify(problem)}`);
  console.log(`checked ${entry.files} files in ${Date.now() - started} ms`);
  const supervisor = new EngineSupervisor({
    version: entry.version,
    userData: work,
    dataDir,
    modelsDir,
    prepare: async () => ({ root, packaged: true }),
    host: { start: async () => undefined, stop: async () => undefined },
    ...(options.sandbox && {
      sandbox: (spec, sockets) => sandboxed(spec, { home: os.homedir(), engineRoot: root, dataDir, modelsDirs: [modelsDir], socketDir: sockets.dir }),
    }),
    powerSave: { start: () => 0, stop: () => undefined },
    log: (event, fields) => console.log(event, JSON.stringify(fields ?? {})),
    output: (stream, line) => console.log(`[${stream}] ${line}`),
    startTimeoutMs: options.timeoutMs,
    maxRestarts: 0,
  });
  const outcome = new Promise((resolve) => {
    supervisor.onState((state) => {
      if (state.kind === 'ready' || state.kind === 'failed' || state.kind === 'degraded') resolve(state);
    });
  });
  await supervisor.start();
  const state = await outcome;
  let ok = state.kind === 'ready';
  if (ok) {
    const reply = await supervisor.request({ method: 'GET', path: '/engine/health' });
    console.log(`health ${reply.status} ${reply.body.toString()} after ${((Date.now() - started) / 1000).toFixed(1)} s`);
    ok = reply.status === 200;
    if (ok) {
      await searches(supervisor, !!options.models, options.timeoutMs).catch((error) => {
        console.error(`Search failed: ${error.message}`);
        ok = false;
      });
    }
  } else {
    console.error(`The engine didn't start: ${JSON.stringify(state)}`);
  }
  if (ok && options.sandbox) {
    // The profile the sidecar just ran under, tried by its own interpreter: TCP, ~/Documents and KERN_PROCARGS2 refused (UA-645).
    const { probeSandbox } = require('./sandboxProbe');
    const probed = await probeSandbox({
      python: path.join(root, 'bin', 'python3.11'),
      sandboxed,
      profile: { engineRoot: root, dataDir, modelsDirs: [modelsDir], socketDir: path.join(work, 'probe-sockets') },
    });
    ok = probed.ok;
    if (!ok) console.error(`The sandbox probe did not refuse everything it must: inside ${JSON.stringify(probed.inside)}, outside ${JSON.stringify(probed.outside)}`);
  }
  await supervisor.stop();
  fs.rmSync(work, { recursive: true, force: true });
  if (!ok) process.exit(1);
}

main().catch((error) => {
  console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${error.message || error}`);
  process.exit(1);
});
