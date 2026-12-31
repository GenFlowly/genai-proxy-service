/*
 * A fake engine sidecar that speaks the P-UA-43 contract, for tests of the supervisor, the token
 * handshake and the vendor gateway until the Python host (`hosts.mac`) lands, and after it as the
 * contract's second implementation. Started as `<engine>/bin/python3.11 -m hosts.mac` (the wrapper
 * makeFakeEngine writes), it reads the launch line from stdin, listens on apiSocket, and signs
 * every call it makes to hostSocket. Its own HMAC code is written apart from src/engine/auth.ts on
 * purpose, so the two can't agree on a mistake.
 *
 * Knobs: <dataDir>/fake-engine.json, read at start and again on each health call:
 *   version          what health and version answer (default: the launch's engineVersion)
 *   startDelayMs     how long before the socket is up
 *   notReadyMs       how long health answers 503 ENGINE_STARTING after the socket is up
 *   crashAfterMs     exits with exitCode (default 3) this long after start
 *   crashOnStart     exits at once
 *   ignoreSigterm    keeps running on SIGTERM (the supervisor must SIGKILL it)
 *   rssMb            holds this many MiB of memory
 *   pendingRuns      what health reports
 *   removalOpen      health says a noted removal wasn't made
 *   says             what it writes at start: [stream, text], one after the other
 * Each start appends a line to <dataDir>/fake-engine-starts.jsonl: pid, argv, cwd, the env's names
 * (never values), whether the token was found anywhere but stdin.
 */
/* global Buffer, URL */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const started = Date.now();

function readLine() {
  return new Promise((resolve, reject) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { text += chunk; });
    process.stdin.on('end', () => resolve(text.split('\n')[0]));
    process.stdin.on('error', reject);
  });
}

function knobs(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'fake-engine.json'), 'utf8'));
  } catch {
    return {};
  }
}

/** Contract v2: hex(HMAC-SHA256(token, METHOD \n TARGET \n NONCE \n TIME \n PARTITION)), TARGET the path and query as sent. */
function hmac(token, method, target, nonce, time, partition) {
  return crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(`${method}\n${target}\n${nonce}\n${time}\n${partition}`).digest('hex');
}

const seen = new Map();
/** The request's partition ('' without the header) when it authenticates, else null. */
function authentic(token, req) {
  const nonce = String(req.headers['x-engine-nonce'] || '');
  const time = String(req.headers['x-engine-time'] || '');
  const given = String(req.headers['x-engine-auth'] || '');
  const partition = req.headers['x-engine-partition'] === undefined ? '' : String(req.headers['x-engine-partition']);
  if (!/^[0-9a-f]{32}$/.test(nonce) || !/^[0-9]{1,12}$/.test(time) || !/^[0-9a-f]{64}$/.test(given)) return null;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(time)) > 300) return null;
  const want = Buffer.from(hmac(token, req.method, req.url || '', nonce, time, partition), 'hex');
  if (!crypto.timingSafeEqual(want, Buffer.from(given, 'hex'))) return null;
  const now = Date.now();
  for (const [key, at] of seen) {
    if (now - at <= 600_000) break;
    seen.delete(key);
  }
  if (seen.has(nonce) || seen.size >= 10_000) return null;
  seen.set(nonce, now);
  return partition;
}

