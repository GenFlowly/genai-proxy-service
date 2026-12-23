import type { TurnError } from './messages';

/**
 * The activity log of a coding-only turn, built the way the retrieval server's recorder builds
 * a Coding agent step (activity/recorder.py, contract v2 in activity/schema.py): one step per
 * coding node, named for its step, with the agent, workspace and model on its start; the
 * runner's events in step.coding batches, each event cut to the fields the contract knows and
 * its texts to a cap; and an end carrying what the step did (graph/nodes/coding_agent._result)
 * or how it failed (schema.error_fields). `at` is milliseconds since the turn started.
 */

export const ACTIVITY_VERSION = 2;
export const KIND_CODING = 'coding';
export const CODING_NODE_TYPE = 'CODING_AGENT';
/** schema.CODING_EVENT_FIELDS */
export const CODING_EVENT_FIELDS = ['seq', 'at', 'type', 'text', 'command', 'exitCode', 'durationMs', 'path', 'tool', 'status', 'phase', 'answer'] as const;
/** schema.CODING_EVENT_TEXT_CHARS */
export const CODING_EVENT_TEXT_CHARS = 2000;
/** coding_agent.MAX_FILES_IN_ACTIVITY and RESPONSE_EXCERPT_CHARS */
export const MAX_FILES_IN_ACTIVITY = 50;
export const RESPONSE_EXCERPT_CHARS = 1500;

export type ActivityEvent = { v: number; at: number | null; type: string } & Record<string, unknown>;

/** A coding node as the orchestrator runs it: its id, its step name and what its start says. */
export interface CodingStepPlan {
  node: string;
  name: string;
  agent: string;
  workspace: string;
  model?: string | null;
  outputKey?: string | null;
}

/** What a finished step's end carries (coding_agent._result's summary). */
export interface CodingOutcome {
  job: string;
  agent: string;
  exitStatus: number | null;
  filesChanged: unknown[];
  usage: unknown | null;
  diffTruncated: boolean;
  response: string;
}

function event(type: string, at: number | null, fields: Record<string, unknown>): ActivityEvent {
  const out: ActivityEvent = { v: ACTIVITY_VERSION, at, type };
  for (const [key, value] of Object.entries(fields)) if (value !== null && value !== undefined) out[key] = value;
  return out;
}

