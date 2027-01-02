import { ChildProcess, execFile, spawn as nodeSpawn, SpawnOptions } from 'child_process';
import fs from 'fs';
import type http from 'http';
import path from 'path';
import { describeError, LogFields } from '../runner/log';
import type { Timers } from '../runner/runner';
import { newToken } from './auth';
import { EARLIER_EXIT_CODES, EngineHealth, EXIT_CODES, HOST_MODULE, isLastWords, LaunchMessage, parseHealth, PYTHON } from './contract';
import { engineHome, newSocketDir, SocketDir, sweepSocketDirs } from './paths';
import { engineRequest, EngineReply, EngineRequest, openRequest } from './unixHttp';

/**
 * Where the sidecar stands (UA-605, I-9 rule 13), as the facade and the page see it.
 *   off        this build runs no engine
 *   installing its package is being downloaded or checked
 *   starting   launched, not answering health with the paired version yet
 *   ready      health answers with the paired version
 *   degraded   it was ready and is being restarted
 *   failed     it can't run: the page offers Export diagnostics
 */
export type EngineState =
  | { kind: 'off' }
  | { kind: 'installing'; received: number; total: number | null }
  | { kind: 'starting' }
  /** `removalOpen`: an account's data was to be removed at the start and is still here. */
  | { kind: 'ready'; version: string; removalOpen?: true }
  | { kind: 'degraded'; restarts: number }
  | { kind: 'failed'; code: EngineFailure };

export type EngineFailure =
  | 'ENGINE_MISSING'
  | 'ENGINE_CORRUPT'
  | 'ENGINE_DOWNLOAD_FAILED'
  | 'ENGINE_VERSION_MISMATCH'
  /** The engine's database was written by a newer engine: the app must be updated. */
  | 'ENGINE_SCHEMA_TOO_NEW'
  /** The data of an account removed while no engine ran can't be deleted, on a full disk say: the engine starts for nobody before it is. */
  | 'ENGINE_REMOVAL_FAILED'
  | 'ENGINE_CRASHED'
  | 'ENGINE_START_TIMEOUT';

/** Thrown by `prepare` when the engine can't be put in place; its code is the failed state's. */
export class EngineUnavailableError extends Error {
  constructor(readonly code: EngineFailure, message: string) {
    super(message);
  }
}

/** The engine to run: its root, and whether it is a verified package (bytecode inside) or a tree for development. */
export interface PreparedEngine {
  root: string;
  packaged: boolean;
  /** The interpreter, when it isn't the package's own bin/python3.11: a source tree's venv (unpackaged apps only). */
  python?: string;
}

/** How a process is started: what the sandbox wraps (sandbox.ts). */
export interface SpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

/** Electron's side of the host socket: the gateway and the ports, started for each launch with its token. */
export interface HostSocket {
  start(socketPath: string, token: string): Promise<void>;
  stop(): Promise<void>;
}

/** Electron's powerSaveBlocker, kept to what the supervisor uses. */
export interface PowerSave {
  start(): number;
  stop(id: number): void;
}

export interface SupervisorOptions {
  /** The engine version this app is paired with: health must answer it. */
  version: string;
  userData: string;
  dataDir: string;
  modelsDir: string;
  downloadedModelsDir?: string;
  /** Puts the paired engine in place and checks it, reporting a download's progress; throws EngineUnavailableError. */
  prepare(progress: (received: number, total: number | null) => void): Promise<PreparedEngine>;
  host: HostSocket;
  /** Wraps the launch, for the Seatbelt profile (sandbox.ts). Unwrapped when left out. */
  sandbox?(spec: SpawnSpec, sockets: SocketDir, engine: PreparedEngine): SpawnSpec;
  powerSave: PowerSave;
  log(event: string, fields?: LogFields): void;
  /** Each line the sidecar prints, for engine.log (engineOutput says what of it is kept). */
  output?(stream: 'stdout' | 'stderr', line: string): void;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  /** The resident memory of a process, in bytes; null when it can't be read. */
  rss?(pid: number): Promise<number | null>;
  /** A process's command line, or null when there is no such process. */
  commandOf?(pid: number): Promise<string | null>;
  kill?(pid: number, signal: NodeJS.Signals): void;
  timers?: Timers;
  now?: () => number;
  startTimeoutMs?: number;
  pollMs?: number;
  healthEveryMs?: number;
  healthTimeoutMs?: number;
  watchdogEveryMs?: number;
  memoryLimitBytes?: number;
  backoffMs?: readonly number[];
  maxRestarts?: number;
  restartWindowMs?: number;
  quitGraceMs?: number;
  /** Whether the Mac is online now; a download that failed is tried again only then. Online when left out. */
  online?(): boolean;
  /** The "Send crash reports" setting, read at each launch. Off when left out. */
  crashReports?(): boolean;
  /** The sidecar ended without being asked to (a crash, a kill), with its code or signal. */
  onCrash?(code: number | null, signal: NodeJS.Signals | null): void;
  /** The waits between tries of a download that failed. */
  downloadRetryMs?: readonly number[];
}

