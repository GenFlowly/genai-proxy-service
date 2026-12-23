import { AdapterInfo, ApiReply, RunnerApi, Unreachable, UpdateRequiredError } from './api';
import { LogFields } from './log';

export const HEARTBEAT_MS = 15_000;
/** While a job runs: a Stop reaches the runner on a heartbeat, so it ends the CLI within about 2 s. */
export const JOB_HEARTBEAT_MS = 1_000;
/** Waits between attempts after the server can't be reached. */
export const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000];
/** While the server refuses this version: it asks again once an hour, in case the minimum was lowered. */
export const UPDATE_RECHECK_MS = 60 * 60 * 1000;

export type RunnerState =
  | { kind: 'signed-out' }
  | { kind: 'connecting' }
  | { kind: 'connected' }
  | { kind: 'offline'; retryInMs: number }
  | { kind: 'running'; step: string; agent: string }
  | { kind: 'update-required'; minimumVersion: string };

/** The menu bar's line for each state. */
export function stateLabel(state: RunnerState): string {
  switch (state.kind) {
    case 'signed-out':
      return 'Signed out: sign in to run coding steps';
    case 'connecting':
      return 'Connecting…';
    case 'connected':
      return 'Connected: ready for coding steps';
    case 'offline':
      return "Offline: can't reach Unbiase AI, retrying";
    case 'running':
      return `Running "${state.step}" in ${state.agent}`;
    case 'update-required':
      return 'Update required';
  }
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RunnerOptions {
  api: Pick<RunnerApi, 'register' | 'heartbeat'>;
  runnerId: string;
  deviceName: string;
  appVersion: string;
  adapters: () => Promise<AdapterInfo[]>;
  log: (event: string, fields?: LogFields) => void;
  heartbeatMs?: number;
  jobHeartbeatMs?: number;
  /** The server stopped these jobs. */
  onStopJobs?: (jobIds: string[]) => void;
  /** The job this app holds now, or null: the server queues again a job it handed out that never arrived. */
  holding?: () => string | null;
  updateRecheckMs?: number;
  timers?: Timers;
}

/**
 * The runner's connection: it registers once signed in, sends a heartbeat every 15 s, and after
 * the server can't be reached retries with backoff (1, 2, 4… up to 60 s) without a restart. Our
 * API's 401 signs it out; a heartbeat the server doesn't know registers again. The server's 426
 * for this version stops it, still signed in, until an hourly try is taken again.
 */
export class Runner {
  private current: RunnerState = { kind: 'signed-out' };
  private timer: unknown = null;
  private attempt = 0;
  private generation = 0;
  private readonly listeners: ((state: RunnerState) => void)[] = [];
  private readonly timers: Timers;
  private job: { step: string; agent: string } | null = null;

  constructor(private readonly options: RunnerOptions) {
    this.timers = options.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) };
  }

  get state(): RunnerState {
    return this.current;
  }

  onState(listener: (state: RunnerState) => void): void {
    this.listeners.push(listener);
  }

  /** The window is signed in: connect, unless already connected, or this version is refused. */
  signIn(): void {
    if (['connected', 'connecting', 'running', 'update-required'].includes(this.current.kind)) return;
    this.attempt = 0;
    void this.connect();
  }

  /** The account is gone: the connection ends and nothing more is sent. Already signed out, nothing happens. */
  signOut(): void {
    if (this.current.kind === 'signed-out') return;
    this.cancel();
    this.generation++;
    this.set({ kind: 'signed-out' });
    this.options.log('signed out');
  }

  /** A job started (its step and coding agent) or ended (null): heartbeats come every second while it runs. */
  setJob(job: { step: string; agent: string } | null): void {
    this.job = job;
    if (this.current.kind !== 'connected' && this.current.kind !== 'running') return;
    this.set(this.online());
    // A heartbeat in flight schedules the next one itself; one that is waiting moves to the new pace.
    if (this.timer !== null) {
      const generation = this.generation;
      this.schedule(() => void this.beat(generation), this.interval());
    }
  }

  /**
   * The server refuses this version until it is updated: no heartbeats and no jobs, but the token
   * stays, as this isn't a sign-out. It registers again once an hour, in case the minimum changed.
   */
  updateRequired(minimumVersion: string): void {
    if (this.current.kind === 'update-required' && this.current.minimumVersion === minimumVersion && this.timer !== null) return;
    this.cancel();
    const generation = ++this.generation;
    this.set({ kind: 'update-required', minimumVersion });
    this.options.log('update required', { minimumVersion });
    this.schedule(() => {
      if (generation === this.generation) void this.connect();
    }, this.options.updateRecheckMs ?? UPDATE_RECHECK_MS);
  }

  /** Stops all work, for quitting the app. */
  stop(): void {
    this.cancel();
    this.generation++;
  }

  private async connect(): Promise<void> {
    const generation = ++this.generation;
    this.cancel();
    // The hourly try for a refused version shows nothing until it has an answer.
    if (this.current.kind !== 'update-required') this.set({ kind: 'connecting' });
    const reply = await this.attemptCall(() => this.registerCall(), generation);
    if (!reply || generation !== this.generation) return;
    if (reply.status === 200) {
      this.attempt = 0;
      this.set(this.online());
      this.options.log('connected', { runnerId: this.options.runnerId });
      this.schedule(() => void this.beat(generation), this.interval());
    } else {
      this.failed(reply, generation, 'register');
    }
  }

  private async beat(generation: number): Promise<void> {
    const reply = await this.attemptCall(async () => {
      const adapters = await this.options.adapters();
      const { holding } = this.options;
      return this.options.api.heartbeat(this.options.runnerId, holding ? { adapters, jobId: holding() } : { adapters });
    }, generation);
    if (!reply || generation !== this.generation) return;
    if (reply.status === 200) {
      if (this.current.kind === 'offline') this.set(this.online());
      const stopJobIds = (reply.body as { stopJobIds?: unknown } | null)?.stopJobIds;
      if (Array.isArray(stopJobIds) && stopJobIds.length) this.options.onStopJobs?.(stopJobIds.filter((id): id is string => typeof id === 'string'));
      this.schedule(() => void this.beat(generation), this.interval());
    } else if (reply.status === 404) {
      this.options.log('not registered: registering again');
      void this.connect();
    } else {
      this.failed(reply, generation, 'heartbeat');
    }
  }

  private online(): RunnerState {
    return this.job ? { kind: 'running', ...this.job } : { kind: 'connected' };
  }

  private interval(): number {
    return this.job ? this.options.jobHeartbeatMs ?? JOB_HEARTBEAT_MS : this.options.heartbeatMs ?? HEARTBEAT_MS;
  }

  private async registerCall(): Promise<ApiReply> {
    return this.options.api.register(this.options.runnerId, {
      deviceName: this.options.deviceName,
      appVersion: this.options.appVersion,
      adapters: await this.options.adapters(),
    });
  }

  /** The reply, or null when the server couldn't be reached (then it's offline and retrying). */
  private async attemptCall(call: () => Promise<ApiReply>, generation: number): Promise<ApiReply | null> {
    try {
      return await call();
    } catch (error) {
      if (generation !== this.generation) return null;
      if (error instanceof UpdateRequiredError) {
        this.updateRequired(error.minimumVersion);
        return null;
      }
      if (!(error instanceof Unreachable)) this.options.log('runner error', { message: String((error as Error).message) });
      this.offline(generation);
      return null;
    }
  }

  private failed(reply: ApiReply, generation: number, call: string): void {
    if (reply.status === 401) {
      this.options.log(`${call}: 401`);
      this.signOut();
      return;
    }
    this.options.log(`${call}: ${reply.status}`);
    this.offline(generation);
  }

  private offline(generation: number): void {
    const wait = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt++;
    this.set({ kind: 'offline', retryInMs: wait });
    this.options.log('offline', { retryInMs: wait });
    this.schedule(() => {
      if (generation === this.generation) void this.connect();
    }, wait);
  }

  private schedule(fn: () => void, ms: number): void {
    this.cancel();
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      fn();
    }, ms);
  }

  private cancel(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private set(state: RunnerState): void {
    const changed = JSON.stringify(state) !== JSON.stringify(this.current);
    this.current = state;
    if (changed) for (const listener of this.listeners) listener(state);
  }
}