/** A signed request to Electron's host socket, for `partition` (none when null). */
function hostCall(launch, method, urlPath, { body, headers = {}, sign = true, partition = null } = {}) {
  return new Promise((resolve, reject) => {
    const nonce = crypto.randomBytes(16).toString('hex');
    const time = String(Math.floor(Date.now() / 1000));
    const auth = sign
      ? { 'x-engine-nonce': nonce, 'x-engine-time': time, ...(partition !== null && { 'x-engine-partition': partition }), 'x-engine-auth': hmac(launch.token, method, urlPath, nonce, time, partition ?? '') }
      : {};
    const req = http.request({ socketPath: launch.hostSocket, method, path: urlPath, headers: { ...headers, ...auth } }, resolve);
    req.on('error', reject);
    req.end(body);
  });
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function main() {
  const launch = JSON.parse(await readLine());
  const dataDir = launch.dataDir;
  fs.mkdirSync(dataDir, { recursive: true });
  const leaked = process.argv.some((a) => a.includes(launch.token)) || Object.values(process.env).some((v) => String(v).includes(launch.token));
  fs.appendFileSync(path.join(dataDir, 'fake-engine-starts.jsonl'), `${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env).sort(), tokenLeaked: leaked, crashReports: launch.crashReports, wokeFromSleep: launch.wokeFromSleep === true, at: started })}\n`);
  let settings = knobs(dataDir);
  for (const [stream, text] of settings.says ?? []) await new Promise((resolve) => process[stream].write(`${text}\n`, resolve));
  if (settings.crashOnStart) process.exit(settings.exitCode ?? 3);
  if (settings.crashAfterMs) setTimeout(() => process.exit(settings.exitCode ?? 3), settings.crashAfterMs);
  if (settings.rssMb) globalThis.held = Buffer.alloc(settings.rssMb * 1048576, 1);
  process.on('SIGTERM', () => {
    if (!knobs(dataDir).ignoreSigterm) process.exit(0);
  });
  if (settings.startDelayMs) await new Promise((r) => setTimeout(r, settings.startDelayMs));
  let upAt = Date.now();
  let runActive = false;

  const server = http.createServer(async (req, res) => {
    const named = authentic(launch.token, req);
    const identity = JSON.parse(String(req.headers['x-identity'] || 'null'));
    // Electron's X-Engine-Partition is optional, and when given must be the X-Identity partition.
    if (named === null || (named !== '' && identity && named !== identity.partition)) {
      res.writeHead(401, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ code: 'ENGINE_UNAUTHORIZED' }), () => req.socket.destroy());
      return;
    }
    const url = new URL(req.url, 'http://engine');
    settings = knobs(dataDir);
    const version = settings.version ?? launch.engineVersion;
    const ready = Date.now() - upAt >= (settings.notReadyMs ?? 0);
    if (url.pathname === '/engine/health') return json(res, 200, { version, ready, modelLoaded: false, pendingRuns: settings.pendingRuns ?? 0, ...(settings.removalOpen && { removalOpen: true }) });
    if (url.pathname === '/engine/version') return json(res, 200, { version });
    if (!ready) return json(res, 503, { error: 'The engine is starting.', code: 'ENGINE_STARTING', retryAfterMs: 500 }, { 'retry-after': '1' });
    if (url.pathname === '/api/v1/test/identity') return json(res, 200, { identity, partitionHeader: named });
    const partition = identity ? identity.partition : null;
    if (url.pathname === '/api/v1/test/turn') {
      // A turn: marks a run live, streams a chat completion through the gateway, ends the run.
      await hostCall(launch, 'POST', '/host/run-active', { body: JSON.stringify({ active: true }), headers: { 'content-type': 'application/json' } }).then(readAll);
      runActive = true;
      const upstream = await hostCall(launch, 'POST', '/vendor/openai/v1/chat/completions', { body: await readAll(req), headers: { 'content-type': 'application/json' }, partition });
      res.writeHead(upstream.statusCode, { 'content-type': upstream.headers['content-type'] || 'text/plain' });
      upstream.pipe(res);
      upstream.on('end', () => {
        runActive = false;
        void hostCall(launch, 'POST', '/host/run-active', { body: JSON.stringify({ active: false }), headers: { 'content-type': 'application/json' } }).then(readAll);
      });
      return;
    }
    if (url.pathname === '/api/v1/test/host') {
      // Any call to the host socket, signed or not, its status and body returned: the tests' probe of the ports.
      const given = JSON.parse(await readAll(req));
      const { method, path: hostPath, body, sign } = given;
      try {
        const reply = await hostCall(launch, method, hostPath, {
          body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' }, sign: sign !== false,
          partition: 'partition' in given ? given.partition : partition,
        });
        return json(res, 200, { status: reply.statusCode, headers: reply.headers, body: await readAll(reply) });
      } catch (error) {
        return json(res, 200, { status: 0, error: error.code || String(error.message) });
      }
    }
    if (url.pathname === '/api/v1/test/run-active') return json(res, 200, { runActive });
    return json(res, 404, { code: 'NOT_FOUND' });
  });
  fs.rmSync(launch.apiSocket, { force: true });
  server.listen(launch.apiSocket, () => {
    upAt = Date.now();
  });
}

main().catch((error) => {
  process.stderr.write(`fake sidecar: ${error.message}\n`);
  process.exit(2);
});