/** The restarts' waits: 1 s, 5 s, then 30 s. */
export const BACKOFF_MS = [1_000, 5_000, 30_000] as const;
/** At most five restarts in ten minutes; the sixth crash is `failed`. */
export const MAX_RESTARTS = 5;
export const RESTART_WINDOW_MS = 10 * 60_000;
/** An idle sidecar above this is restarted: ONNX Runtime keeps what an index pass took. */
export const MEMORY_LIMIT_BYTES = 1.2 * 1024 ** 3;
/** The first launch after an install also waits for macOS to scan every new binary in the package (~25 s measured). */
export const START_TIMEOUT_MS = 120_000;
/** Starts in a row that time out before it is `failed`: the timeout alone spaces them too far apart for the restart window. */
export const MAX_START_TIMEOUTS = 2;
export const QUIT_GRACE_MS = 5_000;
/** A failed engine download is tried again after 30 s, 1, 2, then every 5 minutes, while online. */
export const DOWNLOAD_RETRY_MS = [30_000, 60_000, 120_000, 300_000] as const;
/** The failures a Retry can mend; a version or schema the app can't run needs an update instead. */
const RETRYABLE: ReadonlySet<EngineFailure> = new Set<EngineFailure>(['ENGINE_MISSING', 'ENGINE_CORRUPT', 'ENGINE_DOWNLOAD_FAILED', 'ENGINE_CRASHED', 'ENGINE_START_TIMEOUT', 'ENGINE_REMOVAL_FAILED']);
/** Exits after which a restart at once can't help. */
const FINAL_EXITS: Partial<Record<number, EngineFailure>> = {
  [EXIT_CODES.VERSION]: 'ENGINE_VERSION_MISMATCH',
  [EXIT_CODES.SCHEMA_TOO_NEW]: 'ENGINE_SCHEMA_TOO_NEW',
  [EXIT_CODES.REMOVAL]: 'ENGINE_REMOVAL_FAILED',
};
const EARLIER_FINAL_EXITS: Partial<Record<number, EngineFailure>> = {
  [EARLIER_EXIT_CODES.VERSION]: 'ENGINE_VERSION_MISMATCH',
  [EARLIER_EXIT_CODES.SCHEMA_TOO_NEW]: 'ENGINE_SCHEMA_TOO_NEW',
};
/** How long the rest of what a sidecar printed is waited for once it ended. */
const LAST_WORDS_MS = 1_000;
const HEALTH_FAILURES_TO_RESTART = 3;
const PID_FILE = 'sidecar.pid';

function psField(field: 'rss' | 'command', pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-o', `${field}=`, '-p', String(pid)], { timeout: 5_000 }, (error, stdout) => {
      const text = String(stdout ?? '').trim();
      resolve(error || !text ? null : text);
    });
  });
}

