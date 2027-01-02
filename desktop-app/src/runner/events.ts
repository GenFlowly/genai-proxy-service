import path from 'path';
import { AgentEvent } from '../adapters/types';
import { ApiReply, Unreachable } from './api';

/** One event as the server keeps it (retrieval-server activity/schema.py CODING_EVENT_FIELDS). */
export interface ServerEvent {
  seq: number;
  at: string;
  type: string;
  text?: string;
  command?: string;
  exitCode?: number;
  path?: string;
  tool?: string;
  status?: string;
  /** A question's answer, once the person gave it. */
  answer?: string;
  /** A coded message's code and params, for the apps to translate it by. */
  code?: string;
  params?: Record<string, string>;
  /** An MCP call's server, its arguments (as JSON) and how long it took. */
  server?: string;
  arguments?: string;
  durationMs?: number;
  /** A call through one of the agent's own connections (UA-984): sent without its arguments and text, which stay in the run's record on this Mac. */
  onThisMacOnly?: true;
}

/** A file the agent read or edited, relative to the workspace folder when it's inside it. */
export function inFolder(event: AgentEvent, folder: string): AgentEvent {
  if (event.type !== 'file_read' && event.type !== 'file_edit') return event;
  const relative = path.relative(folder, event.path);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? { ...event, path: relative } : event;
}

/**
 * Marks a call through a server that isn't one of the run's own (`ours`: the --mcp-config servers,
 * our unbiase and the connectors Unbiase holds) as the agent's own connection's (UA-984).
 */
export function heldBy(event: AgentEvent, ours: ReadonlySet<string>): AgentEvent {
  return event.type === 'mcp_call' && !ours.has(event.server) ? { ...event, agentHeld: true } : event;
}

/** Our adapter event in the server's shape. */
export function toServerEvent(event: AgentEvent): Omit<ServerEvent, 'seq' | 'at'> {
  switch (event.type) {
    case 'message':
      return { type: 'message', text: event.text, ...(event.code && { code: event.code, params: event.params ?? {} }) };
    case 'command':
      if (event.status === 'started') return { type: 'command', status: 'started', command: event.command };
      if (event.status === 'refused') return { type: 'command', status: 'refused', command: event.command, text: event.text };
      return { type: 'command', status: 'finished', command: event.command, exitCode: event.exitCode, text: event.output };
    case 'file_read':
    case 'file_edit':
      return { type: event.type, path: event.path };
    case 'tool':
      return { type: 'tool', tool: event.tool, status: event.status, ...(event.text && { text: event.text }) };
    // The thinking panel shows it as a tool line named mcp__<server>__<tool>; the record keeps the rest.
    case 'mcp_call':
      // A call through the agent's own connection leaves this Mac as its name, outcome and time only (UA-984): what it
      // sent and read is in the run's record here, never in the event the cloud and the sync get.
      if (event.agentHeld) {
        return {
          type: 'tool', tool: event.tool, status: event.status, server: event.server, arguments: '',
          ...(event.durationMs !== undefined && { durationMs: event.durationMs }), onThisMacOnly: true,
        };
      }
      return {
        type: 'tool', tool: event.tool, status: event.status, server: event.server, arguments: event.arguments,
        ...(event.text && { text: event.text }), ...(event.durationMs !== undefined && { durationMs: event.durationMs }),
      };
    case 'question':
      return { type: 'question', status: event.status, text: event.text, ...(event.answer !== undefined && { answer: event.answer }) };
    case 'error':
      return { type: 'error', status: event.code, text: event.text };
    case 'usage':
      return { type: 'usage', text: `${event.inputTokens + event.cacheReadTokens + event.cacheWriteTokens} tokens in, ${event.outputTokens} out${event.costUsd !== undefined ? `, $${event.costUsd.toFixed(4)}` : ''}` };
    case 'final':
      return { type: 'final', text: event.text, status: event.isError ? 'error' : 'ok' };
  }
}

/** The server no longer takes this job's events: it was stopped, or it ended. */
export class JobEnded extends Error {}

/** The server keeps refusing the events it asked for. */
export class EventsRejected extends Error {}

export interface EventSenderOptions {
  send(events: ServerEvent[]): Promise<ApiReply>;
  batchSize?: number;
  /** Waits between attempts after a failure: 0.5, 1, 2… up to 10 s. */
  retryMs?: (attempt: number) => number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Sends a job's events in numbered batches. A batch the server didn't confirm is sent again,
 * unchanged, after a dropped connection or a server error; the server keeps each number once. When
 * the server says it's missing some, sending carries on from the number it asks for, so every event
 * is kept until the job ends.
 */
export class EventSender {
  private readonly events: ServerEvent[] = [];
  private confirmed = 0;
  private sending: Promise<void> | null = null;
  private readonly options: Required<EventSenderOptions>;

  constructor(options: EventSenderOptions) {
    this.options = {
      batchSize: 20,
      retryMs: (attempt) => Math.min(10_000, 500 * 2 ** attempt),
      now: () => new Date(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...options,
    };
  }

  /** The last sequence number the server confirmed. */
  get lastConfirmed(): number {
    return this.confirmed;
  }

  push(event: AgentEvent): void {
    this.events.push({ seq: this.events.length + 1, at: this.options.now().toISOString(), ...toServerEvent(event) });
  }

  /**
   * Sends everything pushed so far, and resolves once the server has confirmed it all. A send
   * already under way may have missed the latest events, so this waits for it and goes again.
   */
  async flush(): Promise<void> {
    const target = this.events.length;
    while (this.confirmed < target) {
      this.sending ??= this.drain().finally(() => {
        this.sending = null;
      });
      await this.sending;
    }
  }

  private async drain(): Promise<void> {
    let attempt = 0;
    while (this.confirmed < this.events.length) {
      const batch = this.events.slice(this.confirmed, this.confirmed + this.options.batchSize);
      let reply: ApiReply | null = null;
      try {
        reply = await this.options.send(batch);
      } catch (error) {
        if (!(error instanceof Unreachable)) throw error;
      }
      if (reply?.status === 200) {
        this.confirmed = Math.min(this.events.length, Math.max(this.confirmed, Number((reply.body as { lastSeq?: number })?.lastSeq ?? batch.at(-1)!.seq)));
        attempt = 0;
        continue;
      }
      const body = (reply?.body ?? {}) as { code?: string; params?: { expectedSeq?: string } };
      if (reply?.status === 409 && body.code === 'DESKTOP_EVENTS_GAP' && body.params?.expectedSeq) {
        const from = Number(body.params.expectedSeq);
        if (!(from >= 1 && from <= this.events.length + 1) || from === batch[0].seq) throw new EventsRejected(`the server asked for events from ${body.params.expectedSeq}`);
        this.confirmed = from - 1;
        continue;
      }
      if (reply && (reply.status === 404 || reply.status === 409 || reply.status === 401)) throw new JobEnded(body.code ?? String(reply.status));
      await this.options.sleep(this.options.retryMs(attempt++));
    }
  }
}
