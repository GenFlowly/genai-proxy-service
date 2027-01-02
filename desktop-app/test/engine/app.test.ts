import fs from 'fs';
import os from 'os';
import path from 'path';
import { agentRecord, enginePin, gateFor, heldKeyNames, PIN_FILE, SOURCE_VENV_PYTHON } from '../../src/engine/app';
import { connectorKeys } from '../helpers/connectorKeys';
import { MemoryVault } from '../../src/runner/secrets';
import { execFileSync } from 'child_process';
import { LOG_MARK } from '../../src/engine/contract';
import { COUNTERS_FILE, counterLines, diagnosticsFileName, exportDiagnostics } from '../../src/engine/diagnostics';
import type { SearchCounter } from '../../src/engine/search';
import { cleanEarlierLogs, engineOutput, exportedLine } from '../../src/engine/engineLog';
import { RunnerLog } from '../../src/runner/log';
import { plant, scan } from '../helpers/secretScan';

describe('the engine in the app', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-app-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('runs no engine in a build without a pin', () => {
    expect(enginePin({ isPackaged: true, env: {}, appDir: dir })).toBeNull();
  });

  it('this build is paired with a published engine: the pin in the repo reads', () => {
    const pinned = enginePin({ isPackaged: true, env: {}, appDir: path.join(__dirname, '..', '..') });
    expect(pinned?.testDir).toBeNull();
    expect(pinned?.pin.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pinned?.pin.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("runs the pinned engine, and in an unpackaged app under test a tree of its own; a packaged app ignores the test's", () => {
    fs.mkdirSync(path.join(dir, 'resources', 'engine'), { recursive: true });
    fs.writeFileSync(path.join(dir, PIN_FILE), JSON.stringify({ version: '1.2.0', manifestSha256: 'a'.repeat(64) }));
    expect(enginePin({ isPackaged: true, env: { GENFLOWLY_TEST_ENGINE_DIR: '/tmp/fake' }, appDir: dir })).toEqual({ pin: { version: '1.2.0', manifestSha256: 'a'.repeat(64) }, testDir: null });
    expect(enginePin({ isPackaged: false, env: { GENFLOWLY_TEST_ENGINE_DIR: '/tmp/fake', GENFLOWLY_TEST_ENGINE_VERSION: '3.0.0' }, appDir: dir })).toMatchObject({ pin: { version: '3.0.0' }, testDir: '/tmp/fake' });
  });

  it('runs no engine in an unpackaged app under test that asks for none, a tree of its own still wins; a packaged app keeps its pin', () => {
    fs.mkdirSync(path.join(dir, 'resources', 'engine'), { recursive: true });
    fs.writeFileSync(path.join(dir, PIN_FILE), JSON.stringify({ version: '1.2.0', manifestSha256: 'a'.repeat(64) }));
    expect(enginePin({ isPackaged: false, env: { GENFLOWLY_TEST_NO_ENGINE: '1' }, appDir: dir })).toBeNull();
    expect(enginePin({ isPackaged: false, env: { GENFLOWLY_TEST_NO_ENGINE: '1', GENFLOWLY_TEST_ENGINE_DIR: '/tmp/fake' }, appDir: dir })).toMatchObject({ testDir: '/tmp/fake' });
    expect(enginePin({ isPackaged: true, env: { GENFLOWLY_TEST_NO_ENGINE: '1' }, appDir: dir })).toMatchObject({ pin: { version: '1.2.0' } });
  });

  it('runs a genai-engine tree with its venv in an unpackaged app (GENFLOWLY_ENGINE_SOURCE), its version from the tree; a packaged app never does', () => {
    const tree = path.join(dir, 'genai-engine');
    fs.mkdirSync(path.join(tree, 'hosts', 'mac'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'hosts', 'mac', 'VERSION'), '0.3.1\n');
    expect(() => enginePin({ isPackaged: false, env: { GENFLOWLY_ENGINE_SOURCE: tree }, appDir: dir })).toThrow(/interpreter/);
    fs.mkdirSync(path.dirname(path.join(tree, SOURCE_VENV_PYTHON)), { recursive: true });
    fs.writeFileSync(path.join(tree, SOURCE_VENV_PYTHON), '');
    expect(enginePin({ isPackaged: false, env: { GENFLOWLY_ENGINE_SOURCE: tree, GENFLOWLY_TEST_ENGINE_DIR: '/tmp/fake' }, appDir: dir }))
      .toEqual({ pin: { version: '0.3.1', manifestSha256: '0'.repeat(64) }, testDir: null, source: { root: tree, python: path.join(tree, SOURCE_VENV_PYTHON) } });
    const other = path.join(dir, 'python3');
    fs.writeFileSync(other, '');
    expect(enginePin({ isPackaged: false, env: { GENFLOWLY_ENGINE_SOURCE: tree, GENFLOWLY_ENGINE_PYTHON: other }, appDir: dir })?.source).toEqual({ root: tree, python: other });
    expect(() => enginePin({ isPackaged: false, env: { GENFLOWLY_ENGINE_SOURCE: dir }, appDir: dir })).toThrow(/hosts\/mac\/VERSION/);
    expect(enginePin({ isPackaged: true, env: { GENFLOWLY_ENGINE_SOURCE: tree }, appDir: dir })).toBeNull();
  });

  it("hands the sidecar an agent as the engine loads one: a bundled agent owned by System, a Build store one by its partition", () => {
    const spec = (graphId: string) => ({ graphId, name: 'A', nodes: [{ nodeId: 'code', nodeType: 'CODING_AGENT' }], edges: '{"edges":[]}' });
    const catalog = { get: (_p: string, id: string) => (id === 'nope' ? null : spec(id)) } as never;
    expect(agentRecord(catalog, 'local', 'bundled:codex')).toEqual({ graph: { graphId: 'bundled:codex', name: 'A', edges: '{"edges":[]}', customerId: 'System' }, nodes: [{ nodeId: 'code', nodeType: 'CODING_AGENT' }] });
    expect(agentRecord(catalog, 'cus_1', 'g1')!.graph.customerId).toBe('cus_1');
    expect(agentRecord(catalog, 'local', 'nope')).toBeNull();
  });

  it('holds turns while the engine is not ready, and lets them through once it is or when there is none', () => {
    expect(gateFor({ kind: 'ready', version: '1.0.0' }, null)).toBeNull();
    expect(gateFor({ kind: 'off' }, null)).toBeNull();
    expect(gateFor({ kind: 'starting' }, 1_000)).toEqual({ code: 'ENGINE_STARTING', retryAfterMs: 1_000 });
    expect(gateFor({ kind: 'installing', received: 0, total: null }, 2_000)).toEqual({ code: 'ENGINE_STARTING', retryAfterMs: 2_000 });
    expect(gateFor({ kind: 'degraded', restarts: 2 }, 5_000)).toEqual({ code: 'ENGINE_STARTING', retryAfterMs: 5_000 });
    expect(gateFor({ kind: 'failed', code: 'ENGINE_CRASHED' }, null)).toEqual({ code: 'ENGINE_FAILED', retryAfterMs: null });
  });

  it('exports a zip of the facts and every log, the tokens and keys taken out, to the file the person chose', async () => {
    const d = plant('diagnostics');
    const engineToken = `tok-${'z'.repeat(40)}`;
    const logs = path.join(dir, 'logs');
    fs.mkdirSync(logs);
    fs.writeFileSync(path.join(logs, 'runner.log'), Array.from({ length: 6_000 }, (_, i) => `{"event":"line ${i}"}`).join('\n'));
    fs.writeFileSync(path.join(logs, 'runner.1.log'), `{"event":"sync failed","detail":"Bearer ${d.token}"}\n`);
    fs.writeFileSync(path.join(logs, 'engine.log'), `${JSON.stringify({ event: 'engine output', stream: 'stderr', line: 'ValueError: an old zebra' })}\n`);
    const engineLog = new RunnerLog(path.join(logs, 'engine.log'), () => []);
    engineLog.write('engine output', engineOutput('stderr', `${LOG_MARK}key ${d.key} token ${engineToken} pw ${d.password} at ${os.homedir()}/Projects/x`));
    engineLog.write('engine output', engineOutput('stderr', 'ValueError: a zebra printed past the log'));
    fs.writeFileSync(path.join(logs, 'notes.txt'), 'not a log');
    const file = path.join(dir, 'out', diagnosticsFileName(new Date('2026-12-24T10:00:00Z')));
    expect(path.basename(file)).toBe('Unbiase Code diagnostics 2026-12-24.zip');
    expect(await exportDiagnostics({ file, logsDir: logs, facts: { app: '0.4.1', engine: '1.0.0', engineState: 'failed', macOS: '14.5' }, secrets: [engineToken, d.password], now: new Date('2026-12-24T10:00:00Z') })).toBe(file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const unzipped = path.join(dir, 'unzipped');
    execFileSync('/usr/bin/ditto', ['-x', '-k', file, unzipped]);
    const names = fs.readdirSync(unzipped).sort();
    expect(names).toEqual(['about.txt', 'engine.log', 'runner.1.log', 'runner.log']);
    const files = names.map((name) => path.join(unzipped, name));
    expect(fs.readFileSync(path.join(unzipped, 'about.txt'), 'utf8')).toContain('engineState: failed');
    const runner = fs.readFileSync(path.join(unzipped, 'runner.log'), 'utf8');
    expect(runner).toContain('line 5999');
    expect(runner).not.toContain('line 999"');
    expect(scan(d, { files })).toEqual([]);
    const all = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    expect(all).not.toContain('zebra');
    const engineLines = fs.readFileSync(path.join(unzipped, 'engine.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).line);
    expect(engineLines).toEqual(['[left out]', expect.stringMatching(/^key .* at ~\/Projects\/x$/), '[left out]']);
    expect(all).not.toContain(engineToken);
    expect(all).not.toContain(os.homedir());
    expect(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('unbiase-diagnostics-'))).toEqual([]);
  });

  it("has the engine's search counters as numbers under known names, and no file without them", async () => {
    const counters = [
      { name: 'rag_search_requests_total', labels: { host: 'mac', mode: 'hybrid', policy: 'chat' }, value: 7 },
      { name: 'rag_embed_requests_total', labels: { model: 'voyage/voyage-4-large' }, value: 2 },
      { name: 'rag_search_requests_total', labels: { customer: 'auth0' }, value: 1 },
      { name: 'rag_search_requests_total', labels: { kind: 'you asked about the zebra' }, value: 1 },
      { name: 'zebra', labels: {}, value: 1 },
      { name: 'rag_leg_hits', labels: {}, value: 'zebra' },
      { name: 'rag_leg_hits', labels: { kind: ['zebra'] }, value: 1 },
      null,
    ] as unknown as SearchCounter[];
    const lines = ['rag_search_requests_total{host="mac",mode="hybrid",policy="chat"} 7', 'rag_embed_requests_total{model="voyage/voyage-4-large"} 2'];
    expect(counterLines(counters)).toEqual(lines);
    const written: Record<string, string>[] = [];
    const zip = async (folder: string, file: string) => {
      written.push(Object.fromEntries(fs.readdirSync(folder).map((name) => [name, fs.readFileSync(path.join(folder, name), 'utf8')])));
      fs.writeFileSync(file, '');
    };
    const input = { file: path.join(dir, 'out.zip'), logsDir: path.join(dir, 'none'), facts: {}, secrets: [], zip };
    await exportDiagnostics({ ...input, counters });
    await exportDiagnostics({ ...input, counters: null });
    expect(written[0][COUNTERS_FILE]).toBe(`${lines.join('\n')}\n`);
    expect(Object.keys(written[1])).toEqual(['about.txt']);
  });

  it("keeps of the engine's output only what its log wrote", () => {
    expect(engineOutput('stderr', `${LOG_MARK}ERROR dbos: failed: ValueError`)).toEqual({ stream: 'stderr', line: 'ERROR dbos: failed: ValueError' });
    expect(engineOutput('stderr', 'ValueError: about the zebra')).toEqual({ stream: 'stderr', line: '[left out]' });
    expect(engineOutput('stderr', `zebra ${LOG_MARK}ERROR`)).toEqual({ stream: 'stderr', line: '[left out]' });
    expect(engineOutput('stdout', `${LOG_MARK}zebra`)).toEqual({ stream: 'stdout', line: '[left out]' });
  });

  it('takes the error texts out of the lines of an earlier version, and keeps those of this one', () => {
    const read = (entry: object) => JSON.parse(exportedLine(JSON.stringify(entry))!);
    const at = '2026-12-01T10:00:00.000Z';
    expect(read({ at, event: 'turn failed', runId: 'run-1', message: 'you asked about the zebra', ms: 12, ok: false }))
      .toEqual({ at, v: 2, event: 'turn failed', runId: 'run-1', message: '[left out]', ms: 12, ok: false });
    expect(read({ at, event: 'x', reason: 'zebra', error: 'ZEBRA', code: 'ENGINE_CORRUPT', path: '/a b/zebra.md' }))
      .toEqual({ at, v: 2, event: 'x', reason: '[left out]', error: '[left out]', code: 'ENGINE_CORRUPT', path: '[left out]' });
    for (const code of ['ENOENT', 'EACCES']) expect(read({ at, event: 'x', code })).toEqual({ at, v: 2, event: 'x', code });
    expect(read({ at, event: 'x', code: 'zebra' }).code).toBe('[left out]');
    expect(read({ at, event: 'engine output', stream: 'stderr', line: 'ValueError: about the zebra' })).toEqual({ at, v: 2, event: 'engine output', stream: 'stderr', line: '[left out]' });
    expect(exportedLine('ValueError: about the zebra')).toBeNull();
    expect(read({ message: 'the zebra', v: 2, event: 'x' }).message).toBe('[left out]');
    const now = JSON.stringify({ at, v: 2, event: 'engine output', stream: 'stderr', line: 'ERROR dbos: failed: ValueError' });
    expect(exportedLine(now)).toBe(now);
  });

  describe('the logs an earlier version left', () => {
    const old = (n: number) => JSON.stringify({ at: `2026-12-01T10:00:0${n}.000Z`, event: 'turn failed', runId: `run-${n}`, message: `zebra ${n}` });
    const names = ['engine.1.log', 'engine.log', 'runner.1.log', 'runner.log'];
    const texts = () => names.map((name) => fs.readFileSync(path.join(dir, name), 'utf8'));
    beforeEach(() => names.forEach((name) => fs.writeFileSync(path.join(dir, name), `${old(1)}\nnot a line\n${old(2)}\n`)));

    it('have no error text once the app has started, and nothing else is lost', () => {
      cleanEarlierLogs(dir);
      for (const text of texts()) expect(text.trim().split('\n').map((line) => JSON.parse(line))).toMatchObject([{ runId: 'run-1', message: '[left out]' }, { runId: 'run-2', message: '[left out]' }]);
      expect(fs.readdirSync(dir).sort()).toEqual(names);
      expect(names.map((name) => fs.statSync(path.join(dir, name)).mode & 0o777)).toEqual([0o600, 0o600, 0o600, 0o600]);
    });

    it('are written once: a later start reads them and leaves them, until an earlier version wrote again', () => {
      cleanEarlierLogs(dir);
      const rename = jest.spyOn(fs, 'renameSync');
      try {
        new RunnerLog(path.join(dir, 'runner.log'), () => []).write('started');
        cleanEarlierLogs(dir);
        expect(rename).not.toHaveBeenCalled();
        fs.appendFileSync(path.join(dir, 'runner.log'), `${old(3)}\n`);
        cleanEarlierLogs(dir);
        expect(rename).toHaveBeenCalledTimes(1);
      } finally {
        rename.mockRestore();
      }
      expect(texts().join('')).not.toContain('zebra');
    });

    it('are whole after a stop in between, and the next start cleans them', () => {
      const before = texts();
      const rename = jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('stopped'); });
      try {
        cleanEarlierLogs(dir);
      } finally {
        rename.mockRestore();
      }
      expect(texts()).toEqual(before);
      expect(fs.readdirSync(dir).sort()).toEqual(names);
      cleanEarlierLogs(dir);
      expect(texts().join('')).not.toContain('zebra');
      expect(fs.readdirSync(dir).sort()).toEqual(names);
    });

    it('the app cleans them before it logs anything', () => {
      const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'main.ts'), 'utf8');
      const cleaned = main.indexOf("cleanEarlierLogs(app.getPath('logs'));");
      expect(cleaned).toBeGreaterThan(0);
      expect(cleaned).toBeLessThan(main.indexOf('new RunnerLog('));
    });
  });

  it("names a partition's connector keys only while the app works for that partition (UA-962)", async () => {
    const keys = connectorKeys(new MemoryVault());
    await keys.set('cus_a', 'GITHUB', { token: 'a-value-never-listed' }, []);
    const inUse = new Set(['cus_a']);
    const names = heldKeyNames(keys, (partition) => inUse.has(partition));
    expect(await names('cus_a')).toEqual({ GITHUB: ['token'] });
    inUse.clear();
    expect(await names('cus_a')).toEqual({});
    expect(JSON.stringify(await names('cus_a'))).not.toContain('a-value');
  });
});
