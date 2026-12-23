import { CODING_EVENT_TEXT_CHARS, CodingTurnLog, codingEvent, MAX_PERSISTED_CHARS, persistedActivity, shownActivity, type ActivityEvent } from '../../../src/facade/orchestrator/activity';
import { turnError } from '../../../src/facade/orchestrator/messages';
import schema from '../streamSchema.json';
import { assertValid } from '../validateSchema';

const eventSchema = (schema as { $defs: { activityEvent: Record<string, unknown> } }).$defs.activityEvent;
const check = (event: ActivityEvent | null) => {
  expect(event).not.toBeNull();
  assertValid(event, { ...eventSchema, $defs: (schema as { $defs: unknown }).$defs } as Record<string, unknown>);
  return event!;
};

describe('the coding turn\'s activity log (UA-453, UA-455)', () => {
  it('cuts an event to the contract\'s fields and its texts to the cap', () => {
    const long = 'x'.repeat(CODING_EVENT_TEXT_CHARS + 5);
    expect(codingEvent({ seq: 3, at: 't', type: 'command', command: 'npm test', exitCode: 1, text: long, output: 'dropped', server: 'files', arguments: '{}', durationMs: 12, status: 'finished' }))
      .toEqual({ seq: 3, at: 't', type: 'command', command: 'npm test', exitCode: 1, text: long.slice(0, CODING_EVENT_TEXT_CHARS), text_chars: long.length, durationMs: 12, status: 'finished' });
    expect(codingEvent({ type: 'question', status: 'answered', text: 'Which?', answer: 'A', phase: undefined })).toEqual({ type: 'question', status: 'answered', text: 'Which?', answer: 'A' });
  });

  it('builds one coding step the way the recorder does: start, batches, end with what the agent did', () => {
    let at = 0;
    const log = new CodingTurnLog(() => at, [{ node: 'code', name: 'Claude Code' }]);
    const start = log.turnStart();
    expect(start).toEqual([{ v: 2, at: 0, type: 'turn.start', steps: [{ node: 'code', name: 'Claude Code', kind: 'coding' }] }]);
    expect(log.turnStart()).toEqual([]);
    at = 10;
    const opened = check(log.stepStart({ node: 'code', name: 'Claude Code', agent: 'claude-code', workspace: 'site', model: null, outputKey: 'coding_result' }));
    expect(opened).toEqual({ v: 2, at: 10, type: 'step.start', id: 'code:1', kind: 'coding', node: 'code', name: 'Claude Code', node_type: 'CODING_AGENT', saves: 'coding_result', agent: 'claude-code', workspace: 'site' });
    at = 20;
    const batch = check(log.coding([{ type: 'phase', phase: 'claimed', seq: -1 }, { seq: 1, at: 'x', type: 'message', text: 'hi', extra: 'dropped' }]));
    expect(batch).toEqual({ v: 2, at: 20, type: 'step.coding', id: 'code:1', node: 'code', events: [{ type: 'phase', phase: 'claimed', seq: -1 }, { seq: 1, at: 'x', type: 'message', text: 'hi' }] });
    expect(log.coding([])).toBeNull();
    at = 1500;
    const files = Array.from({ length: 52 }, (_, i) => ({ path: `f${i}`, added: 1, removed: 0 }));
    const end = check(log.stepEnd({ job: 'job_1', agent: 'claude-code', exitStatus: 0, filesChanged: files, usage: { inputTokens: 1 }, diffTruncated: false, response: 'r'.repeat(1600) }));
    expect(end).toMatchObject({ type: 'step.end', id: 'code:1', kind: 'coding', node: 'code', name: 'Claude Code', duration_ms: 1490, job: 'job_1', agent: 'claude-code', exit_status: 0, files_changed_count: 52, usage: { inputTokens: 1 }, diff_truncated: false, response_chars: 1600 });
    expect((end.files_changed as unknown[]).length).toBe(50);
    expect((end.response as string).length).toBe(1500);
    expect(log.coding([{ type: 'message' }])).toBeNull();
    expect(log.turnEnd('completed')).toEqual([{ v: 2, at: 1500, type: 'turn.end', duration_ms: 1500, outcome: 'completed' }]);
    expect(log.turnEnd('completed')).toEqual([]);
  });

  it('numbers a node\'s runs, drops a null exit status, and ends a step as failed or interrupted', () => {
    const log = new CodingTurnLog(() => 5, []);
    log.stepStart({ node: 'code', name: 'Code', agent: 'codex', workspace: 'w' });
    const end = check(log.stepEnd({ job: 'j', agent: 'codex', exitStatus: null, filesChanged: [], usage: null, diffTruncated: true, response: '' }));
    expect(end).not.toHaveProperty('exit_status');
    expect(end).not.toHaveProperty('usage');
    expect(end).toMatchObject({ files_changed: [], diff_truncated: true, response: '' });
    expect(check(log.stepStart({ node: 'code', name: 'Code', agent: 'codex', workspace: 'w' })).id).toBe('code:2');
    const failed = check(log.stepFailed(turnError('CODING_AGENT_TIME_LIMIT', { minutes: '30', job: 'j2' })));
    expect(failed).toMatchObject({ type: 'step.end', id: 'code:2', error: "The coding agent didn't finish within its 30-minute time limit.", error_code: 'CODING_AGENT_TIME_LIMIT', error_params: { minutes: '30', job: 'j2' } });
    expect(log.stepFailed(turnError('CODING_AGENT_FAILED'))).toBeNull();
    log.stepStart({ node: 'code', name: 'Code', agent: 'codex', workspace: 'w' });
    expect(check(log.stepInterrupted())).toMatchObject({ type: 'step.end', id: 'code:3', interrupted: true, duration_ms: 0 });
    expect(log.turnEnd('error')).toEqual([{ v: 2, at: 0, type: 'turn.start', steps: [] }, { v: 2, at: 5, type: 'turn.end', duration_ms: 5, outcome: 'error' }]);
  });

  it('shows a stored log without the keys this Mac filed a step\'s folder under, as a new run is written; a workspace a step names stays (UA-555)', () => {
    const start = (workspace: unknown, kind = 'coding') => ({ v: 2, at: 1, type: 'step.start', id: 'code:1', kind, node: 'code', name: 'Code', agent: 'codex', ...(workspace !== undefined && { workspace }) });
    for (const key of ['chat:9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f', 'agent:bundled:codex', 'agent:local-1', '/Users/me/site', '~/code/site']) {
      const shown = JSON.parse(shownActivity(JSON.stringify([start(key), { v: 2, at: 2, type: 'step.coding', id: 'code:1', events: [] }]))!);
      expect(shown).toEqual([start(undefined), { v: 2, at: 2, type: 'step.coding', id: 'code:1', events: [] }]);
    }
    for (const kept of [JSON.stringify([start('website')]), JSON.stringify([start('chat:x', 'llm')]), JSON.stringify([start(undefined)]), '{"not":"a log"}', 'not json']) {
      expect(shownActivity(kept)).toBe(kept);
    }
    expect(shownActivity(null)).toBeNull();
    expect(shownActivity('')).toBe('');
  });

  it('keeps the log whole under the cap, then sheds the coding events\' texts, then the oldest batches', () => {
    const batch = (text: string, n = 1): ActivityEvent => ({ v: 2, at: 1, type: 'step.coding', id: 's:1', node: 's', events: Array.from({ length: n }, (_, i) => ({ seq: i + 1, type: 'command', command: 'ls', text, text_chars: text.length })) });
    const start: ActivityEvent = { v: 2, at: 0, type: 'turn.start' };
    const end: ActivityEvent = { v: 2, at: 2, type: 'turn.end', outcome: 'completed', duration_ms: 2 };
    expect(persistedActivity([])).toBeNull();
    const small = [start, batch('ok'), end];
    expect(persistedActivity(small)).toBe(JSON.stringify(small));
    const texts = [start, batch('t'.repeat(400), 3), end];
    const shed = JSON.parse(persistedActivity(texts, 600)!) as ActivityEvent[];
    expect(shed).toHaveLength(3);
    expect((shed[1].events as Record<string, unknown>[]).every((e) => !('text' in e) && !('text_chars' in e) && e.command === 'ls')).toBe(true);
    const many = [start, ...Array.from({ length: 20 }, () => batch('x', 40)), end];
    const dropped = JSON.parse(persistedActivity(many, 3000)!) as ActivityEvent[];
    expect(dropped[0]).toEqual(start);
    expect(dropped.at(-1)).toEqual(end);
    expect(dropped.length).toBeLessThan(many.length);
    expect(JSON.stringify(dropped).length).toBeLessThanOrEqual(3000);
    expect(MAX_PERSISTED_CHARS).toBe(250_000);
  });
});
