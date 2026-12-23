import type { TurnError } from './messages';

/**
 * The frames of one turn as the proxy's NDJSON wire carries them (StreamChunkNdjson.kt), each
 * stamped with `s`, its sequence, so a page can reattach with `fromSeq` after a dropped
 * connection: `run` opens a stream, `c` is a content chunk, `ac` an activity event, `ai` a
 * question the run waits on, `err` a failure, `done` the terminal frame. A keepalive is a bare
 * space, not a frame.
 */

/** A frame before its sequence stamp. */
export type Frame =
  | { t: 'c'; v: string }
  | { t: 'ac'; v: Record<string, unknown> }
  | { t: 'ai'; v: Record<string, unknown> }
  | { t: 'err'; v: string; c?: string; p?: Record<string, string> }
  | { t: 'sr'; v: string };

export type DoneStatus = 'ok' | 'error' | 'cancelled';

/** How long the stream stays quiet before a keepalive byte (routes/runs.py _KEEPALIVE_SEC). */
export const KEEPALIVE_MS = 15_000;

export function errFrame(error: TurnError): Frame {
  return { t: 'err', v: error.error, c: error.code, ...(Object.keys(error.params).length && { p: error.params }) };
}

/** The terminal frame (doneNdjsonFrame): `status` and, for a failure, the message's fields. */
export function doneLine(status: DoneStatus, error: TurnError | null, seq: number | null): string {
  const out: Record<string, unknown> = { t: 'done', status };
  if (error) {
    out.m = error.error;
    out.c = error.code;
    if (Object.keys(error.params).length) out.p = error.params;
  }
  if (seq !== null) out.s = seq;
  return `${JSON.stringify(out)}\n`;
}

/** The frame that opens a stream: the run's id and where the replay starts. */
export function runLine(runId: string, fromSeq: number, elapsedMs: number): string {
  return `${JSON.stringify({ t: 'run', v: runId, s: fromSeq, ms: elapsedMs })}\n`;
}

interface Stored {
  seq: number;
  line: string;
  frame: Frame;
}

export interface StreamTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface TurnStreamOptions {
  keepAliveMs?: number;
  timers?: StreamTimers;
  /** Milliseconds since the turn started, for the `run` frame's `ms`. */
  elapsed?: () => number;
}

/**
 * One turn's frames: kept in order for replay, pushed live to every open response. A question
 * the run waits on stays marked open until it is answered or withdrawn, so a reattach that starts
 * past it replays it first, as the server does for a parked run.
 */
export class TurnStream {
  private readonly frames: Stored[] = [];
  private readonly listeners = new Set<(line: string | null) => void>();
  private ended: { status: DoneStatus; error: TurnError | null } | null = null;
  private openQuestion: { seq: number; requestId: string | null } | null = null;
  private readonly keepAliveMs: number;
  private readonly timers: StreamTimers;
  private readonly elapsed: () => number;

  constructor(readonly runId: string, options: TurnStreamOptions = {}) {
    this.keepAliveMs = options.keepAliveMs ?? KEEPALIVE_MS;
    this.timers = options.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) };
    this.elapsed = options.elapsed ?? (() => 0);
  }

  get lastSeq(): number {
    return this.frames.length ? this.frames[this.frames.length - 1].seq : 0;
  }

  get isEnded(): boolean {
    return this.ended !== null;
  }

  get status(): DoneStatus | null {
    return this.ended?.status ?? null;
  }

  /** Every frame so far, for tests and the message's record. */
  get lines(): string[] {
    return this.frames.map((f) => f.line);
  }

  push(frame: Frame): number {
    if (this.ended) throw new Error('the stream has ended');
    const seq = this.lastSeq + 1;
    const line = `${JSON.stringify({ ...frame, s: seq })}\n`;
    this.frames.push({ seq, line, frame });
    if (frame.t === 'ai') this.openQuestion = { seq, requestId: typeof frame.v.request_id === 'string' ? frame.v.request_id : null };
    for (const listener of [...this.listeners]) listener(line);
    return seq;
  }

  /** The question is answered or withdrawn: a reattach no longer replays it first. */
  questionClosed(): void {
    this.openQuestion = null;
  }

  end(status: DoneStatus, error: TurnError | null = null): void {
    if (this.ended) return;
    this.ended = { status, error };
    this.openQuestion = null;
    for (const listener of [...this.listeners]) listener(null);
    this.listeners.clear();
  }

  /**
   * The stream as one response reads it: a byte so the page sees the connection at once, the
   * `run` frame, the open question when the replay would skip it, every frame after `fromSeq`,
   * then the live ones, then the terminal frame. `signal` ends the response early (the page left).
   */
  response(fromSeq = 0, signal?: AbortSignal): Response {
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let keepAlive: unknown = null;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        const write = (text: string) => {
          if (closed) return;
          controller.enqueue(encoder.encode(text));
          this.timers.clearTimeout(keepAlive);
          keepAlive = this.timers.setTimeout(tick, this.keepAliveMs);
        };
        const close = () => {
          if (closed) return;
          closed = true;
          this.timers.clearTimeout(keepAlive);
          unsubscribe?.();
          signal?.removeEventListener('abort', close);
          try {
            controller.close();
          } catch {
            // The reader went first.
          }
        };
        const tick = () => write(' ');
        const finish = () => {
          write(doneLine(this.ended!.status, this.ended!.error, this.lastSeq || null));
          close();
        };
        signal?.addEventListener('abort', close, { once: true });
        write(' ');
        write(runLine(this.runId, fromSeq, this.elapsed()));
        const open = this.openQuestion;
        if (open && open.seq <= fromSeq) {
          const stored = this.frames.find((f) => f.seq === open.seq);
          if (stored) write(stored.line);
        }
        for (const stored of this.frames) if (stored.seq > fromSeq) write(stored.line);
        if (this.ended) return finish();
        const listener = (line: string | null) => {
          if (line === null) finish();
          else write(line);
        };
        this.listeners.add(listener);
        unsubscribe = () => this.listeners.delete(listener);
      },
      cancel: () => {
        this.timers.clearTimeout(keepAlive);
        unsubscribe?.();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' },
    });
  }
}
