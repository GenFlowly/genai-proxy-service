import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EngineState, EngineSupervisor, EngineUnavailableError, HostSocket, SupervisorOptions } from '../../src/engine/supervisor';
import { SANDBOX_EXEC } from '../../src/adapters/opencode/sandbox';
import { EXIT_CODES, LOG_MARK } from '../../src/engine/contract';
import { fakeStarts, makeFakeEngine, setKnobs } from '../fake-engine';

const VERSION = '1.2.3';

function waitFor<T>(read: () => T | undefined | null | false, timeoutMs = 10_000): Promise<T> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const value = read();
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error('timed out'));
      setTimeout(tick, 20);
    };
    tick();
  });
}

/** Timers whose waits of these lengths end when the test says so, whatever the machine is busy with; the others run as they are. */
function heldTimers(...lengths: number[]) {
  const held = new Map<object, { ms: number; fn: () => void }>();
  return {
    timers: {
      setTimeout: (fn: () => void, ms: number): unknown => {
        if (!lengths.includes(ms)) return setTimeout(fn, ms);
        const timer = {};
        held.set(timer, { ms, fn });
        return timer;
      },
      clearTimeout: (timer: unknown) => {
        if (!held.delete(timer as object)) clearTimeout(timer as NodeJS.Timeout);
      },
    },
    /** Waits until a wait of this length runs, and ends it. */
    end: async (ms: number) => {
      const [timer, { fn }] = await waitFor(() => [...held].find(([, one]) => one.ms === ms), 60_000);
      held.delete(timer);
      fn();
    },
  };
}

const START = 111_111;
const BACKOFF = 222_222;