/** An event of the coding agent cut to its known fields, texts to a cap (schema._coding_event). */
export function codingEvent(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of CODING_EVENT_FIELDS) {
    const value = raw[key];
    if (typeof value === 'string' && value.length > CODING_EVENT_TEXT_CHARS) {
      out[key] = value.slice(0, CODING_EVENT_TEXT_CHARS);
      out[`${key}_chars`] = value.length;
    } else if (value !== null && value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** The fields a failed step's end carries (schema.error_fields). */
export function errorFields(error: TurnError): Record<string, unknown> {
  return {
    error: error.error,
    error_code: error.code,
    ...(Object.keys(error.params).length && { error_params: error.params }),
  };
}

interface OpenStep {
  id: string;
  plan: CodingStepPlan;
  startedAt: number;
}

export class CodingTurnLog {
  private readonly occurrences = new Map<string, number>();
  private open: OpenStep | null = null;
  private begun = false;
  private finished = false;

  /** `clock` is milliseconds since the turn started; `planned` the steps the agent runs, in order. */
  constructor(private readonly clock: () => number, private readonly planned: Pick<CodingStepPlan, 'node' | 'name'>[]) {}

  get openStepId(): string | null {
    return this.open?.id ?? null;
  }

  turnStart(): ActivityEvent[] {
    if (this.begun) return [];
    this.begun = true;
    return [event('turn.start', 0, { steps: this.planned.map((s) => ({ node: s.node, name: s.name, kind: KIND_CODING })) })];
  }

  /** A step opens: its id numbers this node's runs (`node:n`), as the recorder's. */
  stepStart(plan: CodingStepPlan): ActivityEvent {
    const n = (this.occurrences.get(plan.node) ?? 0) + 1;
    this.occurrences.set(plan.node, n);
    const at = this.clock();
    this.open = { id: `${plan.node}:${n}`, plan, startedAt: at };
    return event('step.start', at, {
      id: this.open.id,
      kind: KIND_CODING,
      node: plan.node,
      name: plan.name,
      node_type: CODING_NODE_TYPE,
      saves: plan.outputKey || null,
      agent: plan.agent || null,
      workspace: plan.workspace || null,
      model: plan.model || null,
    });
  }

  /** A batch of what the CLI did, live, while the step stays open. */
  coding(events: Record<string, unknown>[]): ActivityEvent | null {
    if (!this.open || !events.length) return null;
    return event('step.coding', this.clock(), { id: this.open.id, node: this.open.plan.node, events: events.map(codingEvent) });
  }

  /** The step finished: what the coding agent did. */
  stepEnd(outcome: CodingOutcome): ActivityEvent | null {
    const step = this.close();
    if (!step) return null;
    const files = outcome.filesChanged;
    return event('step.end', this.clock(), {
      id: step.id, kind: KIND_CODING, node: step.plan.node, name: step.plan.name, duration_ms: this.duration(step),
      job: outcome.job,
      agent: outcome.agent,
      exit_status: outcome.exitStatus,
      files_changed: files.slice(0, MAX_FILES_IN_ACTIVITY),
      ...(files.length > MAX_FILES_IN_ACTIVITY && { files_changed_count: files.length }),
      usage: outcome.usage,
      diff_truncated: outcome.diffTruncated,
      response: outcome.response.slice(0, RESPONSE_EXCERPT_CHARS),
      ...(outcome.response.length > RESPONSE_EXCERPT_CHARS && { response_chars: outcome.response.length }),
    });
  }

  /** The step failed with a message: its end carries the error fields. */
  stepFailed(error: TurnError): ActivityEvent | null {
    const step = this.close();
    if (!step) return null;
    return event('step.end', this.clock(), { id: step.id, kind: KIND_CODING, node: step.plan.node, name: step.plan.name, duration_ms: this.duration(step), ...errorFields(error) });
  }

  /** The person stopped the run while the step was open: it ends interrupted (ActivityLog.stoppedOpenSteps). */
  stepInterrupted(): ActivityEvent | null {
    const step = this.close();
    if (!step) return null;
    return event('step.end', this.clock(), { id: step.id, kind: KIND_CODING, node: step.plan.node, name: step.plan.name, duration_ms: this.duration(step), interrupted: true });
  }

  turnEnd(outcome: 'completed' | 'error'): ActivityEvent[] {
    if (this.finished) return [];
    this.finished = true;
    const at = this.clock();
    return [...this.turnStart(), event('turn.end', at, { duration_ms: at, outcome })];
  }

  private close(): OpenStep | null {
    const step = this.open;
    this.open = null;
    return step;
  }

  private duration(step: OpenStep): number {
    return Math.max(0, this.clock() - step.startedAt);
  }
}

/** ActivityLog.MAX_PERSISTED_CHARS */
export const MAX_PERSISTED_CHARS = 250_000;

/**
 * The log as the message keeps it (ActivityLog.toPersistedJson): the events in order as one JSON
 * array; an oversized log is shrunk in a fixed order, stopping at the first step that fits: the
 * texts of the coding agent's events (each event's type, file, command and exit code stay; the
 * job's record keeps them whole), then, the Mac's own last resort, the oldest step.coding batches.
 * Null for a turn with no events.
 */
/** A workspace only this Mac knows a step by: the key it files a placeholder's folder under (`chat:<id>`, `agent:<id>`), or a path. */
function macWorkspaceKey(value: unknown): boolean {
  return typeof value === 'string' && (/^(chat|agent):/.test(value) || value.startsWith('/') || value.startsWith('~'));
}

/**
 * A stored activity log as it leaves the store (a history read, a push): a coding step's start
 * written before UA-555 names the key this Mac filed the step's folder under, or the folder's path,
 * where a server run names the workspace its step names. That goes, so an old run reads as a new
 * one; the stored row stays as it is. Anything else, or text that isn't a log, is passed on as it is.
 */
export function shownActivity(text: string | null): string | null {
  if (!text) return text;
  let log: unknown;
  try {
    log = JSON.parse(text);
  } catch {
    return text;
  }
  if (!Array.isArray(log)) return text;
  let changed = false;
  const shown = log.map((entry: unknown) => {
    const e = entry as Record<string, unknown> | null;
    if (!e || typeof e !== 'object' || e.type !== 'step.start' || e.kind !== KIND_CODING || !macWorkspaceKey(e.workspace)) return entry;
    changed = true;
    return Object.fromEntries(Object.entries(e).filter(([key]) => key !== 'workspace'));
  });
  return changed ? JSON.stringify(shown) : text;
}

export function persistedActivity(events: ActivityEvent[], maxChars = MAX_PERSISTED_CHARS): string | null {
  if (!events.length) return null;
  let out = JSON.stringify(events);
  if (out.length <= maxChars) return out;
  let shrunk = events.map((e) => (e.type === 'step.coding' && Array.isArray(e.events)
    ? { ...e, events: (e.events as Record<string, unknown>[]).map((c) => Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'text' && k !== 'text_chars'))) }
    : e));
  out = JSON.stringify(shrunk);
  while (out.length > maxChars) {
    const at = shrunk.findIndex((e) => e.type === 'step.coding');
    if (at < 0) break;
    shrunk = [...shrunk.slice(0, at), ...shrunk.slice(at + 1)];
    out = JSON.stringify(shrunk);
  }
  return out;
}
