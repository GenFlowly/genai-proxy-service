import fs from 'fs';
import os from 'os';
import path from 'path';
import { enginePin, gateFor, PIN_FILE } from '../../src/engine/app';
import { writeDiagnostics } from '../../src/engine/diagnostics';

describe('the engine in the app', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-app-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('runs no engine in a build without a pin, which is every build until the first engine is published', () => {
    expect(enginePin({ isPackaged: true, env: {}, appDir: dir })).toBeNull();
    expect(fs.existsSync(path.join(__dirname, '..', '..', PIN_FILE))).toBe(false);
  });

  it("runs the pinned engine, and in an unpackaged app under test a tree of its own; a packaged app ignores the test's", () => {
    fs.mkdirSync(path.join(dir, 'resources', 'engine'), { recursive: true });
    fs.writeFileSync(path.join(dir, PIN_FILE), JSON.stringify({ version: '1.2.0', manifestSha256: 'a'.repeat(64) }));
    expect(enginePin({ isPackaged: true, env: { GENFLOWLY_TEST_ENGINE_DIR: '/tmp/fake' }, appDir: dir })).toEqual({ pin: { version: '1.2.0', manifestSha256: 'a'.repeat(64) }, testDir: null });
    expect(enginePin({ isPackaged: false, env: { GENFLOWLY_TEST_ENGINE_DIR: '/tmp/fake', GENFLOWLY_TEST_ENGINE_VERSION: '3.0.0' }, appDir: dir })).toMatchObject({ pin: { version: '3.0.0' }, testDir: '/tmp/fake' });
  });

  it('holds turns while the engine is not ready, and lets them through once it is or when there is none', () => {
    expect(gateFor({ kind: 'ready', version: '1.0.0' }, null)).toBeNull();
    expect(gateFor({ kind: 'off' }, null)).toBeNull();
    expect(gateFor({ kind: 'starting' }, 1_000)).toEqual({ code: 'ENGINE_STARTING', retryAfterMs: 1_000 });
    expect(gateFor({ kind: 'installing', received: 0, total: null }, 2_000)).toEqual({ code: 'ENGINE_STARTING', retryAfterMs: 2_000 });
    expect(gateFor({ kind: 'degraded', restarts: 2 }, 5_000)).toEqual({ code: 'ENGINE_STARTING', retryAfterMs: 5_000 });
    expect(gateFor({ kind: 'failed', code: 'ENGINE_CRASHED' }, null)).toEqual({ code: 'ENGINE_FAILED', retryAfterMs: null });
  });

  it("writes diagnostics with the facts and the logs' tails, the token and keys taken out", () => {
    const token = `tok-${'z'.repeat(40)}`;
    const key = `sk-${'k'.repeat(30)}`;
    const runnerLog = path.join(dir, 'runner.log');
    const engineLog = path.join(dir, 'engine.log');
    fs.writeFileSync(runnerLog, Array.from({ length: 500 }, (_, i) => `{"event":"line ${i}"}`).join('\n'));
    fs.writeFileSync(engineLog, `{"event":"engine output","line":"key ${key} token ${token}"}\n`);
    const file = writeDiagnostics({ dir, facts: { app: '0.4.1', engine: '1.0.0', engineState: 'failed', macOS: '14.5' }, logs: [runnerLog, engineLog, path.join(dir, 'none.log')], secrets: [token, key], now: new Date('2026-12-24T10:00:00Z') });
    const text = fs.readFileSync(file, 'utf8');
    expect(path.basename(file)).toBe('diagnostics-2026-12-24T10-00-00-000Z.txt');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(text).toContain('engineState: failed');
    expect(text).toContain('line 499');
    expect(text).not.toContain('line 99"');
    expect(text).not.toContain(key);
    expect(text).not.toContain(token);
  });
});