describe('the engine supervisor (UA-605), against the fake sidecar', () => {
  let root: string;
  let userData: string;
  let dataDir: string;
  let engineDir: string;
  let supervisor: EngineSupervisor | null;
  let states: EngineState[];
  let lines: string[];
  let blocks: { started: number; stopped: number };

  const host: HostSocket = { start: async () => undefined, stop: async () => undefined };

  function make(more: Partial<SupervisorOptions> = {}): EngineSupervisor {
    states = [];
    const made = new EngineSupervisor({
      version: VERSION,
      userData,
      dataDir,
      modelsDir: path.join(userData, 'models'),
      prepare: async () => ({ root: engineDir, packaged: false }),
      host,
      powerSave: { start: () => { blocks.started += 1; return 7; }, stop: () => { blocks.stopped += 1; } },
      log: (event, fields) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`),
      pollMs: 20,
      healthEveryMs: 80,
      healthTimeoutMs: 300,
      watchdogEveryMs: 60_000,
      backoffMs: [40, 80, 120],
      quitGraceMs: 400,
      ...more,
    });
    made.onState((state) => states.push(state));
    supervisor = made;
    return made;
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eng-sup-')));
    userData = path.join(root, 'ud');
    dataDir = path.join(userData, 'engine-data');
    engineDir = makeFakeEngine(path.join(root, 'engine'));
    lines = [];
    blocks = { started: 0, stopped: 0 };
    supervisor = null;
  });

  afterEach(async () => {
    await supervisor?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('starts the sidecar as bin/python3.11 -m hosts.mac in the package, the token on stdin only, and is ready on the paired version', async () => {
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    expect(states.map((s) => s.kind)).toEqual(['installing', 'starting', 'ready']);
    const [start] = fakeStarts(dataDir);
    expect(start.argv).toEqual(['-m', 'hosts.mac']);
    expect(start.cwd).toBe(engineDir);
    expect(start.tokenLeaked).toBe(false);
    expect(start.env).toEqual(expect.arrayContaining(['LITELLM_LOCAL_MODEL_COST_MAP', 'PYTHONDONTWRITEBYTECODE', 'PYTHONPYCACHEPREFIX']));
    // PWD and SHLVL are the fake's /bin/sh wrapper's own.
    expect(start.env.filter((name) => !['HOME', 'PATH', 'LANG', 'TMPDIR', 'LITELLM_LOCAL_MODEL_COST_MAP', 'PYTHONNOUSERSITE', 'PYTHONDONTWRITEBYTECODE', 'PYTHONPYCACHEPREFIX', '__CF_USER_TEXT_ENCODING', 'PWD', 'SHLVL'].includes(name))).toEqual([]);
    const health = await engine.request({ method: 'GET', path: '/engine/health' });
    expect(JSON.parse(health.body.toString())).toMatchObject({ version: VERSION, ready: true });
    expect(engine.token).toBeTruthy();
    expect(lines.join('\n')).not.toContain(engine.token!);
  });

  it('puts the sockets in a fresh 0700 folder under the profile, each launch its own', async () => {
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    const socket = engine.apiSocket!;
    expect(path.dirname(path.dirname(socket))).toBe(path.join(userData, 'engine'));
    expect(path.basename(path.dirname(socket))).toMatch(/^s-[0-9a-f]{8}$/);
    expect(fs.statSync(path.dirname(socket)).mode & 0o777).toBe(0o700);
    expect(Buffer.byteLength(socket)).toBeLessThan(104);
    await engine.stop();
    expect(fs.existsSync(path.dirname(socket))).toBe(false);
  });

  it('a package that reports another version is failed, never used', async () => {
    setKnobs(dataDir, { version: '9.9.9' });
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'failed');
    expect(engine.state).toEqual({ kind: 'failed', code: 'ENGINE_VERSION_MISMATCH' });
    expect(fakeStarts(dataDir)).toHaveLength(1);
    expect(lines.join('\n')).toContain('engine version mismatch');
  });

  it('a package that can\'t be put in place is failed with its code', async () => {
    const engine = make({ prepare: async () => { throw new EngineUnavailableError('ENGINE_CORRUPT', 'no'); } });
    await engine.start();
    expect(engine.state).toEqual({ kind: 'failed', code: 'ENGINE_CORRUPT' });
  });

  it('waits while health says not ready, then is ready', async () => {
    setKnobs(dataDir, { notReadyMs: 300 });
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'starting');
    expect(engine.retryAfterMs()).toBe(1_000);
    await waitFor(() => engine.state.kind === 'ready');
  });

  it('restarts a crashed sidecar after the backoff, degraded meanwhile, and is ready again', async () => {
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    process.kill(engine.pid!, 'SIGKILL');
    await waitFor(() => engine.state.kind === 'degraded');
    expect(engine.retryAfterMs()).toBe(40);
    await waitFor(() => engine.state.kind === 'ready' && fakeStarts(dataDir).length === 2);
    expect(states.map((s) => s.kind)).toEqual(['installing', 'starting', 'ready', 'degraded', 'ready']);
  });

  it('tells the sidecar the crash report setting at each launch, and reports a crash but not a planned restart (UA-627)', async () => {
    let on = true;
    const crashes: (string | number | null)[][] = [];
    const engine = make({ crashReports: () => on, onCrash: (code, signal) => crashes.push([code, signal]) });
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    on = false;
    process.kill(engine.pid!, 'SIGKILL');
    await waitFor(() => engine.state.kind === 'ready' && fakeStarts(dataDir).length === 2);
    expect(fakeStarts(dataDir).map((s) => s.crashReports)).toEqual([true, false]);
    expect(crashes).toEqual([[null, 'SIGKILL']]);
    await engine.stop();
    expect(crashes).toHaveLength(1);
  });

  it('five forced crashes in the window land in failed, the waits 1 s, 5 s, then 30 s scaled', async () => {
    setKnobs(dataDir, { crashOnStart: true });
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'failed', 15_000);
    expect(engine.state).toEqual({ kind: 'failed', code: 'ENGINE_CRASHED' });
    expect(fakeStarts(dataDir)).toHaveLength(6);
    const waits = lines.filter((line) => line.startsWith('engine restarting')).map((line) => JSON.parse(line.slice('engine restarting '.length)).inMs);
    expect(waits).toEqual([40, 80, 120, 120, 120]);
  });

  it('a sidecar that hangs at each start is failed after two starts, however far apart, and Retry starts it again (UA-847)', async () => {
    setKnobs(dataDir, { notReadyMs: 60_000 });
    let at = 0;
    const { timers, end } = heldTimers(START);
    const engine = make({ startTimeoutMs: START, timers, now: () => (at += 11 * 60_000) });
    const hangs = async (start: number) => {
      await waitFor(() => fakeStarts(dataDir).length === start, 60_000);
      await end(START);
    };
    await engine.start();
    await hangs(1);
    await hangs(2);
    await waitFor(() => engine.state.kind === 'failed', 60_000);
    expect(engine.state).toEqual({ kind: 'failed', code: 'ENGINE_START_TIMEOUT' });
    expect(fakeStarts(dataDir)).toHaveLength(2);
    expect([engine.canRetry(), engine.pid]).toEqual([true, null]);

    await engine.retry();
    await hangs(3);
    await hangs(4);
    await waitFor(() => engine.state.kind === 'failed', 60_000);
    setKnobs(dataDir, {});
    await engine.retry();
    await waitFor(() => engine.state.kind === 'ready', 60_000);
  }, 300_000);

  it('one start that times out after each good one is no reason to give up', async () => {
    const { timers, end } = heldTimers(START, BACKOFF);
    // No health call of a ready sidecar in between: the only starts are the ones the test makes.
    const engine = make({ startTimeoutMs: START, backoffMs: [BACKOFF], healthEveryMs: 600_000, healthTimeoutMs: 30_000, timers });
    for (let round = 0; round < 3; round++) {
      setKnobs(dataDir, { notReadyMs: 600_000 });
      if (round === 0) await engine.start();
      else engine.restart('memory');
      await end(START);
      await waitFor(() => engine.state.kind === 'degraded' || engine.state.kind === 'failed', 60_000);
      expect(engine.state.kind).toBe('degraded');
      setKnobs(dataDir, {});
      await end(BACKOFF);
      await waitFor(() => engine.state.kind === 'ready', 60_000);
    }
    expect(lines.filter((line) => line.startsWith('engine start timed out'))).toHaveLength(3);
    expect(states.filter((state) => state.kind === 'failed')).toEqual([]);
  }, 300_000);

  it('a sidecar that dies at each start, too slowly for the restart window, is failed all the same', async () => {
    setKnobs(dataDir, { crashOnStart: true });
    let at = 0;
    const engine = make({ now: () => (at += 11 * 60_000) });
    await engine.start();
    await waitFor(() => engine.state.kind === 'failed', 15_000);
    expect(engine.state).toEqual({ kind: 'failed', code: 'ENGINE_CRASHED' });
    expect(fakeStarts(dataDir)).toHaveLength(6);
  });

  it.each([[EXIT_CODES.VERSION, 'ENGINE_VERSION_MISMATCH'], [EXIT_CODES.SCHEMA_TOO_NEW, 'ENGINE_SCHEMA_TOO_NEW'], [EXIT_CODES.REMOVAL, 'ENGINE_REMOVAL_FAILED']])('a sidecar that exits %i is failed with %s at once, never restarted', async (exitCode, code) => {
    setKnobs(dataDir, { crashOnStart: true, exitCode });
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'failed');
    expect(engine.state).toEqual({ kind: 'failed', code });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fakeStarts(dataDir)).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('engine restarting'))).toHaveLength(0);
  });

  it("a removal that can't be made is failed with a Retry, and one left open is said of a ready sidecar (UA-833)", async () => {
    setKnobs(dataDir, { crashOnStart: true, exitCode: EXIT_CODES.REMOVAL });
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'failed');
    expect(engine.canRetry()).toBe(true);
    setKnobs(dataDir, { removalOpen: true });
    await engine.retry();
    await waitFor(() => engine.state.kind === 'ready');
    expect(engine.state).toMatchObject({ kind: 'ready', removalOpen: true });

    // The health checks say when it is made, and when another is left open; the sidecar came up once.
    let ups = 0;
    engine.onReady(() => { ups += 1; });
    setKnobs(dataDir, {});
    await waitFor(() => engine.state.kind === 'ready' && !engine.state.removalOpen);
    setKnobs(dataDir, { removalOpen: true });
    await waitFor(() => engine.state.kind === 'ready' && engine.state.removalOpen);
    expect([ups, fakeStarts(dataDir).length]).toEqual([0, 2]);
    process.kill(engine.pid!, 'SIGKILL');
    await waitFor(() => ups === 1);
  });

  it.each([[65, 'ENGINE_VERSION_MISMATCH'], [66, 'ENGINE_SCHEMA_TOO_NEW']])("an engine before 0.1.3 that exits %i is known by its last words, without which it is a crash", async (exitCode, code) => {
    for (const [line, failed] of [['engine: engine version 0.1.1 was launched as 0.1.2', code], [`${LOG_MARK}engine: x`, code], ['something else: engine: x', 'ENGINE_CRASHED']]) {
      setKnobs(dataDir, { crashOnStart: true, exitCode, says: [['stderr', line]] });
      const engine = make({ maxRestarts: 0 });
      await engine.start();
      await waitFor(() => engine.state.kind === 'failed');
      expect(engine.state).toEqual({ kind: 'failed', code: failed });
    }
  });

  (fs.existsSync(SANDBOX_EXEC) ? it : it.skip)("a program sandbox-exec can't start, or a profile it can't read, is a crash and no word of the sidecar's, whose own codes come through it", async () => {
    const ALLOW = '(version 1)(allow default)';
    const through = async (profile: string, command?: string) => {
      const exits: (number | null)[] = [];
      const engine = make({
        maxRestarts: 0,
        onCrash: (code) => exits.push(code),
        sandbox: (spec) => ({ ...spec, command: SANDBOX_EXEC, args: ['-p', profile, command ?? spec.command, ...spec.args] }),
      });
      await engine.start();
      await waitFor(() => engine.state.kind === 'failed' || engine.state.kind === 'ready');
      const { state } = engine;
      await engine.stop();
      return [exits, state.kind === 'failed' ? state.code : state.kind];
    };
    expect(await through(ALLOW)).toEqual([[], 'ready']);
    expect(await through(ALLOW, path.join(root, 'no-python'))).toEqual([[71], 'ENGINE_CRASHED']);
    expect(await through(`${ALLOW}(deny process-exec*)`)).toEqual([[71], 'ENGINE_CRASHED']);
    expect(await through('(version 1)(allow')).toEqual([[65], 'ENGINE_CRASHED']);
    for (const [exitCode, code] of [[EXIT_CODES.VERSION, 'ENGINE_VERSION_MISMATCH'], [EXIT_CODES.REMOVAL, 'ENGINE_REMOVAL_FAILED']] as const) {
      setKnobs(dataDir, { crashOnStart: true, exitCode });
      expect(await through(ALLOW)).toEqual([[], code]);
    }
  });

  it('a spawn that fails (no interpreter) is a crash, restarted with the backoff, then failed, never stuck starting', async () => {
    const missing = path.join(root, 'nothing-here');
    fs.mkdirSync(missing);
    const engine = make({ prepare: async () => ({ root: missing, packaged: false }) });
    await engine.start();
    await waitFor(() => engine.state.kind === 'failed', 15_000);
    expect(engine.state).toEqual({ kind: 'failed', code: 'ENGINE_CRASHED' });
    expect(lines.filter((line) => line.startsWith('engine spawn failed')).length).toBe(6);
  });

  it('checks the package before every launch, a restart\'s too', async () => {
    let prepared = 0;
    const engine = make({ prepare: async () => { prepared += 1; return { root: engineDir, packaged: false }; } });
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    process.kill(engine.pid!, 'SIGKILL');
    await waitFor(() => fakeStarts(dataDir).length === 2 && engine.state.kind === 'ready');
    expect(prepared).toBe(2);
  });

  it('spawns nothing when stopped while the host socket comes up', async () => {
    let release: () => void = () => undefined;
    const stopped: string[] = [];
    const slowHost: HostSocket = { start: () => new Promise<void>((resolve) => { release = resolve; }), stop: async () => { stopped.push('host'); } };
    const engine = make({ host: slowHost });
    const starting = engine.start();
    await waitFor(() => engine.state.kind === 'installing' && release !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stopping = engine.stop();
    release();
    await Promise.all([starting, stopping]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fakeStarts(dataDir)).toHaveLength(0);
    expect(engine.pid).toBeNull();
    expect(stopped.length).toBeGreaterThan(0);
  });

  it('tries a failed download again while online, and Retry starts it again at once; a version it cannot run is never retried', async () => {
    let online = false;
    let tries = 0;
    const engine = make({
      downloadRetryMs: [50],
      online: () => online,
      prepare: async () => {
        tries += 1;
        if (tries < 3) throw new EngineUnavailableError('ENGINE_DOWNLOAD_FAILED', 'offline');
        return { root: engineDir, packaged: false };
      },
    });
    await engine.start();
    expect(engine.state).toEqual({ kind: 'failed', code: 'ENGINE_DOWNLOAD_FAILED' });
    expect(engine.canRetry()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(tries).toBe(1);
    online = true;
    await waitFor(() => tries === 2);
    await waitFor(() => engine.state.kind === 'failed');
    await engine.retry();
    await waitFor(() => engine.state.kind === 'ready');
    expect(tries).toBe(3);
    setKnobs(dataDir, { crashOnStart: true, exitCode: EXIT_CODES.VERSION });
    process.kill(engine.pid!, 'SIGKILL');
    await waitFor(() => engine.state.kind === 'failed');
    expect(engine.canRetry()).toBe(false);
  });

  it('kills a sidecar that ignores SIGTERM after the grace, on stop', async () => {
    setKnobs(dataDir, { ignoreSigterm: true });
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    const pid = engine.pid!;
    const started = Date.now();
    await engine.stop();
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(lines.join('\n')).toContain('engine did not stop: killed');
    expect(fs.existsSync(path.join(userData, 'engine', 'sidecar.pid'))).toBe(false);
  });

  it('starts with a profile too long for a socket path: the sockets go to the temporary folder and the pid file still has its folder', async () => {
    userData = path.join(root, 'a-profile-whose-path-is-long-enough-that-no-socket-fits-under-it-'.repeat(2));
    dataDir = path.join(userData, 'engine-data');
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    expect(engine.apiSocket!.startsWith(userData)).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(userData, 'engine', 'sidecar.pid'), 'utf8')).pid).toBe(engine.pid);
  });

  it('lets every call waiting for the sidecar through once it is ready, and none while it installs, fails or takes too long', async () => {
    const engine = make();
    expect(await engine.whenReady(1_000)).toBe(false);
    const started = engine.start();
    await waitFor(() => engine.state.kind === 'starting');
    const waiting = [engine.whenReady(20_000), engine.whenReady(20_000), engine.whenReady(20_000)];
    await started;
    expect(await Promise.all(waiting)).toEqual([true, true, true]);
    expect(await engine.whenReady(0)).toBe(true);
    await engine.stop();
    const slow = make({ prepare: () => new Promise(() => undefined) });
    void slow.start();
    expect(await slow.whenReady(50)).toBe(false);
  });

  it('kills an orphan a crashed app left behind before it starts the next', async () => {
    fs.mkdirSync(path.join(userData, 'engine'), { recursive: true });
    const python = path.join(engineDir, 'bin', 'python3.11');
    const orphan = spawn(python, ['-m', 'hosts.mac'], { cwd: engineDir, stdio: ['pipe', 'ignore', 'ignore'] });
    await waitFor(() => orphan.pid);
    fs.writeFileSync(path.join(userData, 'engine', 'sidecar.pid'), JSON.stringify({ pid: orphan.pid, python }));
    const exited = new Promise<void>((resolve) => orphan.once('exit', () => resolve()));
    const engine = make({ commandOf: async (pid) => (pid === orphan.pid ? `/bin/sh ${python} -m hosts.mac` : null) });
    await engine.start();
    await exited;
    expect(lines.join('\n')).toContain('engine orphan killed');
    await waitFor(() => engine.state.kind === 'ready');
  });

  it("kills an orphan whose venv interpreter re-exec'd into another binary, by the command the pid file recorded once it ran", async () => {
    fs.mkdirSync(path.join(userData, 'engine'), { recursive: true });
    const python = path.join(engineDir, 'bin', 'python3.11');
    const orphan = spawn(python, ['-m', 'hosts.mac'], { cwd: engineDir, stdio: ['pipe', 'ignore', 'ignore'] });
    await waitFor(() => orphan.pid);
    const framework = '/opt/homebrew/Frameworks/Python.framework/Resources/Python.app/Contents/MacOS/Python -m hosts.mac';
    fs.writeFileSync(path.join(userData, 'engine', 'sidecar.pid'), JSON.stringify({ pid: orphan.pid, python: '/repo/.venv-mac/bin/python', command: framework }));
    const exited = new Promise<void>((resolve) => orphan.once('exit', () => resolve()));
    const engine = make({ commandOf: async (pid) => (pid === orphan.pid ? framework : null) });
    await engine.start();
    await exited;
    expect(lines.join('\n')).toContain('engine orphan killed');
    await waitFor(() => engine.state.kind === 'ready');
  });

  it('leaves alone a process that reused the pid but is not our sidecar', async () => {
    fs.mkdirSync(path.join(userData, 'engine'), { recursive: true });
    fs.writeFileSync(path.join(userData, 'engine', 'sidecar.pid'), JSON.stringify({ pid: process.pid + 100000, python: '/x/bin/python3.11' }));
    const killed: number[] = [];
    const engine = make({ commandOf: async () => '/usr/bin/vim notes.txt', kill: (pid, signal) => { killed.push(pid); process.kill(pid, signal); } });
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    expect(killed).not.toContain(process.pid + 100000);
  });

  it('restarts an idle sidecar above the memory limit, not counted as a crash, and never while a run is live', async () => {
    let rss = 2 * 1024 ** 3;
    const engine = make({ watchdogEveryMs: 50, rss: async () => rss });
    engine.runActive(true);
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fakeStarts(dataDir)).toHaveLength(1);
    engine.runActive(false);
    await waitFor(() => fakeStarts(dataDir).length === 2 && engine.state.kind === 'ready');
    rss = 100 * 1024 ** 2;
    expect(lines.join('\n')).toContain('engine memory above the limit');
    expect(lines.filter((line) => line.startsWith('engine restarting'))).toHaveLength(0);
  });

  it('blocks idle sleep while a run is live', () => {
    const engine = make();
    engine.runActive(true);
    engine.runActive(true);
    expect(blocks).toEqual({ started: 1, stopped: 0 });
    engine.runActive(false);
    expect(blocks).toEqual({ started: 1, stopped: 1 });
    expect(engine.runIsActive).toBe(false);
  });

  it('parks a live run for the Mac\'s sleep: the sidecar stops, then starts again on wake to recover it (UA-617)', async () => {
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    const pid = engine.pid!;
    engine.runActive(true);
    expect(await engine.sleep()).toBe(true);
    expect(engine.isParked).toBe(true);
    expect(engine.pid).toBeNull();
    expect(engine.state.kind).toBe('starting');
    expect(blocks).toEqual({ started: 1, stopped: 1 });
    expect(() => process.kill(pid, 0)).toThrow();
    await engine.wake();
    await waitFor(() => engine.state.kind === 'ready');
    expect(engine.isParked).toBe(false);
    expect(fakeStarts(dataDir).map((s) => s.wokeFromSleep)).toEqual([false, true]);
    expect(lines.join('\n')).toContain('engine parked for sleep');
    expect(lines.join('\n')).not.toContain('engine restarting');
  });

  it('leaves the sidecar running through a sleep without a live run, and a wake then changes nothing', async () => {
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    const pid = engine.pid;
    expect(await engine.sleep()).toBe(false);
    await engine.wake();
    expect(engine.pid).toBe(pid);
    expect(engine.state.kind).toBe('ready');
    expect(fakeStarts(dataDir)).toHaveLength(1);
  });

  it('a sidecar that stops answering health is killed and restarted', async () => {
    const engine = make();
    await engine.start();
    await waitFor(() => engine.state.kind === 'ready');
    process.kill(engine.pid!, 'SIGSTOP');
    await waitFor(() => fakeStarts(dataDir).length === 2 && engine.state.kind === 'ready', 15_000);
    expect(lines.join('\n')).toContain('engine unhealthy: killed');
  }, 20_000);
});
