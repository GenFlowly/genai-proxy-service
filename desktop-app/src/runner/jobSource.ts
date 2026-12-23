import type { ApiReply } from './api';
import { Unreachable } from './api';
import { isJob, Job, JobOrigin } from './job';
import { POLL_BACKOFF_MS } from './jobLoop';
import type { JobApi, LocalJobApi } from './localJobApi';
import type { LogFields } from './log';

export interface JobSourceOptions {
  /** The server's calls, made with the window's token. */
  server: JobApi;
  /** Whether the server can be asked at all: a token exists. Without one the server is never polled. */
  hasServer: () => boolean;
  local: LocalJobApi;
  log?: (event: string, fields?: LogFields) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Waits between server polls after the server couldn't be reached or answered with an error. */
  backoffMs?: readonly number[];
}

/**
 * The job loop's one source over two queues (UA-452, design rule 14): our server's, when signed
 * in, and the Mac's own. `nextJob` waits on both and hands out whichever has a job first, one at
 * a time; a server job claimed while a local one was handed out is parked for the next call.
 * Every later call for a job goes to the source it came from, by the `source` mark on the job.
 * The server's troubles stay here: a poll it fails is retried on its own backoff, and a local job
 * never waits on it.
 */
export class JobSource implements JobApi {
  private readonly origins = new Map<string, JobOrigin>();
  private parked: Job | null = null;
  private serverPoll: Promise<void> | null = null;
  private serverRetryAt = 0;
  private serverAttempt = 0;
  private current: JobOrigin | null = null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (event: string, fields?: LogFields) => void;
  private readonly backoffMs: readonly number[];

  constructor(private readonly options: JobSourceOptions) {
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.log = options.log ?? (() => undefined);
    this.backoffMs = options.backoffMs ?? POLL_BACKOFF_MS;
  }

  /** Where a job came from, or null for one this source never handed out. */
  originOf(jobId: string): JobOrigin | null {
    return this.origins.get(jobId) ?? null;
  }

  /**
   * The job the heartbeat names as held (Runner.holding): the running job when it is the server's,
   * else a server job parked here. A local job is unknown to the server, so it is never named.
   */
  holding(running: string | null): string | null {
    if (running && this.origins.get(running) === 'server') return running;
    return this.parked?.jobId ?? null;
  }

  async nextJob(runnerId: string, waitSec: number): Promise<ApiReply> {
    const parked = this.takeParked();
    if (parked) return parked;
    const abort = new AbortController();
    const local = this.options.local.nextJob(runnerId, waitSec, abort.signal);
    const server = this.pollServer(runnerId, waitSec);
    const first = await Promise.race([local.then(() => 'local' as const), ...(server ? [server.then(() => 'server' as const)] : [])]);
    if (first === 'server') abort.abort();
    const reply = await local;
    if (reply.status === 200 && isJob(reply.body)) return this.handOut(reply, 'local');
    return this.takeParked() ?? { status: 204, body: null };
  }

  startJob(runnerId: string, jobId: string, start: object): Promise<ApiReply> {
    return this.route(jobId).startJob(runnerId, jobId, start);
  }

  sendEvents(runnerId: string, jobId: string, events: object[]): Promise<ApiReply> {
    return this.route(jobId).sendEvents(runnerId, jobId, events);
  }

  finish(runnerId: string, jobId: string, result: object): Promise<ApiReply> {
    return this.route(jobId).finish(runnerId, jobId, result);
  }

  fail(runnerId: string, jobId: string, code: string, params: Record<string, string>): Promise<ApiReply> {
    return this.route(jobId).fail(runnerId, jobId, code, params);
  }

  /** A preference saved from the run dialog belongs with the job that asked: the current job's source. */
  savePreference(scope: 'chat' | 'project' | 'agent', id: string, level: string, mcpServers?: { kind: string; id: string }[]): Promise<ApiReply> {
    return this.api(this.current ?? (this.options.hasServer() ? 'server' : 'local')).savePreference(scope, id, level, mcpServers);
  }

  askQuestion(runnerId: string, jobId: string, request: object): Promise<ApiReply> {
    return this.route(jobId).askQuestion(runnerId, jobId, request);
  }

  questionAnswer(runnerId: string, jobId: string, questionId: string, waitSec: number): Promise<ApiReply> {
    return this.route(jobId).questionAnswer(runnerId, jobId, questionId, waitSec);
  }

  /**
   * One poll of the server at a time, kept across calls: a poll still open when a local job was
   * handed out parks the server job it brings. Null while the server has no token or is in backoff.
   */
  private pollServer(runnerId: string, waitSec: number): Promise<void> | null {
    if (this.serverPoll) return this.serverPoll;
    if (!this.options.hasServer() || Date.now() < this.serverRetryAt) return null;
    this.serverPoll = this.options.server.nextJob(runnerId, waitSec).then(
      (reply) => {
        if (reply.status === 200 && isJob(reply.body)) {
          this.parked = reply.body;
          this.serverAttempt = 0;
        } else if (reply.status === 204) {
          this.serverAttempt = 0;
        } else {
          this.log(`server job poll: ${reply.status}`);
          this.backOff();
        }
      },
      (error: unknown) => {
        if (!(error instanceof Unreachable)) this.log('server job poll error', { message: String((error as Error).message) });
        this.backOff();
      },
    ).finally(() => {
      this.serverPoll = null;
    });
    return this.serverPoll;
  }

  private backOff(): void {
    const wait = this.backoffMs[Math.min(this.serverAttempt++, this.backoffMs.length - 1)];
    this.serverRetryAt = Date.now() + wait;
  }

  private takeParked(): ApiReply | null {
    if (!this.parked) return null;
    const job = this.parked;
    this.parked = null;
    return this.handOut({ status: 200, body: job }, 'server');
  }

  private handOut(reply: ApiReply, origin: JobOrigin): ApiReply {
    const job = reply.body as Job;
    job.source = origin;
    this.origins.set(job.jobId, origin);
    this.current = origin;
    return reply;
  }

  /** The source for a job: the one that handed it out; a job from an earlier session is the Mac's when the store knows it, else the server's. */
  private route(jobId: string): JobApi {
    const origin = this.origins.get(jobId) ?? (this.options.local.knows(jobId) ? 'local' : 'server');
    return this.api(origin);
  }

  private api(origin: JobOrigin): JobApi {
    return origin === 'local' ? this.options.local : this.options.server;
  }
}
