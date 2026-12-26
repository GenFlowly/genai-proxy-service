import fs from 'fs';
import os from 'os';
import path from 'path';
import { agentRecord, enginePin, gateFor, PIN_FILE, SOURCE_VENV_PYTHON } from '../../src/engine/app';
import { execFileSync } from 'child_process';
import { diagnosticsFileName, exportDiagnostics } from '../../src/engine/diagnostics';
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
    fs.writeFileSync(path.join(logs, 'engine.log'), `{"event":"engine output","line":"key ${d.key} token ${engineToken} pw ${d.password} at ${os.homedir()}/Projects/x"}\n`);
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
    expect(all).not.toContain(engineToken);
    expect(all).not.toContain(os.homedir());
    expect(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('unbiase-diagnostics-'))).toEqual([]);
  });
});
