import type { HeldConnectors } from '../connectors/held';
import { ItemSource, storeItems } from '../engine/items';
import type { BuildStore, Job as JobRecord, JobQuestion, McpServerRef, Partition } from '../store/buildStore';
import { LOCAL_PARTITION } from '../store/buildStore';
import type { ApiReply, RunnerApi } from './api';
import type { ServerEvent } from './events';
import { Job, JobMcpServer } from './job';
import { describeError } from './log';

/** The eight calls the job loop makes for a job (JobLoopOptions.api). */
export type JobApi = Pick<RunnerApi, 'nextJob' | 'sendEvents' | 'finish' | 'fail' | 'savePreference' | 'startJob' | 'askQuestion' | 'questionAnswer'>;

/** A job's states, the server's words (coding_jobs.py). */
export type JobStatus = 'queued' | 'running' | 'finished' | 'failed' | 'stopped';
const MOVES: Record<string, readonly JobStatus[]> = {
  queued: ['running', 'failed', 'stopped'],
  running: ['finished', 'failed', 'stopped'],
};

/** How long a poll for a question's answer waits at most, as the server's (DesktopRunnerActivity MAX_ANSWER_WAIT_SECONDS). */
export const MAX_ANSWER_WAIT_SEC = 25;
/** How long a poll for the next job waits at most, as the server's. */
export const MAX_NEXT_JOB_WAIT_SEC = 25;
/** A diff is kept in chunks of this many characters (the server keeps 399 KiB items). */
export const DIFF_CHUNK_CHARS = 256 * 1024;

/** The code a job cut off by a quit or a crash ends with (coding_jobs.DISCONNECTED_CODE). */
export const DISCONNECTED_CODE = 'CODING_AGENT_DISCONNECTED';
/** The code a stopped job ends with (coding_jobs.STOPPED_CODE). */
export const STOPPED_CODE = 'CODING_AGENT_STOPPED';

/** A step.coding event the Mac makes, not the CLI, as coding_jobs.phase_event makes them: seq -1 then 0, before the runner's. */
export interface PhaseEvent {
  type: 'phase';
  phase: 'claimed' | 'started';
  seq: -1 | 0;
}

export function phaseEvent(phase: PhaseEvent['phase']): PhaseEvent {
  return { type: 'phase', phase, seq: phase === 'claimed' ? -1 : 0 };
}

/** The result the loop reports on finish (jobLoop.report). */
export interface FinishResult {
  finalAnswer?: string;
  exitStatus?: number | null;
  git?: unknown;
  filesChanged?: { path: string; added: number; removed: number }[];
  diff?: string;
  diffTruncated?: boolean;
  usage?: unknown;
}

/** What the orchestrator hears about a job, in order, as it happens. */
export type JobSignal =
  | { kind: 'phase'; event: PhaseEvent }
  | { kind: 'events'; events: ServerEvent[] }
  | { kind: 'question'; question: JobQuestion }
  | { kind: 'answered'; question: JobQuestion }
  | { kind: 'ended'; status: 'finished'; result: FinishResult }
  | { kind: 'ended'; status: 'failed' | 'stopped'; code: string; params: Record<string, string> };

export type JobListener = (signal: JobSignal) => void;

/** A queued job: the server's shape, with the partition whose store keeps its record. */
export interface QueuedJob {
  partition: Partition;
  job: Job;
}

export interface LocalJobApiOptions {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (event: string, fields?: Record<string, string | number | boolean | null | undefined>) => void;
  /** The connectors this Mac holds (P-UA-41): ticked in the run dialog, they are the run's, called from the app. */
  connectors?: HeldConnectors;
  /** Where the Mac-run servers and the saved levels are (engine/items.ts): the engine's while it runs; the Build store when left out. */
  items?: Pick<ItemSource, 'load' | 'localServer' | 'savePreference'>;
}

/** A reply the server would give, by code. */
function message(status: number, code: string, params: Record<string, string> = {}): ApiReply {
  return { status, body: { error: code, code, params: Object.keys(params).length ? params : null } };
}

const stringParams = (params: Record<string, unknown> | null | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(params ?? {}).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));

