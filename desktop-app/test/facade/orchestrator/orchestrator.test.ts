import { FORWARD_HEADER, FORWARD_STATUS, isForward, needsServer } from '../../../src/facade/handlers/agentNeeds';
import { conversationHandlers } from '../../../src/facade/handlers/conversations';
import { cappedPreference, jobIdFor, mainPath, timeLimitMinutes } from '../../../src/facade/orchestrator/orchestrator';
import type { Job } from '../../../src/runner/job';
import { STOPPED_CODE } from '../../../src/runner/localJobApi';
import { MemoryVault } from '../../../src/runner/secrets';
import { connectorKeys } from '../../helpers/connectorKeys';
import type { Message } from '../../../src/store/buildStore';
import { LOCAL_IDENTITY } from '../handlers/fakeRequest';
import { agentSpec, CACHED_IDENTITY, harness, readFrames, SIGNED_IN_IDENTITY, until, wait, type Frame, type Harness } from './harness';

const CLAUDE = 'bundled:claude-code';
const RUNNER = 'r-1';

const event = (seq: number, fields: Record<string, unknown>) => ({ seq, at: `2026-12-22T12:00:${String(seq).padStart(2, '0')}.000Z`, ...fields });

/** The runner's side of a whole job: start, a few events, finish. */
async function runToTheEnd(t: Harness, job: Job, finalAnswer = 'Added the line.') {
  await t.local.startJob(RUNNER, job.jobId, { folder: '/Users/me/site', agentVersion: '1.0.0', level: 'edit', approval: { source: 'dialog', remember: 'run' } });
  await t.local.sendEvents(RUNNER, job.jobId, [
    event(1, { type: 'message', text: 'Reading the README.' }),
    event(2, { type: 'file_read', path: 'README.md' }),
    event(3, { type: 'command', status: 'finished', command: 'npm test', exitCode: 0, text: 'ok' }),
    event(4, { type: 'file_edit', path: 'README.md' }),
    event(5, { type: 'usage', text: '15 tokens in, 5 out' }),
    event(6, { type: 'final', text: finalAnswer, status: 'ok' }),
  ]);
  await t.local.finish(RUNNER, job.jobId, {
    finalAnswer, exitStatus: 0, diff: 'diff --git a/README.md b/README.md\n+Hello\n', diffTruncated: false,
    filesChanged: [{ path: 'README.md', added: 1, removed: 0 }], git: { repo: true, branch: 'main' },
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
}

const stepTypes = (frames: Frame[]) => frames.filter((f) => f.t === 'ac').map((f) => (f.v as { type: string }).type);
const codingEvents = (frames: Frame[]) => frames.filter((f) => f.t === 'ac' && (f.v as { type: string }).type === 'step.coding').flatMap((f) => (f.v as { events: Record<string, unknown>[] }).events);

describe('the local orchestrator (UA-453)', () => {
  let t: Harness;
  beforeEach(() => {
    t = harness();
  });
  afterEach(() => t.cleanup());

  it('runs a bundled Code agent\'s turn: the conversation, both messages, the job in the server\'s shape and the proxy\'s frames', async () => {
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Add a line to README.md.', generationId: 'gen-1' });
    expect(response.status).toBe(200);
    const conversationId = response.headers.get('X-Conversation-Id')!;
    expect(conversationId).toBeTruthy();
    expect(response.headers.get('X-Message-Id')).toBeTruthy();
    expect(response.headers.get('X-Response-Message-Id')).toBeTruthy();
    expect(response.headers.get('X-Ai-Vendor')).toBe('OPENAI');
    const stream = readFrames(response);

    const job = await t.take();
    expect(job).toMatchObject({
      runId: expect.stringMatching(/^run_[0-9a-f]{32}$/), nodeId: 'code', status: 'running', prompt: 'Add a line to README.md.',
      settings: { agent: 'claude-code', model: null, workspace: `chat:${conversationId}`, maxLevel: null, timeLimitMinutes: 30, outputKey: 'coding_result', stepName: 'Claude Code', agentName: 'Claude Code' },
      preferences: { level: null, source: 'none', conversationId, projectId: null, agentId: null, mcpServers: [] },
    });
    expect(job.jobId).toBe(jobIdFor(job.runId, 'code', 1));
    expect(t.store.job('local', job.jobId)).toMatchObject({ status: 'running', conversationId, agent: 'claude-code', workspace: `chat:${conversationId}` });

    await stream.until((frames) => codingEvents(frames).some((e) => e.phase === 'claimed'));
    expect(stream.frames[0]).toMatchObject({ t: 'run', v: job.runId, s: 0 });
    expect(stepTypes(stream.frames)).toEqual(['turn.start', 'step.start', 'step.coding']);
    expect(stream.activity()[1]).toMatchObject({ type: 'step.start', id: 'code:1', kind: 'coding', node: 'code', name: 'Claude Code', node_type: 'CODING_AGENT', agent: 'claude-code', saves: 'coding_result' });
    expect(stream.activity()[1]).not.toHaveProperty('workspace');
    expect(stream.activity()[0]).toMatchObject({ type: 'turn.start', steps: [{ node: 'code', name: 'Claude Code', kind: 'coding' }] });

    await runToTheEnd(t, job);
    await stream.done;
    expect(stream.failure).toBeNull();
    const seqs = stream.frames.map((f) => f.s);
    expect(seqs.slice(0, -1)).toEqual(seqs.slice(0, -1).map((_, i) => i));
    expect(seqs.at(-1)).toBe(seqs.at(-2));
    expect(codingEvents(stream.frames).map((e) => [e.seq, e.type])).toEqual([[-1, 'phase'], [0, 'phase'], [1, 'message'], [2, 'file_read'], [3, 'command'], [4, 'file_edit'], [5, 'usage'], [6, 'final']]);
    expect(codingEvents(stream.frames)[4]).toEqual({ seq: 3, at: '2026-12-22T12:00:03.000Z', type: 'command', status: 'finished', command: 'npm test', exitCode: 0, text: 'ok' });
    const end = stream.activity().find((e) => e.type === 'step.end')!;
    expect(end).toMatchObject({ id: 'code:1', kind: 'coding', node: 'code', name: 'Claude Code', job: job.jobId, agent: 'claude-code', exit_status: 0, files_changed: [{ path: 'README.md', added: 1, removed: 0 }], usage: { inputTokens: 10 }, diff_truncated: false, response: 'Added the line.' });
    expect(stream.of('c')).toEqual([expect.objectContaining({ v: 'Added the line.' })]);
    expect(stream.frames.at(-2)).toMatchObject({ t: 'ac', v: expect.objectContaining({ type: 'turn.end', outcome: 'completed' }) });
    expect(stream.frames.at(-1)).toEqual({ t: 'done', status: 'ok', s: seqs.at(-2) });
    expect(stream.frames.indexOf(stream.of('c')[0])).toBeGreaterThan(stream.frames.indexOf(stream.frames.find((f) => (f.v as { type?: string })?.type === 'step.end')!));

    const messages = t.store.messages('local', conversationId);
    expect(messages.map((m) => [m.role, m.content])).toEqual([['user', 'Add a line to README.md.'], ['assistant', 'Added the line.']]);
    expect(messages[0].id).toBe(response.headers.get('X-Message-Id'));
    expect(messages[1]).toMatchObject({ id: response.headers.get('X-Response-Message-Id'), previousMessageId: messages[0].id, aiVendor: 'OPENAI', model: 'gpt-5.4-nano' });
    expect(JSON.parse(messages[1].activityJson!)).toEqual(stream.activity());
    expect(t.store.conversation('local', conversationId)).toMatchObject({ agentId: CLAUDE, vendors: ['OPENAI'] });
    expect(t.store.job('local', job.jobId)).toMatchObject({ status: 'finished', finalAnswer: 'Added the line.', exitStatus: 0, folder: '/Users/me/site' });
    expect(t.orchestrator.activeRun(conversationId)).toBeNull();
  });

  it('continues a conversation: the next turn follows the last message and keeps the workspace its first job got', async () => {
    const first = await t.generate({ agentId: CLAUDE, prompt: 'First.' });
    const conversationId = first.headers.get('X-Conversation-Id')!;
    const firstStream = readFrames(first);
    await runToTheEnd(t, await t.take(), 'One.');
    await firstStream.done;
    expect(t.orchestrator.activeRun(conversationId)).toBeNull();

    const second = await t.generate({ agentId: CLAUDE, prompt: 'Second.', conversationId, workspace: undefined });
    expect(second.headers.get('X-Conversation-Id')).toBe(conversationId);
    expect(t.orchestrator.activeRun(conversationId)).toMatchObject({ runId: expect.stringMatching(/^run_/), responseMessageId: second.headers.get('X-Response-Message-Id') });
    const secondStream = readFrames(second);
    const job = await t.take();
    expect(job.settings.workspace).toBe(`chat:${conversationId}`);
    expect(job.preferences?.conversationId).toBe(conversationId);
    await runToTheEnd(t, job, 'Two.');
    await secondStream.done;
    const messages = t.store.messages('local', conversationId);
    expect(messages.map((m) => m.content)).toEqual(['First.', 'One.', 'Second.', 'Two.']);
    expect(messages[2].previousMessageId).toBe(messages[1].id);
    expect(t.store.listConversations('local').items).toHaveLength(1);

    const gone = await t.generate({ agentId: CLAUDE, prompt: 'Third.', conversationId: 'not-mine' });
    expect(gone.status).toBe(403);
    expect(await gone.json()).toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('names a step as the server\'s recorder does: the workspace the agent names, never the key this Mac files a folder under (UA-555)', async () => {
    const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    // The recorder's step start for a coding node (activity/recorder.py): agent, workspace and model from the step's config, as written.
    const serverStart = (config: Record<string, unknown>) => Object.fromEntries(['agent', 'workspace', 'model'].filter((key) => typeof config[key] === 'string' && config[key]).map((key) => [key, config[key]]));
    const labelled = (start: Record<string, unknown>) => ({ agent: start.agent, workspace: start.workspace, model: start.model });

    // A bundled agent's placeholder: the job runs in the chat's folder, the step names the agent alone.
    for (const workspace of [undefined, '/Users/me/site']) {
      const response = await t.generate({ agentId: CLAUDE, prompt: `Go ${workspace ?? 'here'}.`, workspace });
      const conversationId = response.headers.get('X-Conversation-Id')!;
      const stream = readFrames(response);
      const job = await t.take();
      expect(job.settings.workspace).toBe(workspace ?? `chat:${conversationId}`);
      await stream.until((frames) => stepTypes(frames).includes('step.start'));
      const start = stream.activity().find((e) => e.type === 'step.start')!;
      expect(labelled(start)).toEqual({ agent: 'claude-code', workspace: undefined, model: undefined });
      expect(JSON.stringify([start, stream.activity()[0]])).not.toMatch(UUID);
      expect(JSON.stringify(start)).not.toMatch(/chat:|agent:|\/Users\//);
      await runToTheEnd(t, job);
      await stream.done;
      const saved = t.store.messages('local', conversationId).find((m) => m.role === 'assistant')!;
      const savedStart = (JSON.parse(saved.activityJson!) as Record<string, unknown>[]).find((e) => e.type === 'step.start')!;
      expect(savedStart).not.toHaveProperty('workspace');
    }

    // A step that names its workspace reads as the same step run on the server: the recorder's fields, value for value.
    const config = { agent: 'claude-code', workspace: 'website', model: 'haiku', input_template: 'Carry out this plan:\n{original_query}', time_limit_minutes: 30, output_key: 'coding_result' };
    const named = agentSpec('local-website', [{ nodeId: 'coder', name: 'Fix it on the Mac', config }]);
    t.addAgent('local', named);
    const response = await t.generate({ agentId: named.graphId, prompt: 'Fix it.' });
    const stream = readFrames(response);
    const job = await t.take();
    expect(job.settings.workspace).toBe('website');
    await stream.until((frames) => stepTypes(frames).includes('step.start'));
    const start = stream.activity().find((e) => e.type === 'step.start')!;
    expect(labelled(start)).toEqual({ model: undefined, ...serverStart(config) });
    expect(start).toMatchObject({ name: 'Fix it on the Mac', agent: 'claude-code', workspace: 'website', model: 'haiku' });
    expect(JSON.stringify(start)).not.toMatch(UUID);
    await runToTheEnd(t, job);
    await stream.done;
  });

  it('takes the composer\'s folder pick as the workspace, and puts a new chat in the project named', async () => {
    const project = t.store.createProject('local', 'Site');
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Go.', workspace: '/Users/me/site', projectId: project.id });
    readFrames(response);
    const job = await t.take();
    expect(job.settings.workspace).toBe('/Users/me/site');
    expect(job.preferences?.projectId).toBe(project.id);
    expect(t.store.conversation('local', response.headers.get('X-Conversation-Id')!)?.projectId).toBe(project.id);
  });

  it('resolves the level from the chat, then the project, else asks; a Try it run takes the agent\'s; the step\'s maximum caps it', async () => {
    const project = t.store.createProject('local', 'Site');
    const conversation = t.store.createConversation('local', { projectId: project.id });
    t.store.savePreference('local', { scope: 'project', id: project.id, level: 'edit_and_run' });
    readFrames(await t.generate({ agentId: CLAUDE, prompt: 'A.', conversationId: conversation.id }));
    expect((await t.take()).preferences).toMatchObject({ level: 'edit_and_run', source: 'project', conversationId: conversation.id, projectId: project.id });

    t.store.savePreference('local', { scope: 'chat', id: conversation.id, level: 'read' });
    readFrames(await t.generate({ agentId: CLAUDE, prompt: 'B.', conversationId: conversation.id }));
    expect((await t.take()).preferences).toMatchObject({ level: 'read', source: 'chat' });

    const capped = agentSpec('local-capped', [{ nodeId: 'n1', config: { agent: 'codex', workspace: 'w', input_template: '{original_query}', max_level: 'edit' } }]);
    t.addAgent('local', capped);
    t.store.savePreference('local', { scope: 'chat', id: conversation.id, level: 'edit_and_run' });
    readFrames(await t.generate({ agentId: capped.graphId, prompt: 'C.', conversationId: conversation.id }));
    expect((await t.take())).toMatchObject({ settings: { maxLevel: 'edit', workspace: 'w' }, preferences: { level: 'edit', source: 'step' } });

    t.store.savePreference('local', { scope: 'agent', id: capped.graphId, level: 'read' });
    const tryIt = await t.generate({ agentId: capped.graphId, prompt: 'D.', testRun: true });
    expect(tryIt.headers.get('X-Conversation-Id')).toBeNull();
    const stream = readFrames(tryIt);
    const job = await t.take();
    expect(job.preferences).toMatchObject({ level: 'read', source: 'agent', agentId: capped.graphId, conversationId: null });
    await runToTheEnd(t, job);
    await stream.done;
    expect(stream.frames.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    expect(t.store.listConversations('local').items.map((c) => c.id)).toEqual([conversation.id]);
    expect(t.store.messages('local', conversation.id).filter((m) => m.role === 'assistant')).toHaveLength(0);

    expect(cappedPreference({ level: 'bogus', source: 'chat', conversationId: 'c', projectId: null, agentId: null }, 'edit', [])).toMatchObject({ level: null, source: 'none' });
  });

  it('parks the stream on a coding agent\'s question, answers it on the resume route, and goes on', async () => {
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Ask me.' });
    const conversationId = response.headers.get('X-Conversation-Id')!;
    const stream = readFrames(response);
    const job = await t.take();
    await t.local.startJob(RUNNER, job.jobId, { folder: '/x', level: 'edit' });
    const asked = await t.local.askQuestion(RUNNER, job.jobId, { type: 'coding_question', request_id: 'tu_1:0', prompt: 'Which port?', tool: 'AskUserQuestion', options: [{ label: '3000' }, { label: '3500' }], multiSelect: false });
    const { questionId } = asked.body as { questionId: string };
    await t.local.sendEvents(RUNNER, job.jobId, [event(1, { type: 'question', status: 'asked', text: 'Which port?' })]);
    const poll = t.local.questionAnswer(RUNNER, job.jobId, questionId, 25);

    await stream.until((frames) => frames.some((f) => f.t === 'ai'));
    const ai = stream.of('ai')[0];
    expect(ai.v).toEqual({ type: 'coding_question', request_id: 'tu_1:0', prompt: 'Which port?', tool: 'AskUserQuestion', options: [{ label: '3000' }, { label: '3500' }], multiSelect: false, run_id: job.runId, node: 'code', job: job.jobId });

    const unknown = await t.handlers['runs.resume'](t.request({ method: 'POST', path: '/v1/runs/run_x/resume', body: { reply: '3500' } }), { runId: 'run_x' });
    expect(unknown.status).toBe(404);
    const bad = await t.handlers['runs.resume'](t.request({ method: 'POST', path: `/v1/runs/${job.runId}/resume`, body: {} }), { runId: job.runId });
    expect(bad.status).toBe(400);
    const resumed = await t.handlers['runs.resume'](t.request({ method: 'POST', path: `/v1/runs/${job.runId}/resume`, body: { reply: '3500', selections: ['3500'], request_id: 'tu_1:0' } }), { runId: job.runId });
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toEqual({ resumed: true });
    const answer = await poll;
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ reply: '3500', selections: ['3500'] });
    const nothingOpen = await t.handlers['runs.resume'](t.request({ method: 'POST', path: `/v1/runs/${job.runId}/resume`, body: { reply: 'again' } }), { runId: job.runId });
    expect(nothingOpen.status).toBe(409);
    expect(await nothingOpen.json()).toEqual({ resumed: false });

    await t.local.sendEvents(RUNNER, job.jobId, [event(2, { type: 'question', status: 'answered', text: 'Which port?', answer: '3500' }), event(3, { type: 'final', text: 'Set to 3500.', status: 'ok' })]);
    await t.local.finish(RUNNER, job.jobId, { finalAnswer: 'Set to 3500.', exitStatus: 0, diff: '', filesChanged: [] });
    await stream.done;
    expect(stream.failure).toBeNull();
    expect(codingEvents(stream.frames).filter((e) => e.type === 'question')).toEqual([
      { seq: 1, at: '2026-12-22T12:00:01.000Z', type: 'question', status: 'asked', text: 'Which port?' },
      { seq: 2, at: '2026-12-22T12:00:02.000Z', type: 'question', status: 'answered', text: 'Which port?', answer: '3500' },
    ]);
    expect(stream.frames.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    const saved = t.store.messages('local', conversationId).find((m) => m.role === 'assistant')!;
    expect(JSON.parse(saved.activityJson!).some((e: { type: string; events?: { status: string }[] }) => e.type === 'step.coding' && e.events?.some((c) => c.status === 'answered'))).toBe(true);
  });

  it('answers the newest open question when the reply names none', async () => {
    readFrames(await t.generate({ agentId: CLAUDE, prompt: 'Ask twice.' }));
    const job = await t.take();
    await t.local.startJob(RUNNER, job.jobId, { folder: '/x' });
    await t.local.askQuestion(RUNNER, job.jobId, { type: 'coding_question', request_id: 'first', prompt: 'One?' });
    await wait(2);
    const second = (await t.local.askQuestion(RUNNER, job.jobId, { type: 'coding_question', request_id: 'second', prompt: 'Two?' })).body as { questionId: string };
    const resumed = await t.handlers['runs.resume'](t.request({ method: 'POST', path: `/v1/runs/${job.runId}/resume`, body: { reply: 'yes' } }), { runId: job.runId });
    expect(resumed.status).toBe(200);
    expect((await t.local.questionAnswer(RUNNER, job.jobId, second.questionId, 0)).status).toBe(200);
    expect(t.local.openQuestions(job.jobId).map((q) => q.requestId)).toEqual(['first']);
  });

  it('cancels: the job stops, the CLI is told to end, the open question is withdrawn, the stream ends cancelled and the reply is kept', async () => {
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Stop me.', generationId: 'gen-stop' });
    const conversationId = response.headers.get('X-Conversation-Id')!;
    const stream = readFrames(response);
    const job = await t.take();
    await t.local.startJob(RUNNER, job.jobId, { folder: '/x' });
    const { questionId } = (await t.local.askQuestion(RUNNER, job.jobId, { type: 'coding_question', request_id: 'q', prompt: 'Go on?' })).body as { questionId: string };
    const poll = t.local.questionAnswer(RUNNER, job.jobId, questionId, 25);
    await stream.until((frames) => frames.some((f) => f.t === 'ai'));

    const cancel = await t.handlers['generate.cancel'](t.request({ method: 'POST', path: '/v1/generations/cancel', query: { responseMessageId: 'gen-stop' } }), {});
    expect(await cancel.json()).toEqual({ cancelled: true });
    expect(t.stopped).toEqual([job.jobId]);
    expect((await poll).status).toBe(410);
    await stream.done;
    expect(stream.frames.at(-2)).toMatchObject({ t: 'ac', v: expect.objectContaining({ type: 'step.end', id: 'code:1', interrupted: true }) });
    expect(stream.frames.at(-1)).toMatchObject({ t: 'done', status: 'cancelled' });
    expect(t.store.job('local', job.jobId)).toMatchObject({ status: 'stopped', errorCode: STOPPED_CODE });
    expect(t.store.questions('local', job.jobId).map((q) => q.status)).toEqual(['withdrawn']);
    const saved = t.store.messages('local', conversationId).find((m) => m.role === 'assistant')!;
    expect(saved.content).toBe('');
    expect(JSON.parse(saved.activityJson!).at(-1)).toMatchObject({ type: 'step.end', interrupted: true });
    expect((await t.local.finish(RUNNER, job.jobId, {})).status).toBe(409);
    const again = await t.handlers['generate.cancel'](t.request({ method: 'POST', path: '/v1/generations/cancel', query: { responseMessageId: 'gen-stop' } }), {});
    expect(await again.json()).toEqual({ cancelled: false });
    const missing = await t.handlers['generate.cancel'](t.request({ method: 'POST', path: '/v1/generations/cancel' }), {});
    expect(missing.status).toBe(400);
  });

  it('cancels by the response message id too, a job still queued included', async () => {
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Queued.' });
    const stream = readFrames(response);
    const responseMessageId = response.headers.get('X-Response-Message-Id')!;
    expect(t.orchestrator.cancel(responseMessageId)).toBe(true);
    await stream.done;
    expect(stream.frames.at(-1)).toMatchObject({ t: 'done', status: 'cancelled' });
    expect((await t.local.nextJob(RUNNER, 0)).status).toBe(204);
    expect(t.store.jobs('local').map((j) => j.status)).toEqual(['stopped']);
  });

  it('enforces the step\'s time limit: the job stops and the step fails with the existing code', async () => {
    t.cleanup();
    t = harness({ timeLimitMs: () => 40 });
    const slow = agentSpec('local-slow', [{ nodeId: 'n1', config: { agent: 'codex', workspace: 'w', input_template: '{original_query}', time_limit_minutes: 90 } }]);
    t.addAgent('local', slow);
    const response = await t.generate({ agentId: slow.graphId, prompt: 'Take forever.' });
    const stream = readFrames(response);
    const job = await t.take();
    expect(job.settings.timeLimitMinutes).toBe(60);
    await t.local.startJob(RUNNER, job.jobId, { folder: '/x' });
    const { questionId } = (await t.local.askQuestion(RUNNER, job.jobId, { type: 'coding_question', request_id: 'q', prompt: '?' })).body as { questionId: string };
    await stream.done;
    expect(stream.failure).toBeNull();
    expect(t.stopped).toEqual([job.jobId]);
    expect(stream.of('err')).toEqual([expect.objectContaining({ v: "The coding agent didn't finish within its 60-minute time limit.", c: 'CODING_AGENT_TIME_LIMIT', p: { minutes: '60', job: job.jobId } })]);
    expect(stream.activity().find((e) => e.type === 'step.end')).toMatchObject({ error_code: 'CODING_AGENT_TIME_LIMIT', error_params: { minutes: '60', job: job.jobId } });
    expect(stream.activity().at(-1)).toMatchObject({ type: 'turn.end', outcome: 'error' });
    expect(stream.frames.at(-1)).toMatchObject({ t: 'done', status: 'error', m: "The coding agent didn't finish within its 60-minute time limit.", c: 'CODING_AGENT_TIME_LIMIT', p: { minutes: '60', job: job.jobId } });
    expect(t.store.job('local', job.jobId)).toMatchObject({ status: 'stopped', errorCode: 'CODING_AGENT_TIME_LIMIT' });
    expect((await t.local.questionAnswer(RUNNER, job.jobId, questionId, 0)).status).toBe(410);
    expect(timeLimitMinutes({})).toBe(30);
    expect(timeLimitMinutes({ time_limit_minutes: 'x' })).toBe(30);
    expect(timeLimitMinutes({ time_limit_minutes: 0 })).toBe(30);
    expect(timeLimitMinutes({ time_limit_minutes: -4 })).toBe(1);
    expect(timeLimitMinutes({ time_limit_minutes: '45' })).toBe(45);
  });

  it('fails the turn when the runner fails the job, with the runner\'s code, or CODING_AGENT_FAILED for one it doesn\'t know', async () => {
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Break.' });
    const conversationId = response.headers.get('X-Conversation-Id')!;
    const stream = readFrames(response);
    const job = await t.take();
    await t.local.fail(RUNNER, job.jobId, 'CODING_AGENT_CLI_MISSING', { agent: 'Claude Code' });
    await stream.done;
    expect(stream.of('err')).toEqual([expect.objectContaining({ v: "Claude Code isn't installed on this Mac.", c: 'CODING_AGENT_CLI_MISSING', p: { agent: 'Claude Code', job: job.jobId } })]);
    expect(stream.frames.at(-1)).toMatchObject({ t: 'done', status: 'error', c: 'CODING_AGENT_CLI_MISSING' });
    expect(stream.of('c')).toEqual([]);
    const saved = t.store.messages('local', conversationId).find((m) => m.role === 'assistant')!;
    expect(saved.content).toBe('');
    expect(JSON.parse(saved.activityJson!).map((e: { type: string }) => e.type)).toEqual(['turn.start', 'step.start', 'step.coding', 'step.end', 'turn.end']);
    // The history read shows the failure the way the proxy's does: the message carries the stream's error.
    expect(JSON.parse(saved.errorJson!)).toEqual({ error: "Claude Code isn't installed on this Mac.", code: 'CODING_AGENT_CLI_MISSING', params: { agent: 'Claude Code', job: job.jobId } });
    const history = await conversationHandlers(t.store)['conversations.get'](t.request({ method: 'GET', path: '/v1/chat', query: { conversationId } }), {});
    const turns = ((await history.json()) as { promptAndResponseList: { responses: { messageId: string; text: string; error: unknown }[] }[] }).promptAndResponseList;
    expect(turns[0].responses[0]).toMatchObject({ messageId: saved.id, text: '', error: { code: 'CODING_AGENT_CLI_MISSING', params: { agent: 'Claude Code', job: job.jobId } } });

    const other = readFrames(await t.generate({ agentId: CLAUDE, prompt: 'Break again.' }));
    await t.local.fail(RUNNER, (await t.take()).jobId, 'SOMETHING_ELSE', {});
    await other.done;
    expect(other.of('err')[0]).toMatchObject({ c: 'CODING_AGENT_FAILED', v: 'The coding agent stopped with an error.' });
  });

  it('reattaches from a sequence and follows the live job; a reattach past an open question replays the question first', async () => {
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Reload me.' });
    const conversationId = response.headers.get('X-Conversation-Id')!;
    const live = readFrames(response);
    const job = await t.take();
    await t.local.startJob(RUNNER, job.jobId, { folder: '/x' });
    await t.local.sendEvents(RUNNER, job.jobId, [event(1, { type: 'message', text: 'one' }), event(2, { type: 'message', text: 'two' })]);
    await live.until((frames) => codingEvents(frames).some((e) => e.seq === 2));
    const fromSeq = live.frames[2].s as number;

    const reattach = (seq: number, runId = job.runId, conversation: string | null = conversationId) => t.handlers['runs.reattach'](
      t.request({ path: `/v1/runs/${runId}/stream`, query: { ...(conversation && { conversationId: conversation }), fromSeq: String(seq) } }), { runId },
    );
    expect((await reattach(0, 'run_nope')).status).toBe(404);
    expect((await reattach(0, job.runId, 'other-chat')).status).toBe(403);
    const replay = readFrames(await reattach(fromSeq));
    await replay.until((frames) => frames.length >= 2);
    expect(replay.frames[0]).toMatchObject({ t: 'run', v: job.runId, s: fromSeq });
    await replay.until((frames) => frames.length === 1 + live.frames.length - 3);
    expect(replay.frames.slice(1)).toEqual(live.frames.slice(3));

    await t.local.askQuestion(RUNNER, job.jobId, { type: 'coding_question', request_id: 'q', prompt: 'Go on?' });
    await live.until((frames) => frames.some((f) => f.t === 'ai'));
    const aiSeq = live.of('ai')[0].s as number;
    const past = readFrames(await reattach(aiSeq));
    await past.until((frames) => frames.length >= 2);
    expect(past.frames[1]).toEqual(live.of('ai')[0]);
    const before = readFrames(await reattach(aiSeq - 1));
    await before.until((frames) => frames.length >= 2);
    expect(before.frames[1]).toEqual(live.of('ai')[0]);
    expect(before.frames.filter((f) => f.t === 'ai')).toHaveLength(1);

    t.local.answer(job.jobId, 'q', 'yes');
    const after = readFrames(await reattach(aiSeq));
    await wait(20);
    expect(after.frames.filter((f) => f.t === 'ai')).toHaveLength(0);

    await t.local.sendEvents(RUNNER, job.jobId, [event(3, { type: 'final', text: 'Done.', status: 'ok' })]);
    await t.local.finish(RUNNER, job.jobId, { finalAnswer: 'Done.', exitStatus: 0, diff: '', filesChanged: [] });
    await Promise.all([live.done, replay.done, past.done, before.done, after.done]);
    for (const stream of [live, replay, past, before, after]) {
      expect(stream.failure).toBeNull();
      expect(stream.frames.at(-1)).toMatchObject({ t: 'done', status: 'ok', s: live.frames.at(-2)!.s });
    }
    expect(replay.frames.slice(1)).toEqual(live.frames.slice(3));
    expect((await reattach(0)).status).toBe(404);
  });

  it('runs one job per turn whatever the vendors: a second request for the same prompt gets the one-model answer', async () => {
    const first = await t.generate({ agentId: CLAUDE, prompt: 'Same prompt.', vendor: 'OPENAI' });
    const conversationId = first.headers.get('X-Conversation-Id')!;
    const firstStream = readFrames(first);
    const second = await t.generate({ agentId: CLAUDE, prompt: 'Same prompt.', vendor: 'ANTHROPIC', conversationId });
    expect(second.headers.get('X-Conversation-Id')).toBe(conversationId);
    expect(second.headers.get('X-Ai-Vendor')).toBe('ANTHROPIC');
    const secondStream = readFrames(second);
    await secondStream.done;
    expect(secondStream.frames.map((f) => f.t)).toEqual(['run', 'err', 'done']);
    expect(secondStream.of('err')[0]).toMatchObject({ c: 'CODING_AGENT_ONE_MODEL' });
    expect(secondStream.frames.at(-1)).toMatchObject({ t: 'done', status: 'error', c: 'CODING_AGENT_ONE_MODEL' });
    expect(t.store.jobs('local')).toHaveLength(1);
    expect(t.store.messages('local', conversationId).map((m) => m.role)).toEqual(['user']);
    await runToTheEnd(t, await t.take());
    await firstStream.done;
    expect((await t.local.nextJob(RUNNER, 0)).status).toBe(204);
    expect(t.store.messages('local', conversationId).map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('runs several coding steps in order, each step\'s Response in the next template, and answers with the last', async () => {
    const two = agentSpec('local-two', [
      { nodeId: 'plan', name: 'Plan', config: { agent: 'codex', workspace: 'site', input_template: 'Plan: {original_query}', output_key: 'plan' } },
      { nodeId: 'build', name: 'Build', config: { agent: 'claude-code', workspace: 'site', input_template: 'Follow the plan.\n\n{?plan}Plan:\n{plan}\n\n{/plan}Task: {original_query}' } },
    ], 'Plan then build');
    t.addAgent('local', two);
    const response = await t.generate({ agentId: two.graphId, prompt: 'Add a page.' });
    const conversationId = response.headers.get('X-Conversation-Id')!;
    const stream = readFrames(response);
    const plan = await t.take();
    expect(plan).toMatchObject({ nodeId: 'plan', prompt: 'Plan: Add a page.', settings: { agent: 'codex', stepName: 'Plan', agentName: 'Plan then build', outputKey: 'plan' } });
    expect((await t.local.nextJob(RUNNER, 0)).status).toBe(204);
    await runToTheEnd(t, plan, '1. Make the page.');
    const build = await t.take();
    expect(build).toMatchObject({ nodeId: 'build', prompt: 'Follow the plan.\n\nPlan:\n1. Make the page.\n\nTask: Add a page.', settings: { agent: 'claude-code', outputKey: 'coding_result' } });
    expect(build.runId).toBe(plan.runId);
    expect(build.jobId).toBe(jobIdFor(plan.runId, 'build', 1));
    await runToTheEnd(t, build, 'Page added.');
    await stream.done;
    expect(stream.failure).toBeNull();
    expect(stream.activity()[0]).toMatchObject({ type: 'turn.start', steps: [{ node: 'plan', name: 'Plan', kind: 'coding' }, { node: 'build', name: 'Build', kind: 'coding' }] });
    expect(stream.activity().filter((e) => e.type === 'step.start').map((e) => e.id)).toEqual(['plan:1', 'build:1']);
    expect(stream.activity().filter((e) => e.type === 'step.end').map((e) => e.response)).toEqual(['1. Make the page.', 'Page added.']);
    expect(stream.of('c').map((f) => f.v)).toEqual(['Page added.']);
    expect(t.store.messages('local', conversationId).at(-1)?.content).toBe('Page added.');
  });

  it('stops at the first failing step', async () => {
    const two = agentSpec('local-two-fail', [{ nodeId: 'a', config: { agent: 'codex', workspace: 'w' } }, { nodeId: 'b', config: { agent: 'codex', workspace: 'w' } }]);
    t.addAgent('local', two);
    const stream = readFrames(await t.generate({ agentId: two.graphId, prompt: 'x' }));
    await t.local.fail(RUNNER, (await t.take()).jobId, 'CODING_AGENT_NOT_APPROVED', {});
    await stream.done;
    expect((await t.local.nextJob(RUNNER, 0)).status).toBe(204);
    expect(stream.activity().filter((e) => e.type === 'step.start')).toHaveLength(1);
    expect(stream.frames.at(-1)).toMatchObject({ t: 'done', status: 'error', c: 'CODING_AGENT_NOT_APPROVED' });
  });

  it('follows the main path only: the first edge out of each node, to the end', () => {
    const agent = agentSpec('p', [{ nodeId: 'a' }, { nodeId: 'b' }]);
    expect(mainPath(agent).map((n) => n.nodeId)).toEqual(['a', 'b']);
    expect(mainPath({ ...agent, edges: 'not json' }).map((n) => n.nodeId)).toEqual(['a']);
    expect(mainPath({ ...agent, edges: JSON.stringify({ edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] }) }).map((n) => n.nodeId)).toEqual(['a', 'b']);
  });

  describe('refusals (UA-454)', () => {
    const llmOnly = agentSpec('acct-llm', [{ nodeId: 'llm', nodeType: 'LLM', config: { input_template: '{query}' } }]);
    const codingAndLlm = agentSpec('acct-mixed', [{ nodeId: 'code', config: { agent: 'codex', workspace: 'w' } }, { nodeId: 'llm', nodeType: 'LLM', config: {} }]);
    const codingOnly = agentSpec('local-coding', [{ nodeId: 'code', config: { agent: 'codex', workspace: 'w', input_template: '{original_query}' } }]);

    /** An agent's id is one across partitions in the store, so each partition gets its own copy. */
    function agentIn(partition: string, agent: ReturnType<typeof agentSpec>): string {
      const copy = { ...agent, graphId: `${agent.graphId}-${partition}` };
      t.addAgent(partition, copy);
      return copy.graphId;
    }

    function nothingWritten(partition: string) {
      expect(t.store.listConversations(partition).items).toEqual([]);
      expect(t.store.jobs(partition)).toEqual([]);
      expect(t.store.raw('select count(*) as n from build_messages')[0].n).toBe(0);
    }

    it.each([
      ['coding + LLM', codingAndLlm, 'steps'],
      ['LLM only', llmOnly, 'steps'],
    ])('%s: refused under local (401 LOGIN_REQUIRED) and cached (503 OFFLINE) with the feature, forwarded when signed in; nothing written', async (_name, agent, feature) => {
      for (const [identity, partition, status, code] of [[LOCAL_IDENTITY, 'local', 401, 'LOGIN_REQUIRED'], [CACHED_IDENTITY, 'cust_1', 503, 'OFFLINE']] as const) {
        const agentId = agentIn(partition, agent);
        const response = await t.generate({ agentId, prompt: 'Hi', identity });
        expect(response.status).toBe(status);
        const body = JSON.parse((await response.text()).trim());
        expect(body).toEqual({ t: 'done', status: 'error', m: expect.stringContaining(feature), c: code, p: { feature }, error: body.m, code, params: { feature } });
        nothingWritten(partition);
      }
      const forwarded = await t.generate({ agentId: `${agent.graphId}-cust_1`, prompt: 'Hi', identity: SIGNED_IN_IDENTITY });
      expect(forwarded.status).toBe(FORWARD_STATUS);
      expect(forwarded.headers.get(FORWARD_HEADER)).toBe('1');
      expect(isForward(forwarded)).toBe(true);
      nothingWritten('cust_1');
    });

    it('coding only: runs under every identity, signed in included', async () => {
      for (const [identity, partition] of [[LOCAL_IDENTITY, 'local'], [CACHED_IDENTITY, 'cust_1'], [SIGNED_IN_IDENTITY, 'cust_1']] as const) {
        const agentId = agentIn(partition, codingOnly);
        const response = await t.generate({ agentId, prompt: 'Go', identity });
        expect(response.status).toBe(200);
        const stream = readFrames(response);
        const job = await t.take();
        expect(t.store.job(partition, job.jobId)).not.toBeNull();
        await runToTheEnd(t, job);
        await stream.done;
        expect(stream.frames.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
      }
      const bundled = await t.generate({ agentId: CLAUDE, prompt: 'Go', identity: SIGNED_IN_IDENTITY });
      expect(bundled.status).toBe(200);
      readFrames(bundled);
      await t.take();
    });

    it('coding with a remote connector: forwarded when signed in; run with the connector left out, and said so first, otherwise', async () => {
      for (const [identity, partition, reason] of [[LOCAL_IDENTITY, 'local', 'it needs the account'], [CACHED_IDENTITY, 'cust_1', "you're offline"]] as const) {
        const agentId = agentIn(partition, codingOnly);
        const server = t.store.createLocalServer(partition, { name: 'files', command: 'npx', args: ['files-mcp'], secretNames: [] });
        const conversation = t.store.createConversation(partition);
        t.store.savePreference(partition, { scope: 'chat', id: conversation.id, level: 'edit', mcpServers: [{ kind: 'connector', id: 'github' }, { kind: 'local', id: server.id }] });
        expect(needsServer(codingOnly, { mcpServers: t.store.preference(partition, 'chat', conversation.id)!.mcpServers })).toBe('connectors');
        const response = await t.generate({ agentId, prompt: 'Go', identity, conversationId: conversation.id });
        expect(response.status).toBe(200);
        const stream = readFrames(response);
        const job = await t.take();
        expect(job.preferences?.mcpServers).toEqual([{ kind: 'local', id: server.id, name: 'files', command: 'npx', args: ['files-mcp'], secretNames: [] }]);
        await stream.until((frames) => stepTypes(frames).includes('step.coding'));
        expect(stepTypes(stream.frames).slice(0, 3)).toEqual(['turn.start', 'step.start', 'step.coding']);
        expect(codingEvents(stream.frames)[0]).toEqual({ seq: -2, type: 'message', text: `The connector github is left out of this run: ${reason}.` });
        await runToTheEnd(t, job);
        await stream.done;
      }
      const conversation = t.store.createConversation('cust_1');
      t.store.savePreference('cust_1', { scope: 'chat', id: conversation.id, level: 'edit', mcpServers: [{ kind: 'connector', id: 'github' }] });
      const forwarded = await t.generate({ agentId: `${codingOnly.graphId}-cust_1`, prompt: 'Go', identity: SIGNED_IN_IDENTITY, conversationId: conversation.id });
      expect(isForward(forwarded)).toBe(true);
      expect(t.store.messages('cust_1', conversation.id)).toEqual([]);
    });

    it("coding with a connector this Mac holds: run with it, as This Mac and signed in, and one without its key here is left out, said so (UA-570)", async () => {
      t.cleanup();
      const vault = new MemoryVault();
      t = harness({}, connectorKeys(vault));
      for (const partition of ['local', 'cust_1']) await connectorKeys(vault).set(partition, 'WIKI', { token: 'x' });
      // Another account's key of that name makes no connector of these this Mac's.
      await connectorKeys(vault).set('cust_2', 'NOTES', { token: 'x' });
      for (const [identity, partition] of [[LOCAL_IDENTITY, 'local'], [SIGNED_IN_IDENTITY, 'cust_1']] as const) {
        const agentId = agentIn(partition, codingOnly);
        t.store.putConnector(partition, { id: 'wiki', kind: 'mcp', label: 'Wiki', ref: 'https://wiki.example/mcp', credentialRef: 'WIKI', tools: [{ name: 'ask', description: '' }] });
        t.store.putConnector(partition, { id: 'notes', kind: 'mcp', label: 'Notes', ref: 'https://notes.example/mcp', credentialRef: 'NOTES', tools: [{ name: 'find', description: '' }] });
        const conversation = t.store.createConversation(partition);
        t.store.savePreference(partition, { scope: 'chat', id: conversation.id, level: 'edit', mcpServers: [{ kind: 'connector', id: 'wiki' }] });
        const response = await t.generate({ agentId, prompt: 'Go', identity, conversationId: conversation.id });
        expect([partition, isForward(response)]).toEqual([partition, false]);
        const stream = readFrames(response);
        const job = await t.take();
        expect(job.preferences?.mcpServers).toEqual([{ kind: 'connector', id: 'wiki', name: 'Wiki' }]);
        await runToTheEnd(t, job);
        await stream.done;
        expect(codingEvents(stream.frames).filter((e) => String(e.text).includes('left out'))).toEqual([]);
      }
      const conversation = t.store.createConversation('local');
      t.store.savePreference('local', { scope: 'chat', id: conversation.id, level: 'edit', mcpServers: [{ kind: 'connector', id: 'notes' }, { kind: 'connector', id: 'wiki' }] });
      const response = await t.generate({ agentId: agentIn('local', codingOnly), prompt: 'Go', conversationId: conversation.id });
      const stream = readFrames(response);
      const job = await t.take();
      expect(job.preferences?.mcpServers).toEqual([{ kind: 'connector', id: 'wiki', name: 'Wiki' }]);
      await stream.until((frames) => stepTypes(frames).includes('step.coding'));
      expect(codingEvents(stream.frames)[0]).toEqual({ seq: -2, type: 'message', text: "The connector Notes is left out of this run: its key isn't on this Mac." });
      await runToTheEnd(t, job);
      await stream.done;
      // Signed in, a connector this Mac doesn't hold still sends the turn to the cloud.
      const signedIn = t.store.createConversation('cust_1');
      t.store.savePreference('cust_1', { scope: 'chat', id: signedIn.id, level: 'edit', mcpServers: [{ kind: 'connector', id: 'notes' }] });
      expect(isForward(await t.generate({ agentId: agentIn('cust_1', codingOnly), prompt: 'Go', identity: SIGNED_IN_IDENTITY, conversationId: signedIn.id }))).toBe(true);
    });

    it('an attachment needs the server\'s store', async () => {
      const response = await t.generate({ agentId: CLAUDE, prompt: 'Look', attachments: [{ attachmentId: 'a1' }] });
      expect(response.status).toBe(401);
      expect(JSON.parse(await response.text())).toMatchObject({ c: 'LOGIN_REQUIRED', p: { feature: 'attachments' } });
      expect(isForward(await t.generate({ agentId: CLAUDE, prompt: 'Look', attachments: [{ attachmentId: 'a1' }], identity: SIGNED_IN_IDENTITY }))).toBe(true);
      nothingWritten('local');
      expect(needsServer(codingOnly, { attachments: [{}] })).toBe('attachments');
      expect(needsServer(codingOnly)).toBeNull();
    });

    it('an agent the Mac doesn\'t have, or no agent at all, needs the account', async () => {
      const unknown = await t.generate({ agentId: 'acct-elsewhere', prompt: 'Hi' });
      expect(unknown.status).toBe(401);
      expect(JSON.parse(await unknown.text())).toMatchObject({ c: 'LOGIN_REQUIRED', p: { feature: 'account' } });
      const none = await t.generate({ agentId: '', prompt: 'Hi' });
      expect(JSON.parse(await none.text())).toMatchObject({ c: 'LOGIN_REQUIRED', p: { feature: 'steps' } });
      expect(isForward(await t.generate({ agentId: 'acct-elsewhere', prompt: 'Hi', identity: SIGNED_IN_IDENTITY }))).toBe(true);
      nothingWritten('local');
    });

    it('a request that isn\'t a generate request is refused as malformed', async () => {
      const response = await t.handlers['generate.stream'](t.request({ method: 'POST', path: '/v1/generate-text-stream', body: { prompt: 'x' } }), {});
      expect(response.status).toBe(400);
      expect(isForward(await t.handlers['generate.stream'](t.request({ method: 'POST', path: '/v1/generate-text-stream', identity: { mode: 'none' }, body: {} }), {}))).toBe(true);
    });
  });

  it('Try it through testRun(spec, prompt, request): the generate stream with no conversation, the vendor from the step\'s CLI unless the request names one', async () => {
    const spec = t.catalog.get('local', 'bundled:codex')!;
    const response = await t.orchestrator.testRun(spec, 'Fix the tests', t.request({ method: 'POST', path: '/v1/agents/bundled:codex/test-runs', body: { prompt: 'Fix the tests' } }));
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Conversation-Id')).toBeNull();
    expect(response.headers.get('X-Ai-Vendor')).toBe('codex');
    const stream = readFrames(response);
    const job = await t.take();
    expect(job).toMatchObject({ settings: { agent: 'codex', agentName: spec.name }, prompt: 'Fix the tests', preferences: { conversationId: null, agentId: 'bundled:codex' } });
    expect(t.orchestrator.knowsRun(job.runId)).toBe(true);
    expect(t.orchestrator.knowsResponseMessage(response.headers.get('X-Response-Message-Id')!)).toBe(true);
    await runToTheEnd(t, job, 'Tests fixed.');
    await stream.done;
    expect(stream.frames.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    expect(stream.of('c')).toEqual([expect.objectContaining({ t: 'c', v: 'Tests fixed.' })]);
    expect(t.store.listConversations('local').items).toEqual([]);
    expect(t.orchestrator.knowsRun(job.runId)).toBe(false);

    const named = await t.orchestrator.testRun(spec, 'Again', t.request({ method: 'POST', path: '/v1/agents/bundled:codex/test-runs', body: { prompt: 'Again', aiConfig: { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' } } }));
    expect(named.headers.get('X-Ai-Vendor')).toBe('OPENAI');
    t.orchestrator.cancel(named.headers.get('X-Response-Message-Id')!);
    await named.body!.cancel();

    expect((await t.orchestrator.testRun(spec, 'No one', t.request({ method: 'POST', path: '/v1/agents/bundled:codex/test-runs', body: {}, identity: { mode: 'none' } }))).status).toBe(FORWARD_STATUS);
  });

  it('reports the run a conversation is in the middle of, with its vendor and model, until the reply is written', async () => {
    const conversation = t.store.createConversation('local', { title: 'Site' });
    expect(t.orchestrator.activeRun(conversation.id)).toBeNull();
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Fix it.', conversationId: conversation.id, vendor: 'ANTHROPIC' });
    const stream = readFrames(response);
    const active = t.orchestrator.activeRun(conversation.id)!;
    expect(active).toEqual({ runId: expect.stringMatching(/^run_/), responseMessageId: response.headers.get('X-Response-Message-Id'), vendor: 'ANTHROPIC', model: 'gpt-5.4-nano' });
    await runToTheEnd(t, await t.take());
    await stream.done;
    expect(t.orchestrator.activeRun(conversation.id)).toBeNull();
    expect(t.store.messages('local', conversation.id).at(-1)).toMatchObject({ id: active.responseMessageId, role: 'assistant' });
  });

  it('pulls a conversation the server ran turns of before a local turn, signed in only; a failing pull doesn\'t stop the turn', async () => {
    const pulled: string[] = [];
    let fail = false;
    t.cleanup();
    t = harness({ pullBeforeTurn: async (conversationId) => {
      pulled.push(conversationId);
      if (fail) throw new Error('offline');
    } });
    const partition = 'cust_1';
    const fromServer = t.store.createConversation(partition, { title: 'Server', origin: 'server' });
    const fromMac = t.store.createConversation(partition, { title: 'Mac' });

    const mac = readFrames(await t.generate({ agentId: CLAUDE, prompt: 'A.', conversationId: fromMac.id, identity: SIGNED_IN_IDENTITY }));
    await runToTheEnd(t, await t.take());
    await mac.done;
    expect(pulled).toEqual([]);

    const server = readFrames(await t.generate({ agentId: CLAUDE, prompt: 'B.', conversationId: fromServer.id, identity: SIGNED_IN_IDENTITY }));
    expect(pulled).toEqual([fromServer.id]);
    await runToTheEnd(t, await t.take());
    await server.done;
    expect(server.frames.at(-1)).toMatchObject({ t: 'done', status: 'ok' });

    fail = true;
    const despite = readFrames(await t.generate({ agentId: CLAUDE, prompt: 'C.', conversationId: fromServer.id, identity: SIGNED_IN_IDENTITY }));
    expect(pulled).toEqual([fromServer.id, fromServer.id]);
    await runToTheEnd(t, await t.take());
    await despite.done;
    expect(despite.frames.at(-1)).toMatchObject({ t: 'done', status: 'ok' });

    // A cached account can't reach the server: no pull is asked for.
    const cachedServer = t.store.createConversation('cust_1', { title: 'Server', origin: 'server' });
    const cached = readFrames(await t.generate({ agentId: CLAUDE, prompt: 'D.', conversationId: cachedServer.id, identity: CACHED_IDENTITY }));
    await runToTheEnd(t, await t.take());
    await cached.done;
    expect(pulled).toHaveLength(2);
  });

  it('generate.text answers the whole turn once it ended, in the proxy\'s GenerateTextResponse shape; a failure as its message', async () => {
    const text = t.handlers['generate.text'];
    const body = (prompt: string, conversationId: string | null = null) => ({ aiConfig: { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }, prompt: { prompt }, conversationId, agentId: CLAUDE, client: 'web' });
    const whole = text(t.request({ method: 'POST', path: '/v1/generate-text', body: body('Fix it.') }), {});
    await until(() => t.store.jobs('local', { status: 'queued' }).length === 1);
    await runToTheEnd(t, await t.take(), 'All fixed.');
    const answer = await whole;
    expect(answer.status).toBe(200);
    const conversation = t.store.listConversations('local').items[0];
    expect(await answer.json()).toMatchObject({
      text: 'All fixed.', aiVendor: 'OPENAI', conversationId: conversation.id, messageId: t.store.messages('local', conversation.id).at(-1)!.id, inFlight: false, runId: null, error: null,
    });

    const failing = text(t.request({ method: 'POST', path: '/v1/generate-text', body: body('Break it.', conversation.id) }), {});
    await until(() => t.store.jobs('local', { status: 'queued' }).length === 1);
    const job = await t.take();
    await t.local.fail(RUNNER, job.jobId, 'CODING_AGENT_NOT_APPROVED', {});
    const failed = await failing;
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ code: 'CODING_AGENT_NOT_APPROVED', params: { job: job.jobId } });

    expect((await text(t.request({ method: 'POST', path: '/v1/generate-text', body: body('No one'), identity: { mode: 'none' } }), {})).status).toBe(FORWARD_STATUS);
    expect((await text(t.request({ method: 'POST', path: '/v1/generate-text', body: { nope: true } }), {})).status).toBe(400);
  });

  describe('a reply the store does not take (UA-860)', () => {
    const NOT_SAVED = 'This response may not be saved. Copy it if you want to keep it: it might not be here the next time you open this chat.';
    /** The store takes the prompt, and no reply. */
    const noReplies = () => {
      const append = t.store.appendMessage.bind(t.store);
      jest.spyOn(t.store, 'appendMessage').mockImplementation((partition, input) => {
        if (input.role === 'assistant') throw new Error('disk full');
        return append(partition, input);
      });
    };

    it('ends with an error of its own after its text, for whoever comes back to it too, never as done', async () => {
      noReplies();
      const stream = readFrames(await t.generate({ agentId: CLAUDE, prompt: 'Fix it.' }));
      const job = await t.take();
      const again = readFrames(t.orchestrator.reattach(job.runId, null, 1)!);
      await runToTheEnd(t, job);
      await Promise.all([stream.done, again.done]);
      expect(stream.of('c')).toEqual([expect.objectContaining({ v: 'Added the line.' })]);
      expect(stream.of('err')).toEqual([]);
      for (const read of [stream, again]) expect(read.frames.at(-1)).toMatchObject({ t: 'done', status: 'error', c: 'TURN_REPLY_NOT_SAVED', m: NOT_SAVED });
      expect(t.orchestrator.knowsRun(job.runId)).toBe(false);
    });

    it('says so for a turn that was stopped, and a failed turn keeps its own error', async () => {
      noReplies();
      const stopped = readFrames(await t.generate({ agentId: CLAUDE, prompt: 'Fix it.', generationId: 'gen-1' }));
      await t.take();
      expect(t.orchestrator.cancel('gen-1')).toBe(true);
      await stopped.done;
      expect(stopped.frames.at(-1)).toMatchObject({ t: 'done', status: 'error', c: 'TURN_REPLY_NOT_SAVED' });

      const failed = readFrames(await t.generate({ agentId: CLAUDE, prompt: 'Break it.' }));
      await t.local.fail(RUNNER, (await t.take()).jobId, 'CODING_AGENT_NOT_APPROVED', {});
      await failed.done;
      expect(failed.frames.at(-1)).toMatchObject({ t: 'done', status: 'error', c: 'CODING_AGENT_NOT_APPROVED' });
    });

    it('answered whole: the text with the code beside it, as the engine answers', async () => {
      noReplies();
      const body = { aiConfig: { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }, prompt: { prompt: 'Fix it.' }, conversationId: null, agentId: CLAUDE, client: 'web' };
      const whole = t.handlers['generate.text'](t.request({ method: 'POST', path: '/v1/generate-text', body }), {});
      await until(() => t.store.jobs('local', { status: 'queued' }).length === 1);
      await runToTheEnd(t, await t.take(), 'All fixed.');
      const answer = await whole;
      expect(answer.status).toBe(200);
      expect(await answer.json()).toMatchObject({ text: 'All fixed.', code: 'TURN_REPLY_NOT_SAVED', error: null });
    });

    it.each([['saved', 'TURN_FAILED'], ['not saved', 'TURN_REPLY_NOT_SAVED']])('answered whole, a turn that was stopped is a 409, its reply %s', async (saved, code) => {
      if (saved === 'not saved') noReplies();
      const body = { aiConfig: { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }, prompt: { prompt: 'Fix it.' }, conversationId: null, agentId: CLAUDE, client: 'web', generationId: 'gen-2' };
      const whole = t.handlers['generate.text'](t.request({ method: 'POST', path: '/v1/generate-text', body }), {});
      await t.take();
      expect(t.orchestrator.cancel('gen-2')).toBe(true);
      const answer = await whole;
      expect(answer.status).toBe(409);
      expect(await answer.json()).toMatchObject({ code });
    });
  });

  it('writes the activity log the history read returns, phases and questions included (UA-455)', async () => {
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Log me.' });
    const conversationId = response.headers.get('X-Conversation-Id')!;
    const stream = readFrames(response);
    const job = await t.take();
    await runToTheEnd(t, job);
    await stream.done;
    const saved: Message = t.store.messages('local', conversationId).find((m) => m.role === 'assistant')!;
    const log = JSON.parse(saved.activityJson!) as { type: string; events?: { phase?: string }[] }[];
    expect(log.map((e) => e.type)).toEqual(['turn.start', 'step.start', 'step.coding', 'step.coding', 'step.coding', 'step.end', 'turn.end']);
    expect(log.filter((e) => e.type === 'step.coding').flatMap((e) => e.events!).map((e) => e.phase ?? 'event')).toEqual(['claimed', 'started', 'event', 'event', 'event', 'event', 'event', 'event']);
    expect(saved.activityJson!.length).toBeLessThanOrEqual(250_000);
  });
});