/** The interpreter the sidecar runs on: the package's own, or a source tree's venv. */
function interpreter(engine: PreparedEngine): string {
  return engine.python ?? path.join(engine.root, PYTHON);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts the engine sidecar at app launch and keeps it running (UA-605): the paired package put in
 * place, a fresh token and socket folder per launch, the host socket up before the sidecar, the
 * launch line on stdin, then health until it answers the paired version. A crash restarts it after
 * 1 s, 5 s, then 30 s, at most five times in ten minutes, then `failed`, as after two starts in a
 * row that time out; a version mismatch is `failed` at once, never used. While ready, health is read every few seconds and an idle sidecar
 * above ~1.2 GB is restarted. A sidecar a crashed app left behind is killed before the next starts.
 * Quit is SIGTERM, five seconds, then SIGKILL. While a run is live the Mac is kept from idle sleep.
 */
export class EngineSupervisor {
  private current: EngineState = { kind: 'starting' };
  private readonly listeners: ((state: EngineState) => void)[] = [];
  private child: ChildProcess | null = null;
  private sockets: SocketDir | null = null;
  private launchToken: string | null = null;
  private engine: PreparedEngine | null = null;
  private restarts: number[] = [];
  /** Launches in a row that never got ready, and how many of the last ones timed out. */
  private unready = 0;
  private startTimeouts = 0;
  private stopping = false;
  private plannedRestart = false;
  private healthFailures = 0;
  private lastHealth: EngineHealth | null = null;
  private runLive = false;
  /** Calls the sidecar makes for Electron outside any run of its own: a coding run's connector call (UA-964). */
  private callsLive = 0;
  private parked = false;
  private parking: Promise<void> | null = null;
  private wakingFromSleep = false;
  private blocker: number | null = null;
  private healthTimer: unknown = null;
  private watchdogTimer: unknown = null;
  private relaunchTimer: unknown = null;
  private startTimer: unknown = null;
  private retryTimer: unknown = null;
  private retryAttempt = 0;
  private generation = 0;
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly spawnImpl: NonNullable<SupervisorOptions['spawn']>;
  private readonly killImpl: NonNullable<SupervisorOptions['kill']>;

  constructor(private readonly options: SupervisorOptions) {
    this.timers = options.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) };
    this.now = options.now ?? Date.now;
    this.spawnImpl = options.spawn ?? nodeSpawn;
    this.killImpl = options.kill ?? ((pid, signal) => process.kill(pid, signal));
  }

  get state(): EngineState {
    return this.current;
  }

  onState(listener: (state: EngineState) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  /** Hears each time the sidecar comes up, not what else is said of a ready one. */
  onReady(listener: () => void): () => void {
    let kind = this.current.kind;
    return this.onState((state) => {
      const before = kind;
      kind = state.kind;
      if (kind === 'ready' && before !== 'ready') listener();
    });
  }

  /** The current launch's token and socket, for the log's scrub list and the facade's relay; null between launches. */
  get token(): string | null {
    return this.launchToken;
  }

  get apiSocket(): string | null {
    return this.sockets?.api ?? null;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  /** The tree the sidecar runs from now; null when none runs. */
  get runningRoot(): string | null {
    return this.child ? this.engine?.root ?? null : null;
  }

  /** How long a caller should wait before asking again while the sidecar isn't ready; null when it is ready or can't be. */
  retryAfterMs(): number | null {
    switch (this.current.kind) {
      case 'installing':
        return 2_000;
      case 'starting':
        return 1_000;
      case 'degraded':
        return this.backoff();
      default:
        return null;
    }
  }

  /** An authenticated request to the sidecar's api socket; refused while there is no launch. */
  async request(request: EngineRequest): Promise<EngineReply> {
    const { sockets, launchToken } = this;
    if (!sockets || !launchToken) throw new Error('The engine is not running.');
    return engineRequest(sockets.api, launchToken, request);
  }

  /** An authenticated request to the api socket whose answer is handed over as it comes; throws while there is no launch. */
  open(request: EngineRequest, onResponse: (res: http.IncomingMessage) => void): http.ClientRequest {
    const { sockets, launchToken } = this;
    if (!sockets || !launchToken) throw new Error('The engine is not running.');
    return openRequest(sockets.api, launchToken, request, onResponse);
  }

  /** True once the sidecar is ready, within `ms`; false at once while it installs or once it failed or is off. */
  whenReady(ms: number): Promise<boolean> {
    const waitable = (state: EngineState) => state.kind === 'starting' || state.kind === 'degraded';
    if (this.current.kind === 'ready') return Promise.resolve(true);
    if (!waitable(this.current) || ms <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const finish = (ready: boolean) => {
        if (done) return;
        done = true;
        this.timers.clearTimeout(timer);
        unsubscribe();
        resolve(ready);
      };
      const unsubscribe = this.onState((state) => {
        if (state.kind === 'ready') finish(true);
        else if (!waitable(state)) finish(false);
      });
      const timer = this.timers.setTimeout(() => finish(false), ms);
    });
  }

  async start(): Promise<void> {
    this.stopping = false;
    this.set({ kind: 'installing', received: 0, total: null });
    await this.killOrphan();
    const swept = sweepSocketDirs(this.options.userData);
    if (swept) this.options.log('engine socket folders swept', { folders: swept });
    await this.launch();
  }

  /** Whether the failed state is one a Retry can mend (a download, a corrupt package, crashes), not a version the app can't run. */
  canRetry(): boolean {
    return this.current.kind === 'failed' && RETRYABLE.has(this.current.code);
  }

  /** Starts again from `failed`: the page's Retry, the network coming back, a wake. Nothing in any other state. */
  async retry(): Promise<void> {
    if (!this.canRetry() || this.stopping) return;
    if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.restarts = [];
    this.unready = this.startTimeouts = 0;
    this.options.log('engine retry');
    await this.start();
  }

  /**
   * The package put in place and checked, before every launch, a restart's too (I-9 rule 16). A
   * failure is `failed`; a download that failed is tried again later while online.
   */
  private async prepareEngine(): Promise<PreparedEngine | null> {
    try {
      return await this.options.prepare((received, total) => {
        if (this.current.kind === 'installing') this.set({ kind: 'installing', received, total }, true);
      });
    } catch (error) {
      const code = error instanceof EngineUnavailableError ? error.code : 'ENGINE_MISSING';
      this.options.log('engine unavailable', { code, error: describeError(error) });
      this.set({ kind: 'failed', code });
      if (code === 'ENGINE_DOWNLOAD_FAILED') this.scheduleRetry();
      return null;
    }
  }

  private scheduleRetry(): void {
    if (this.stopping) return;
    const waits = this.options.downloadRetryMs ?? DOWNLOAD_RETRY_MS;
    const wait = waits[Math.min(this.retryAttempt, waits.length - 1)];
    this.retryAttempt += 1;
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      if (this.stopping || !this.canRetry()) return;
      if (this.options.online && !this.options.online()) {
        this.scheduleRetry();
        return;
      }
      void this.retry();
    }, wait);
  }

  /** The sidecar's run started or ended (`POST /host/run-active`): idle sleep is blocked while one is live. */
  runActive(active: boolean): void {
    if (active === this.runLive) return;
    this.runLive = active;
    if (active && this.blocker === null) this.blocker = this.options.powerSave.start();
    if (!active && this.blocker !== null) {
      this.options.powerSave.stop(this.blocker);
      this.blocker = null;
    }
    this.options.log('engine run', { active });
  }

  /** A call that isn't one of the sidecar's runs began: the idle watchdog leaves the sidecar alone until the function returned is called. */
  callStarted(): () => void {
    this.callsLive++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.callsLive--;
    };
  }

  get runIsActive(): boolean {
    return this.runLive;
  }

  /**
   * The Mac is going to sleep (powerMonitor `suspend`, I-9 rule 24). With a run live, the sidecar is
   * stopped, so its runs are parked at their last checkpoint: on wake they are recovered from their
   * DBOS steps and LangGraph checkpoints, and the page's reattach picks the reply up, instead of the
   * turn failing on a vendor connection that died while the Mac slept. Nothing changes without a
   * live run. True when it parked.
   */
  async sleep(): Promise<boolean> {
    if (!this.runLive || !this.child || this.stopping || this.parking) return false;
    this.options.log('engine parked for sleep');
    // At once: macOS freezes the app moments after `suspend`, and the run must stop at a checkpoint, not mid-shutdown.
    this.parking = this.stop(true).then(() => {
      this.parked = true;
      this.set({ kind: 'starting' });
    });
    await this.parking;
    return true;
  }

  /** The Mac woke (powerMonitor `resume`): a parked sidecar starts again and recovers its runs; a failed one is retried. */
  async wake(): Promise<void> {
    if (this.parking) await this.parking;
    this.parking = null;
    if (!this.parked) return this.retry();
    this.parked = false;
    this.wakingFromSleep = true;
    this.options.log('engine woke');
    await this.start();
  }

  get isParked(): boolean {
    return this.parked;
  }

  /**
   * Ends the sidecar for good: SIGTERM, then SIGKILL after the grace; the host socket and the socket
   * folder go. `now` skips the grace (a SIGKILL is safe: runs recover from their checkpoints).
   */
  async stop(now = false): Promise<void> {
    this.stopping = true;
    this.clearTimers();
    if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      this.signal(child, now ? 'SIGKILL' : 'SIGTERM');
      const killed = await Promise.race([exited.then(() => false), new Promise<boolean>((resolve) => this.timers.setTimeout(() => resolve(true), this.options.quitGraceMs ?? QUIT_GRACE_MS))]);
      if (killed) {
        this.options.log('engine did not stop: killed');
        this.signal(child, 'SIGKILL');
        await exited;
      }
    }
    await this.teardown();
    this.runActive(false);
    fs.rmSync(path.join(engineHome(this.options.userData), PID_FILE), { force: true });
  }

  /** Restarts the sidecar now, as the memory watchdog does; not counted as a crash. */
  restart(reason: string): void {
    const child = this.child;
    if (!child || this.stopping) return;
    this.options.log('engine restart', { reason });
    this.plannedRestart = true;
    this.signal(child, 'SIGTERM');
    const generation = this.generation;
    this.timers.setTimeout(() => {
      if (this.generation === generation && this.child === child) this.signal(child, 'SIGKILL');
    }, this.options.quitGraceMs ?? QUIT_GRACE_MS);
  }

  private set(state: EngineState, quiet = false): void {
    const changed = JSON.stringify(state) !== JSON.stringify(this.current);
    this.current = state;
    if (!changed) return;
    if (!quiet) {
      const { kind, ...rest } = state;
      this.options.log('engine', { state: kind, ...(rest as LogFields) });
    }
    for (const listener of [...this.listeners]) listener(state);
  }

  private signal(child: ChildProcess, signal: NodeJS.Signals): void {
    if (child.pid === undefined) return;
    try {
      this.killImpl(child.pid, signal);
    } catch {
      // Already gone.
    }
  }

  private pidFile(): string {
    return path.join(engineHome(this.options.userData), PID_FILE);
  }

  /** The pid file, in the engine's home, which a launch whose sockets went to the temporary folder (a long profile path) never made. */
  private writePidFile(record: { pid: number; python: string; command?: string }): void {
    fs.mkdirSync(engineHome(this.options.userData), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.pidFile(), JSON.stringify(record), { mode: 0o600 });
  }

  /**
   * The sidecar a crashed app left running, killed: the pid file names it, and it is killed only
   * while that pid still runs our interpreter with the host module, never a process that reused it.
   */
  private async killOrphan(): Promise<void> {
    let recorded: { pid?: unknown; python?: unknown; command?: unknown };
    try {
      recorded = JSON.parse(fs.readFileSync(this.pidFile(), 'utf8')) as { pid?: unknown; python?: unknown; command?: unknown };
    } catch {
      return;
    }
    const pid = typeof recorded.pid === 'number' ? recorded.pid : null;
    const python = typeof recorded.python === 'string' ? recorded.python : null;
    const seen = typeof recorded.command === 'string' ? recorded.command : null;
    fs.rmSync(this.pidFile(), { force: true });
    if (!pid || !python || pid === process.pid) return;
    const command = await (this.options.commandOf ?? ((p: number) => psField('command', p)))(pid);
    // A venv's interpreter can re-exec into another binary (a framework build's Python.app), so the command seen once it ran counts too.
    if (!command || !command.includes(HOST_MODULE) || (!command.includes(python) && command !== seen)) return;
    this.options.log('engine orphan killed', { pid });
    try {
      this.killImpl(pid, 'SIGKILL');
    } catch {
      return;
    }
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise<void>((resolve) => this.timers.setTimeout(resolve, 20));
  }

  private spec(engine: PreparedEngine, sockets: SocketDir): SpawnSpec {
    const tmp = path.join(this.options.dataDir, 'tmp');
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const env: Record<string, string> = {
      HOME: process.env.HOME ?? '',
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      LANG: 'en_US.UTF-8',
      TMPDIR: tmp,
      LITELLM_LOCAL_MODEL_COST_MAP: 'True',
      PYTHONNOUSERSITE: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      // A packaged engine carries its bytecode beside the sources, checked with the rest of the tree,
      // and CPython reads none of it once a cache prefix is set; a development tree gets the prefix.
      ...(!engine.packaged && { PYTHONPYCACHEPREFIX: path.join(this.options.dataDir, 'pycache') }),
    };
    const spec: SpawnSpec = { command: interpreter(engine), args: ['-m', HOST_MODULE], cwd: engine.root, env };
    return this.options.sandbox ? this.options.sandbox(spec, sockets, engine) : spec;
  }

  private async launch(): Promise<void> {
    if (this.stopping) return;
    const generation = ++this.generation;
    const engine = await this.prepareEngine();
    if (!engine || this.stopping || this.generation !== generation) return;
    this.engine = engine;
    this.healthFailures = 0;
    this.lastHealth = null;
    this.restartFailed = null;
    this.plannedRestart = false;
    const token = newToken();
    let sockets: SocketDir;
    try {
      sockets = newSocketDir(this.options.userData);
      await this.options.host.start(sockets.host, token);
    } catch (error) {
      this.options.log('engine host socket failed', { error: describeError(error) });
      this.crashed(generation, 'ENGINE_CRASHED');
      return;
    }
    // A stop while the host socket came up: nothing is spawned after it.
    if (this.stopping || this.generation !== generation) {
      await this.options.host.stop().catch(() => undefined);
      fs.rmSync(sockets.dir, { recursive: true, force: true });
      return;
    }
    this.sockets = sockets;
    this.launchToken = token;
    const spec = this.spec(engine, sockets);
    const child = this.spawnImpl(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    let said = false;
    this.pipeOutput(child, () => { said = true; });
    let ended = false;
    const end = (code: number | null, signal: NodeJS.Signals | null) => {
      if (ended) return;
      ended = true;
      this.exited(generation, child, code, signal, said);
    };
    child.once('exit', (code, signal) => {
      if (code === null || !EARLIER_FINAL_EXITS[code]) return end(code, signal);
      child.once('close', () => end(code, signal));
      this.timers.setTimeout(() => end(code, signal), LAST_WORDS_MS);
    });
    // A spawn that fails (ENOENT, EAGAIN, EMFILE) emits an error and no exit: it is a crash of this launch.
    child.once('error', (error) => {
      this.options.log('engine spawn failed', { error: describeError(error) });
      if (child.pid === undefined) end(null, null);
    });
    if (child.pid) this.writePidFile({ pid: child.pid, python: interpreter(engine) });
    const launch: LaunchMessage = {
      token,
      apiSocket: sockets.api,
      hostSocket: sockets.host,
      dataDir: this.options.dataDir,
      modelsDir: this.options.modelsDir,
      ...(this.options.downloadedModelsDir && { downloadedModelsDir: this.options.downloadedModelsDir }),
      engineVersion: this.options.version,
      crashReports: this.options.crashReports?.() ?? false,
      ...(this.wakingFromSleep && { wokeFromSleep: true }),
    };
    this.wakingFromSleep = false;
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(`${JSON.stringify(launch)}\n`);
    this.options.log('engine launched', { pid: child.pid ?? null, packaged: engine.packaged });
    if (this.current.kind !== 'degraded') this.set({ kind: 'starting' });
    this.startTimer = this.timers.setTimeout(() => {
      if (this.generation !== generation || this.current.kind === 'ready') return;
      this.options.log('engine start timed out');
      this.restartFailed = 'ENGINE_START_TIMEOUT';
      this.signal(child, 'SIGKILL');
    }, this.options.startTimeoutMs ?? START_TIMEOUT_MS);
    void this.pollUntilReady(generation);
  }

  /** Why this launch ended, when it wasn't a crash of its own: a start that timed out. */
  private restartFailed: EngineFailure | null = null;

  private pipeOutput(child: ChildProcess, lastWords: () => void): void {
    const output = (stream: 'stdout' | 'stderr', line: string) => {
      if (stream === 'stderr' && isLastWords(line)) lastWords();
      this.options.output?.(stream, line);
    };
    for (const stream of ['stdout', 'stderr'] as const) {
      let pending = '';
      child[stream]?.setEncoding('utf8');
      child[stream]?.on('data', (chunk: string) => {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) if (line.trim()) output(stream, line.slice(0, 2_000));
        if (pending.length > 8_000) {
          output(stream, pending.slice(0, 2_000));
          pending = '';
        }
      });
    }
  }

  private async health(): Promise<{ health: EngineHealth | null; status: number }> {
    try {
      const reply = await this.request({ method: 'GET', path: '/engine/health', timeoutMs: this.options.healthTimeoutMs ?? 5_000 });
      let body: unknown = null;
      try {
        body = JSON.parse(reply.body.toString('utf8'));
      } catch {
        body = null;
      }
      return { health: reply.status === 200 ? parseHealth(body) : null, status: reply.status };
    } catch {
      return { health: null, status: 0 };
    }
  }

  private async pollUntilReady(generation: number): Promise<void> {
    const pollMs = this.options.pollMs ?? 200;
    while (this.generation === generation && !this.stopping && this.child && this.current.kind !== 'ready') {
      const { health } = await this.health();
      if (this.generation !== generation || this.stopping) return;
      if (health) {
        if (health.version !== this.options.version) {
          this.options.log('engine version mismatch', { expected: this.options.version, found: health.version });
          this.failNow('ENGINE_VERSION_MISMATCH');
          return;
        }
        if (health.ready) {
          this.ready(generation, health);
          return;
        }
      }
      await new Promise<void>((resolve) => this.timers.setTimeout(resolve, pollMs));
    }
  }

  /** The pid file gains the command the sidecar runs as, read once it answers: what an orphan check compares. */
  private async recordCommand(child: ChildProcess, python: string): Promise<void> {
    if (!child.pid) return;
    const command = await (this.options.commandOf ?? ((p: number) => psField('command', p)))(child.pid);
    if (!command || this.child !== child) return;
    this.writePidFile({ pid: child.pid, python, command });
  }

  private ready(generation: number, health: EngineHealth): void {
    if (this.child && this.engine) void this.recordCommand(this.child, interpreter(this.engine)).catch(() => undefined);
    if (this.startTimer !== null) this.timers.clearTimeout(this.startTimer);
    this.startTimer = null;
    this.lastHealth = health;
    this.unready = this.startTimeouts = 0;
    this.retryAttempt = 0;
    this.setReady(health);
    this.scheduleHealth(generation);
    this.scheduleWatchdog(generation);
  }

  private setReady({ version, removalOpen }: EngineHealth): void {
    this.set({ kind: 'ready', version, ...(removalOpen && { removalOpen: true }) });
  }

  private scheduleHealth(generation: number): void {
    this.healthTimer = this.timers.setTimeout(() => void this.checkHealth(generation), this.options.healthEveryMs ?? 10_000);
  }

  private async checkHealth(generation: number): Promise<void> {
    if (this.generation !== generation || this.stopping) return;
    const { health } = await this.health();
    if (this.generation !== generation || this.stopping) return;
    if (health && health.version !== this.options.version) {
      this.options.log('engine version mismatch', { expected: this.options.version, found: health.version });
      this.failNow('ENGINE_VERSION_MISMATCH');
      return;
    }
    if (health) {
      this.healthFailures = 0;
      this.lastHealth = health;
      if (this.current.kind === 'ready') this.setReady(health);
    } else if (++this.healthFailures >= HEALTH_FAILURES_TO_RESTART && this.child) {
      this.options.log('engine unhealthy: killed', { failures: this.healthFailures });
      this.signal(this.child, 'SIGKILL');
      return;
    }
    this.scheduleHealth(generation);
  }

  private scheduleWatchdog(generation: number): void {
    this.watchdogTimer = this.timers.setTimeout(() => void this.watch(generation), this.options.watchdogEveryMs ?? 30_000);
  }

  /** The idle memory watchdog: no run live, none pending, and above the limit: a fresh sidecar gives the memory back. */
  private async watch(generation: number): Promise<void> {
    if (this.generation !== generation || this.stopping || !this.child?.pid) return;
    const rss = await (this.options.rss ?? (async (pid: number) => {
      const kb = Number(await psField('rss', pid));
      return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
    }))(this.child.pid);
    if (this.generation !== generation || this.stopping) return;
    const limit = this.options.memoryLimitBytes ?? MEMORY_LIMIT_BYTES;
    const idle = !this.runLive && this.callsLive === 0 && (this.lastHealth?.pendingRuns ?? 0) === 0;
    if (rss !== null && rss > limit && idle) {
      this.options.log('engine memory above the limit', { rssMb: Math.round(rss / 1048576), limitMb: Math.round(limit / 1048576) });
      this.restart('memory');
      return;
    }
    this.scheduleWatchdog(generation);
  }

  private clearTimers(): void {
    for (const timer of [this.healthTimer, this.watchdogTimer, this.relaunchTimer, this.startTimer]) if (timer !== null) this.timers.clearTimeout(timer);
    this.healthTimer = this.watchdogTimer = this.relaunchTimer = this.startTimer = null;
  }

  private async teardown(): Promise<void> {
    this.child = null;
    this.launchToken = null;
    const sockets = this.sockets;
    this.sockets = null;
    await this.options.host.stop().catch(() => undefined);
    if (sockets) fs.rmSync(sockets.dir, { recursive: true, force: true });
  }

  /** The sidecar can't be used: it is ended and not restarted. */
  private failNow(code: EngineFailure): void {
    this.generation += 1;
    this.clearTimers();
    const child = this.child;
    if (child) this.signal(child, 'SIGKILL');
    void this.teardown();
    this.runActive(false);
    this.set({ kind: 'failed', code });
  }

  private exited(generation: number, child: ChildProcess, code: number | null, signal: NodeJS.Signals | null, said: boolean): void {
    if (this.generation !== generation || this.child !== child) return;
    this.options.log('engine exited', { code, signal });
    this.clearTimers();
    if (this.stopping) return;
    const final = code === null ? undefined : FINAL_EXITS[code] ?? (said ? EARLIER_FINAL_EXITS[code] : undefined);
    if (final) {
      this.failNow(final);
      return;
    }
    const planned = this.plannedRestart;
    const failure = this.restartFailed ?? 'ENGINE_CRASHED';
    if (!planned) this.options.onCrash?.(code, signal);
    void this.teardown().then(() => {
      this.runActive(false);
      if (this.stopping || this.generation !== generation) return;
      if (planned) {
        void this.launch();
        return;
      }
      this.crashed(generation, failure);
    });
  }

  private backoff(): number {
    const backoff = this.options.backoffMs ?? BACKOFF_MS;
    return backoff[Math.min(Math.max(this.restarts.length - 1, 0), backoff.length - 1)];
  }

  /**
   * A crash: restarted after the backoff, unless the window's restarts are used up. Launches that
   * never got ready count however far apart they are, so one that hangs or dies slowly ends in
   * `failed` too, with its Retry.
   */
  private crashed(generation: number, failure: EngineFailure): void {
    const now = this.now();
    const window = this.options.restartWindowMs ?? RESTART_WINDOW_MS;
    this.restarts = [...this.restarts.filter((at) => now - at < window), now];
    if (this.lastHealth === null) this.unready += 1;
    this.startTimeouts = failure === 'ENGINE_START_TIMEOUT' ? this.startTimeouts + 1 : 0;
    const allowed = this.options.maxRestarts ?? MAX_RESTARTS;
    if (this.restarts.length > allowed || this.unready > allowed || this.startTimeouts >= MAX_START_TIMEOUTS) {
      this.options.log('engine gave up', { restarts: Math.max(this.restarts.length, this.unready) - 1 });
      this.set({ kind: 'failed', code: failure });
      return;
    }
    const wait = this.backoff();
    this.set({ kind: 'degraded', restarts: this.restarts.length });
    this.options.log('engine restarting', { inMs: wait, restarts: this.restarts.length });
    this.relaunchTimer = this.timers.setTimeout(() => {
      this.relaunchTimer = null;
      if (this.generation === generation && !this.stopping) void this.launch();
    }, wait);
  }
}