interface Waiter<T> {
  resolve: (value: T) => void;
}

/**
 * The job loop's eight calls, answered on the Mac (UA-452, design rule 14): an in-process queue
 * the local orchestrator feeds, and the job's record in the Build store: the job row with the
 * audit record's fields, its events in sequence, its diff in chunks and its questions. Every
 * reply is the shape the server gives, so the loop can't tell the two apart; the orchestrator
 * hears each job's events, phases, questions and end through `subscribe`.
 */
export class LocalJobApi implements JobApi {
  private readonly queue: QueuedJob[] = [];
  private readonly jobWaiters: Waiter<QueuedJob | null>[] = [];
  private readonly partitions = new Map<string, Partition>();
  private readonly lastSeq = new Map<string, number>();
  private readonly listeners = new Map<string, Set<JobListener>>();
  private readonly questionWaiters = new Map<string, Waiter<void>[]>();
  private current: Partition | null = null;
  private asked = 0;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: NonNullable<LocalJobApiOptions['log']>;
  private readonly connectors: HeldConnectors | undefined;
  private readonly items: Pick<ItemSource, 'load' | 'localServer' | 'savePreference'>;

  constructor(private readonly store: BuildStore, options: LocalJobApiOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()));
    this.log = options.log ?? (() => undefined);
    this.connectors = options.connectors;
    this.items = options.items ?? storeItems(store);
  }

  // The orchestrator's side

  /** Puts a job in the queue and records it as queued, with what the step asked for (CodingAuditRepository.recordClaim's fields). */
  enqueue(partition: Partition, job: Job): JobRecord {
    const { settings, preferences } = job;
    const record = this.store.putJob(partition, {
      id: job.jobId,
      status: 'queued',
      runId: job.runId,
      nodeId: job.nodeId,
      prompt: job.prompt,
      agent: settings.agent,
      model: settings.model ?? null,
      workspace: settings.workspace,
      maxLevel: settings.maxLevel ?? null,
      stepName: settings.stepName ?? null,
      agentName: settings.agentName ?? null,
      timeLimitMinutes: settings.timeLimitMinutes ?? null,
      conversationId: preferences?.conversationId ?? null,
      projectId: preferences?.projectId ?? null,
      agentId: preferences?.agentId ?? null,
      resolvedLevel: preferences?.level ?? null,
      resolvedFrom: preferences?.source ?? null,
      instructionId: job.instructions?.id ?? null,
      instructionVersion: job.instructions?.version ?? null,
      settings,
      preferences: preferences ?? null,
    });
    this.partitions.set(job.jobId, partition);
    this.lastSeq.set(job.jobId, 0);
    this.queue.push({ partition, job });
    const waiter = this.jobWaiters.shift();
    if (waiter) waiter.resolve(this.queue.shift()!);
    return record;
  }

  /** Hears a job's signals; the function returned stops listening. */
  subscribe(jobId: string, listener: JobListener): () => void {
    const set = this.listeners.get(jobId) ?? new Set();
    set.add(listener);
    this.listeners.set(jobId, set);
    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(jobId);
    };
  }

  /** Whether this Mac's store has the job (its record, from this session or an earlier one). */
  knows(jobId: string): boolean {
    return this.partitionOf(jobId) !== null;
  }

  /** A job's record, or null. */
  record(jobId: string): JobRecord | null {
    const partition = this.partitionOf(jobId);
    return partition ? this.store.job(partition, jobId) : null;
  }

  /**
   * The run stopped waiting for the job (Stop, the time limit): a queued job leaves the queue, a
   * running one is marked stopped with `code`, its open questions are withdrawn. False when the
   * job had already ended. The runner's CLI is the job loop's to end (JobLoop.stopJobs).
   */
  stop(jobId: string, code: string = STOPPED_CODE, params: Record<string, string> = {}): boolean {
    const partition = this.partitionOf(jobId);
    if (!partition) return false;
    this.dequeue(jobId);
    const record = this.store.job(partition, jobId);
    if (!record || !MOVES[record.status]?.includes('stopped')) return false;
    this.end(partition, jobId, 'stopped', { errorCode: code, errorParams: Object.keys(params).length ? params : null });
    this.emit(jobId, { kind: 'ended', status: 'stopped', code, params });
    return true;
  }

  /**
   * The person's answer (the run's resume route): goes to the job's open question with that
   * request id, or its newest open one when none is named (coding_jobs.answer_question). The
   * question answered, or null when none was open.
   */
  answer(jobId: string, requestId: string | null, reply: string, selections?: unknown[] | null): JobQuestion | null {
    const partition = this.partitionOf(jobId);
    if (!partition) return null;
    const open = this.store.questions(partition, jobId, true).filter((q) => !requestId || q.requestId === requestId);
    const question = open[open.length - 1];
    if (!question) return null;
    if (!this.store.answerQuestion(partition, question.questionId, { reply, selections: selections ?? null })) return null;
    const answered = this.store.question(partition, question.questionId)!;
    this.wake(question.questionId);
    this.emit(jobId, { kind: 'answered', question: answered });
    return answered;
  }

  /** A job's questions still open, oldest first. */
  openQuestions(jobId: string): JobQuestion[] {
    const partition = this.partitionOf(jobId);
    return partition ? this.store.questions(partition, jobId, true) : [];
  }

  /**
   * At launch: a job the store still shows queued or running was cut off by a quit or a crash. It
   * ends as disconnected, its questions withdrawn, so no stream ever waits on it. The ids closed.
   */
  recover(): string[] {
    const closed: string[] = [];
    for (const partition of this.knownPartitions()) {
      for (const status of ['queued', 'running'] as const) {
        for (const job of this.store.jobs(partition, { status })) {
          this.partitions.set(job.id, partition);
          this.end(partition, job.id, 'failed', { errorCode: DISCONNECTED_CODE, errorParams: null });
          closed.push(job.id);
        }
      }
    }
    if (closed.length) this.log('cut-off jobs closed', { jobs: closed.join(', ') });
    return closed;
  }

  // The loop's eight calls

  /** The next queued job, waiting up to `waitSec` for one: 200 with the job (now running, the `claimed` phase sent), or 204. */
  async nextJob(_runnerId: string, waitSec: number, signal?: AbortSignal): Promise<ApiReply> {
    const taken = await this.take(Math.min(Math.max(0, waitSec), MAX_NEXT_JOB_WAIT_SEC), signal);
    if (!taken) return { status: 204, body: null };
    const { partition, job } = taken;
    this.current = partition;
    this.store.updateJob(partition, job.jobId, { status: 'running', runnerId: _runnerId, claimedAt: this.stamp() });
    job.status = 'running';
    this.emit(job.jobId, { kind: 'phase', event: phaseEvent('claimed') });
    return { status: 200, body: job };
  }

  /**
   * Just before the CLI starts: where it runs and how it was approved (recordStart's fields), and the
   * `started` phase. Servers ticked in the run dialog are kept on the job for this run: the local
   * ones in full, answered as `{mcpServers}`; a connector needs the account and is left out.
   */
  async startJob(_runnerId: string, jobId: string, start: object): Promise<ApiReply> {
    const found = this.running(jobId);
    if ('reply' in found) return found.reply;
    const { partition, record } = found;
    const body = start as { folder?: string; agentVersion?: string; model?: string; level?: string; approval?: unknown; mcpServers?: McpServerRef[] };
    this.store.updateJob(partition, jobId, {
      startedAt: this.stamp(),
      ...(typeof body.folder === 'string' && { folder: body.folder }),
      ...(typeof body.agentVersion === 'string' && { agentVersion: body.agentVersion }),
      ...(typeof body.model === 'string' && { model: body.model }),
      ...(typeof body.level === 'string' && { level: body.level }),
      ...(body.approval !== undefined && { approval: body.approval }),
    });
    const ticked = Array.isArray(body.mcpServers) ? body.mcpServers.filter((s) => s && typeof s === 'object' && typeof s.id === 'string') : [];
    let reply: ApiReply = { status: 204, body: null };
    if (ticked.length) {
      const preferences = (record.preferences ?? {}) as { source?: string };
      if ((preferences.source ?? 'none') !== 'none') return message(409, 'CODING_MCP_SERVERS_ALREADY_SAVED');
      await this.items.load(partition);
      const servers = this.serversFor(partition, ticked);
      this.store.updateJob(partition, jobId, { preferences: { ...preferences, mcpServers: servers } });
      reply = { status: 200, body: { mcpServers: servers } };
    }
    this.emit(jobId, { kind: 'phase', event: phaseEvent('started') });
    return reply;
  }

  /** A numbered batch of the job's events: 200 {lastSeq}; 409 DESKTOP_EVENTS_GAP with the number to resend from (coding_jobs.new_events). */
  async sendEvents(_runnerId: string, jobId: string, events: object[]): Promise<ApiReply> {
    const found = this.running(jobId);
    if ('reply' in found) return found.reply;
    const { partition } = found;
    const last = this.lastSeqOf(partition, jobId);
    const fresh = (events as ServerEvent[]).filter((e) => Number(e.seq) > last).sort((a, b) => Number(a.seq) - Number(b.seq));
    let expected = last + 1;
    for (const event of fresh) {
      if (Number(event.seq) !== expected) return message(409, 'DESKTOP_EVENTS_GAP', { jobId, expectedSeq: String(expected) });
      expected++;
    }
    if (fresh.length) {
      this.store.appendJobEvents(partition, jobId, fresh);
      this.lastSeq.set(jobId, expected - 1);
      this.emit(jobId, { kind: 'events', events: fresh });
    }
    return { status: 200, body: { lastSeq: expected - 1 } };
  }

  /** The CLI finished: the result and the diff go in the record (recordEnd's fields); the job's open questions are withdrawn. */
  async finish(_runnerId: string, jobId: string, result: object): Promise<ApiReply> {
    const partition = this.partitionOf(jobId);
    if (!partition) return message(404, 'DESKTOP_JOB_NOT_FOUND', { jobId });
    const record = this.store.job(partition, jobId)!;
    if (!MOVES[record.status]?.includes('finished')) return message(409, 'DESKTOP_JOB_ENDED', { jobId, status: record.status });
    const body = result as FinishResult;
    const diff = typeof body.diff === 'string' ? body.diff : '';
    for (let at = 0; at < diff.length; at += DIFF_CHUNK_CHARS) this.store.appendJobDiff(partition, jobId, diff.slice(at, at + DIFF_CHUNK_CHARS));
    this.end(partition, jobId, 'finished', {
      finalAnswer: typeof body.finalAnswer === 'string' ? body.finalAnswer : null,
      exitStatus: typeof body.exitStatus === 'number' ? body.exitStatus : null,
      usage: body.usage ?? null,
      git: body.git ?? null,
      filesChanged: Array.isArray(body.filesChanged) ? body.filesChanged : null,
      diffTruncated: body.diffTruncated === true,
      diffBytes: Buffer.byteLength(diff, 'utf8'),
    });
    this.emit(jobId, { kind: 'ended', status: 'finished', result: body });
    return { status: 200, body: this.view(partition, jobId) };
  }

  /** The job could not run or broke off: its code and params go in the record; a job that already ended is refused (409). */
  async fail(_runnerId: string, jobId: string, code: string, params: Record<string, string>): Promise<ApiReply> {
    const partition = this.partitionOf(jobId);
    if (!partition) return message(404, 'DESKTOP_JOB_NOT_FOUND', { jobId });
    const record = this.store.job(partition, jobId)!;
    if (!MOVES[record.status]?.includes('failed')) return message(409, 'DESKTOP_JOB_ENDED', { jobId, status: record.status });
    const clean = stringParams(params);
    this.dequeue(jobId);
    this.end(partition, jobId, 'failed', { errorCode: code, errorParams: Object.keys(clean).length ? clean : null });
    this.emit(jobId, { kind: 'ended', status: 'failed', code, params: clean });
    return { status: 200, body: this.view(partition, jobId) };
  }

  /** Saves a level, and the allowed servers when given, for the running job's partition. */
  async savePreference(scope: 'chat' | 'project' | 'agent', id: string, level: string, mcpServers?: { kind: string; id: string }[]): Promise<ApiReply> {
    const partition = this.current ?? LOCAL_PARTITION;
    const servers = mcpServers?.filter((s): s is McpServerRef => (s.kind === 'connector' || s.kind === 'local') && typeof s.id === 'string');
    const saved = await this.items.savePreference(partition, { scope, id, level, ...(servers && { mcpServers: servers }) });
    return { status: 200, body: { scope: saved.scope, id: saved.id, level: saved.level, mcpServers: saved.mcpServers, setBy: saved.setBy, setAt: saved.setAt } };
  }

  /** The partition a local job's record is in; null for a job that isn't this Mac's own. */
  partitionFor(jobId: string): Partition | null {
    return this.partitionOf(jobId);
  }

  /**
   * A call the app made to a connector itself for a local job (UA-570), kept in the job's record as
   * the MCP bridge keeps the server's: numbered, after the last event the job sent. False when the job isn't a local one.
   */
  recordMcpCall(jobId: string, record: Record<string, unknown>): boolean {
    const partition = this.partitionOf(jobId);
    if (!partition) return false;
    const count = this.store.jobMcpCalls(partition, jobId).length;
    return this.store.addJobMcpCall(partition, jobId, { ...record, seq: this.lastSeqOf(partition, jobId) + (count + 1) / 1000 }) !== null;
  }

  /** The coding agent asked the person something: kept open on the job, handed to the orchestrator; 200 {questionId, requestId}. */
  async askQuestion(_runnerId: string, jobId: string, request: object): Promise<ApiReply> {
    const found = this.running(jobId);
    if ('reply' in found) return found.reply;
    const body = request as { request_id?: unknown };
    const questionId = `cq_${this.store.job(found.partition, jobId)!.id.slice(-8)}_${(++this.asked).toString(36)}`;
    const question = this.store.askQuestion(found.partition, {
      questionId,
      jobId,
      requestId: typeof body.request_id === 'string' && body.request_id ? body.request_id : questionId,
      request,
    });
    this.emit(jobId, { kind: 'question', question });
    return { status: 200, body: { questionId: question.questionId, requestId: question.requestId } };
  }

  /** The answer, waiting up to `waitSec` (at most 25) for it: 200 {reply, selections}; 204 while open; 410 once withdrawn; 404 for no such question. */
  async questionAnswer(_runnerId: string, jobId: string, questionId: string, waitSec: number): Promise<ApiReply> {
    const partition = this.partitionOf(jobId);
    if (!partition) return message(404, 'DESKTOP_JOB_NOT_FOUND', { jobId });
    const deadline = Date.now() + Math.min(Math.max(0, waitSec), MAX_ANSWER_WAIT_SEC) * 1000;
    for (;;) {
      const question = this.store.question(partition, questionId);
      if (!question || question.jobId !== jobId) return message(404, 'DESKTOP_QUESTION_NOT_FOUND', { questionId });
      if (question.status === 'answered') {
        return { status: 200, body: { questionId: question.questionId, requestId: question.requestId, status: question.status, reply: question.reply, selections: question.selections } };
      }
      if (question.status === 'withdrawn') return message(410, 'DESKTOP_QUESTION_WITHDRAWN', { questionId });
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { status: 204, body: null };
      await this.waitOn(questionId, remaining);
    }
  }

  // Inside

  private dequeue(jobId: string): void {
    const at = this.queue.findIndex((q) => q.job.jobId === jobId);
    if (at >= 0) this.queue.splice(at, 1);
  }

  private take(waitSec: number, signal?: AbortSignal): Promise<QueuedJob | null> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (signal?.aborted || waitSec === 0) return Promise.resolve(null);
    return new Promise<QueuedJob | null>((resolve) => {
      let settled = false;
      const waiter: Waiter<QueuedJob | null> = {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', giveUp);
          resolve(value);
        },
      };
      const giveUp = () => {
        const at = this.jobWaiters.indexOf(waiter);
        if (at >= 0) this.jobWaiters.splice(at, 1);
        waiter.resolve(null);
      };
      this.jobWaiters.push(waiter);
      signal?.addEventListener('abort', giveUp, { once: true });
      void this.sleep(waitSec * 1000).then(giveUp);
    });
  }

  private running(jobId: string): { partition: Partition; record: JobRecord } | { reply: ApiReply } {
    const partition = this.partitionOf(jobId);
    if (!partition) return { reply: message(404, 'DESKTOP_JOB_NOT_FOUND', { jobId }) };
    const record = this.store.job(partition, jobId)!;
    if (record.status !== 'running') return { reply: message(409, 'DESKTOP_JOB_NOT_RUNNING', { jobId, status: record.status }) };
    return { partition, record };
  }

  private end(partition: Partition, jobId: string, status: JobStatus, patch: Parameters<BuildStore['updateJob']>[2]): void {
    this.store.updateJob(partition, jobId, { ...patch, status, endedAt: this.stamp() });
    for (const question of this.store.questions(partition, jobId, true)) this.wake(question.questionId);
    this.store.withdrawQuestions(partition, jobId);
    this.lastSeq.delete(jobId);
    this.log('job ended', { jobId, status });
  }

  /** The record as the runner's job view (coding_jobs.job_view), for finish and fail replies. */
  private view(partition: Partition, jobId: string): object {
    const record = this.store.job(partition, jobId)!;
    return {
      jobId: record.id,
      runId: record.runId,
      nodeId: record.nodeId,
      status: record.status,
      settings: record.settings ?? {},
      prompt: record.prompt ?? '',
      preferences: record.preferences,
      lastSeq: this.lastSeqOf(partition, jobId),
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      errorCode: record.errorCode,
    };
  }

  private lastSeqOf(partition: Partition, jobId: string): number {
    const known = this.lastSeq.get(jobId);
    if (known !== undefined) return known;
    const last = this.store.jobEvents(partition, jobId).at(-1)?.seq ?? 0;
    this.lastSeq.set(jobId, last);
    return last;
  }

  /**
   * The servers ticked in the run dialog as the job carries them: local servers in full, and the
   * connectors this Mac holds; any other connector is dropped, it needs the account.
   */
  private serversFor(partition: Partition, ticked: McpServerRef[]): JobMcpServer[] {
    const servers: JobMcpServer[] = [];
    for (const ref of ticked) {
      if (ref.kind === 'connector') {
        const held = this.connectors?.held(partition, ref.id);
        if (held) servers.push({ kind: 'connector', id: held.id, name: held.label });
        continue;
      }
      if (ref.kind !== 'local') continue;
      const server = this.items.localServer(partition, ref.id);
      if (server) servers.push({ kind: 'local', id: server.id, name: server.name, command: server.command, args: server.args, secretNames: server.secretNames });
    }
    return servers;
  }

  private partitionOf(jobId: string): Partition | null {
    const known = this.partitions.get(jobId);
    if (known) return known;
    for (const partition of this.knownPartitions()) {
      if (this.store.job(partition, jobId)) {
        this.partitions.set(jobId, partition);
        return partition;
      }
    }
    return null;
  }

  private knownPartitions(): Partition[] {
    return [...new Set([LOCAL_PARTITION, ...this.store.accounts().map((a) => a.id)])];
  }

  private waitOn(questionId: string, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const waiters = this.questionWaiters.get(questionId) ?? [];
      const waiter: Waiter<void> = { resolve: () => resolve() };
      waiters.push(waiter);
      this.questionWaiters.set(questionId, waiters);
      void this.sleep(ms).then(() => {
        const at = (this.questionWaiters.get(questionId) ?? []).indexOf(waiter);
        if (at >= 0) this.questionWaiters.get(questionId)!.splice(at, 1);
        resolve();
      });
    });
  }

  private wake(questionId: string): void {
    const waiters = this.questionWaiters.get(questionId) ?? [];
    this.questionWaiters.delete(questionId);
    for (const waiter of waiters) waiter.resolve();
  }

  private emit(jobId: string, signal: JobSignal): void {
    for (const listener of [...(this.listeners.get(jobId) ?? [])]) {
      try {
        listener(signal);
      } catch (error) {
        this.log('job listener failed', { jobId, error: describeError(error) });
      }
    }
    if (signal.kind === 'ended') this.listeners.delete(jobId);
  }

  private stamp(): string {
    return this.now().toISOString();
  }
}
