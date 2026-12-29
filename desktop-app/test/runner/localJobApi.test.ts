import type { ServerEvent } from '../../src/runner/events';
import type { Job } from '../../src/runner/job';
import { DIFF_CHUNK_CHARS, DISCONNECTED_CODE, LocalJobApi, STOPPED_CODE, type JobSignal } from '../../src/runner/localJobApi';
import { HeldConnectors } from '../../src/connectors/held';
import { MemoryVault } from '../../src/runner/secrets';
import { connectorKeys } from '../helpers/connectorKeys';
import { LOCAL_PARTITION } from '../../src/store/buildStore';
import { tempStore } from '../facade/handlers/fakeRequest';

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function job(overrides: Partial<Job> = {}): Job {
  return {
    jobId: 'job_1', runId: 'run_1', nodeId: 'code', status: 'queued', prompt: 'Add a line to README.md.',
    settings: { agent: 'fake', workspace: 'website', model: 'm1', maxLevel: 'edit', timeLimitMinutes: 30, stepName: 'Fix the build', agentName: 'Site fixer' },
    preferences: { level: 'edit', source: 'chat', conversationId: 'C1', projectId: 'P1', agentId: null, mcpServers: [] },
    ...overrides,
  };
}

const event = (seq: number, extra: Partial<ServerEvent> = {}): ServerEvent => ({ seq, at: `2026-12-22T12:00:${String(seq).padStart(2, '0')}.000Z`, type: 'message', text: `event ${seq}`, ...extra });

function setup() {
  const temp = tempStore();
  const api = new LocalJobApi(temp.store);
  const heard: JobSignal[] = [];
  return { ...temp, api, heard, listen: (jobId: string) => api.subscribe(jobId, (signal) => heard.push(signal)) };
}

describe('the local job API (UA-452)', () => {
  it('hands out a queued job once, as running, with the claimed phase, and records what the step asked for', async () => {
    const t = setup();
    try {
      t.listen('job_1');
      const record = t.api.enqueue(LOCAL_PARTITION, job());
      expect(record).toMatchObject({ id: 'job_1', status: 'queued', agent: 'fake', workspace: 'website', model: 'm1', maxLevel: 'edit', stepName: 'Fix the build', agentName: 'Site fixer', timeLimitMinutes: 30, conversationId: 'C1', projectId: 'P1', resolvedLevel: 'edit', resolvedFrom: 'chat', prompt: 'Add a line to README.md.', runId: 'run_1', nodeId: 'code' });
      const first = await t.api.nextJob('r-1', 1);
      expect(first.status).toBe(200);
      expect((first.body as Job).jobId).toBe('job_1');
      expect((first.body as Job).status).toBe('running');
      expect(t.store.job(LOCAL_PARTITION, 'job_1')).toMatchObject({ status: 'running', runnerId: 'r-1' });
      expect(t.store.job(LOCAL_PARTITION, 'job_1')!.claimedAt).toBeTruthy();
      expect(t.heard).toEqual([{ kind: 'phase', event: { type: 'phase', phase: 'claimed', seq: -1 } }]);
      const second = await t.api.nextJob('r-1', 0);
      expect(second.status).toBe(204);
    } finally {
      t.cleanup();
    }
  });

  it('long-waits for a job and wakes as soon as one is queued; an aborted wait takes nothing', async () => {
    const t = setup();
    try {
      const waiting = t.api.nextJob('r-1', 5);
      await wait(20);
      t.api.enqueue(LOCAL_PARTITION, job());
      expect((await waiting).status).toBe(200);
      const abort = new AbortController();
      const aborted = t.api.nextJob('r-1', 5, abort.signal);
      abort.abort();
      expect((await aborted).status).toBe(204);
      t.api.enqueue(LOCAL_PARTITION, job({ jobId: 'job_2' }));
      expect(((await t.api.nextJob('r-1', 1)).body as Job).jobId).toBe('job_2');
    } finally {
      t.cleanup();
    }
  });

  it('hands jobs out first in, first out, one per call', async () => {
    const t = setup();
    try {
      t.api.enqueue(LOCAL_PARTITION, job({ jobId: 'a' }));
      t.api.enqueue(LOCAL_PARTITION, job({ jobId: 'b' }));
      expect(((await t.api.nextJob('r', 0)).body as Job).jobId).toBe('a');
      expect(((await t.api.nextJob('r', 0)).body as Job).jobId).toBe('b');
      expect((await t.api.nextJob('r', 0)).status).toBe(204);
    } finally {
      t.cleanup();
    }
  });

  it('records the start (folder, version, level, approval) with the started phase, and refuses a start for a job not running', async () => {
    const t = setup();
    try {
      t.api.enqueue(LOCAL_PARTITION, job());
      expect((await t.api.startJob('r', 'job_1', { folder: '/x' })).status).toBe(409);
      await t.api.nextJob('r', 0);
      t.listen('job_1');
      const reply = await t.api.startJob('r', 'job_1', { folder: '/Users/me/site', agentVersion: '1.2.3', level: 'edit', model: 'm1', approval: { source: 'chat' } });
      expect(reply.status).toBe(204);
      expect(t.store.job(LOCAL_PARTITION, 'job_1')).toMatchObject({ folder: '/Users/me/site', agentVersion: '1.2.3', level: 'edit', model: 'm1', approval: { source: 'chat' } });
      expect(t.store.job(LOCAL_PARTITION, 'job_1')!.startedAt).toBeTruthy();
      expect(t.heard).toEqual([{ kind: 'phase', event: { type: 'phase', phase: 'started', seq: 0 } }]);
      expect((await t.api.startJob('r', 'job_9', {})).status).toBe(404);
    } finally {
      t.cleanup();
    }
  });

  it('keeps the local servers ticked in the run dialog on the job, in full, and leaves a connector out', async () => {
    const t = setup();
    try {
      const server = t.store.createLocalServer(LOCAL_PARTITION, { name: 'files', command: 'npx', args: ['files-mcp'], secretNames: ['TOKEN'] });
      t.api.enqueue(LOCAL_PARTITION, job({ preferences: { level: null, source: 'none', conversationId: 'C1', projectId: null, agentId: null } }));
      await t.api.nextJob('r', 0);
      const reply = await t.api.startJob('r', 'job_1', { folder: '/x', level: 'edit', mcpServers: [{ kind: 'local', id: server.id }, { kind: 'connector', id: 'github' }, { kind: 'local', id: 'gone' }] });
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ mcpServers: [{ kind: 'local', id: server.id, name: 'files', command: 'npx', args: ['files-mcp'], secretNames: ['TOKEN'] }] });
      expect((t.store.job(LOCAL_PARTITION, 'job_1')!.preferences as { mcpServers: unknown[] }).mcpServers).toHaveLength(1);
      t.api.enqueue(LOCAL_PARTITION, job({ jobId: 'job_2' }));
      await t.api.nextJob('r', 0);
      const saved = await t.api.startJob('r', 'job_2', { folder: '/x', mcpServers: [{ kind: 'local', id: server.id }] });
      expect(saved.status).toBe(409);
    } finally {
      t.cleanup();
    }
  });

  it("keeps a connector ticked in the run dialog that this Mac holds, and the calls the app makes to it in the job's record (UA-570)", async () => {
    const temp = tempStore();
    const vault = new MemoryVault();
    const api = new LocalJobApi(temp.store, { connectors: new HeldConnectors(temp.store, connectorKeys(vault)) });
    try {
      temp.store.putConnector(LOCAL_PARTITION, { id: 'wiki', kind: 'mcp', label: 'Wiki', ref: 'https://wiki.example/mcp', credentialRef: 'WIKI', tools: [] });
      temp.store.putConnector(LOCAL_PARTITION, { id: 'open', kind: 'mcp', label: 'Open', ref: 'https://open.example/mcp', credentialRef: '', tools: [] });
      await connectorKeys(vault).set('local', 'WIKI', { token: 'x' });
      temp.store.putConnector(LOCAL_PARTITION, { id: 'nokey', kind: 'mcp', label: 'No key', ref: 'https://n.example/mcp', credentialRef: 'NOKEY', tools: [] });
      api.enqueue(LOCAL_PARTITION, job({ preferences: { level: null, source: 'none', conversationId: 'C1', projectId: null, agentId: null } }));
      await api.nextJob('r', 0);
      const reply = await api.startJob('r', 'job_1', { folder: '/x', level: 'edit', mcpServers: [{ kind: 'connector', id: 'wiki' }, { kind: 'connector', id: 'open' }, { kind: 'connector', id: 'nokey' }, { kind: 'connector', id: 'github' }] });
      expect(reply.body).toEqual({ mcpServers: [{ kind: 'connector', id: 'wiki', name: 'Wiki' }, { kind: 'connector', id: 'open', name: 'Open' }] });
      expect(api.partitionFor('job_1')).toBe(LOCAL_PARTITION);
      expect(api.partitionFor('job_x')).toBeNull();
      await api.sendEvents('r', 'job_1', [event(1), event(2)]);
      expect(api.recordMcpCall('job_1', { connector: 'wiki', tool: 'ask', status: 'used' })).toBe(true);
      expect(api.recordMcpCall('job_1', { connector: 'wiki', tool: 'ask', status: 'failed', code: 'MCP_TIMEOUT' })).toBe(true);
      expect(api.recordMcpCall('job_x', { tool: 'ask' })).toBe(false);
      expect(temp.store.jobMcpCalls(LOCAL_PARTITION, 'job_1')).toEqual([
        { connector: 'wiki', tool: 'ask', status: 'used', seq: 2.001, call: 1 },
        { connector: 'wiki', tool: 'ask', status: 'failed', code: 'MCP_TIMEOUT', seq: 2.002, call: 2 },
      ]);
    } finally {
      temp.cleanup();
    }
  });

  it('keeps events once per number, refuses a gap with the number to resend from, and ignores a resent batch', async () => {
    const t = setup();
    try {
      t.api.enqueue(LOCAL_PARTITION, job());
      await t.api.nextJob('r', 0);
      t.listen('job_1');
      expect(await t.api.sendEvents('r', 'job_1', [event(1), event(2)])).toEqual({ status: 200, body: { lastSeq: 2 } });
      const gap = await t.api.sendEvents('r', 'job_1', [event(4)]);
      expect(gap.status).toBe(409);
      expect(gap.body).toMatchObject({ code: 'DESKTOP_EVENTS_GAP', params: { expectedSeq: '3', jobId: 'job_1' } });
      expect(await t.api.sendEvents('r', 'job_1', [event(2), event(3), event(4)])).toEqual({ status: 200, body: { lastSeq: 4 } });
      expect(await t.api.sendEvents('r', 'job_1', [event(1), event(2)])).toEqual({ status: 200, body: { lastSeq: 4 } });
      expect(t.store.jobEvents(LOCAL_PARTITION, 'job_1').map((e) => e.seq)).toEqual([1, 2, 3, 4]);
      expect(t.store.jobEvents(LOCAL_PARTITION, 'job_1').map((e) => (e.event as ServerEvent).text)).toEqual(['event 1', 'event 2', 'event 3', 'event 4']);
      const batches = t.heard.filter((s): s is Extract<JobSignal, { kind: 'events' }> => s.kind === 'events').map((s) => s.events.map((e) => e.seq));
      expect(batches).toEqual([[1, 2], [3, 4]]);
      expect((await t.api.sendEvents('r', 'job_9', [event(1)])).status).toBe(404);
    } finally {
      t.cleanup();
    }
  });

  it('refuses events for a job that is queued or has ended', async () => {
    const t = setup();
    try {
      t.api.enqueue(LOCAL_PARTITION, job());
      const queued = await t.api.sendEvents('r', 'job_1', [event(1)]);
      expect(queued.status).toBe(409);
      expect(queued.body).toMatchObject({ code: 'DESKTOP_JOB_NOT_RUNNING', params: { status: 'queued' } });
      await t.api.nextJob('r', 0);
      await t.api.fail('r', 'job_1', 'CODING_AGENT_FAILED', {});
      const ended = await t.api.sendEvents('r', 'job_1', [event(1)]);
      expect(ended.status).toBe(409);
      expect(ended.body).toMatchObject({ code: 'DESKTOP_JOB_NOT_RUNNING', params: { status: 'failed' } });
    } finally {
      t.cleanup();
    }
  });

  it('finishes a job with the record\'s fields and the diff in chunks, and tells the listener', async () => {
    const t = setup();
    try {
      t.api.enqueue(LOCAL_PARTITION, job());
      await t.api.nextJob('r', 0);
      t.listen('job_1');
      const diff = 'x'.repeat(DIFF_CHUNK_CHARS + 10);
      const result = {
        finalAnswer: 'Added the line.', exitStatus: 0, diff, diffTruncated: false,
        filesChanged: [{ path: 'README.md', added: 1, removed: 0 }],
        git: { repo: true, branch: 'main', commitBefore: 'a', commitAfter: 'a', dirtyBefore: false, dirtyAfter: true },
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 },
      };
      const reply = await t.api.finish('r', 'job_1', result);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ jobId: 'job_1', status: 'finished', runId: 'run_1', nodeId: 'code', lastSeq: 0 });
      const record = t.store.job(LOCAL_PARTITION, 'job_1')!;
      expect(record).toMatchObject({ status: 'finished', finalAnswer: 'Added the line.', exitStatus: 0, diffTruncated: false, diffBytes: diff.length, filesChanged: result.filesChanged, git: result.git, usage: result.usage });
      expect(record.endedAt).toBeTruthy();
      expect(t.store.jobDiff(LOCAL_PARTITION, 'job_1')).toBe(diff);
      expect(t.store.raw('select count(*) as n from build_job_diffs where job_id = ?', 'job_1')[0].n).toBe(2);
      expect(t.heard).toEqual([{ kind: 'ended', status: 'finished', result }]);
    } finally {
      t.cleanup();
    }
  });

  it('fails a job with its code and params, refuses a finish after it, and a second fail', async () => {
    const t = setup();
    try {
      t.api.enqueue(LOCAL_PARTITION, job());
      await t.api.nextJob('r', 0);
      t.listen('job_1');
      const failed = await t.api.fail('r', 'job_1', 'CODING_AGENT_CLI_MISSING', { agent: 'Fake Code' });
      expect(failed.status).toBe(200);
      expect(failed.body).toMatchObject({ status: 'failed', errorCode: 'CODING_AGENT_CLI_MISSING' });
      expect(t.store.job(LOCAL_PARTITION, 'job_1')).toMatchObject({ status: 'failed', errorCode: 'CODING_AGENT_CLI_MISSING', errorParams: { agent: 'Fake Code' } });
      expect(t.heard).toEqual([{ kind: 'ended', status: 'failed', code: 'CODING_AGENT_CLI_MISSING', params: { agent: 'Fake Code' } }]);
      const finish = await t.api.finish('r', 'job_1', { finalAnswer: 'late' });
      expect(finish.status).toBe(409);
      expect(finish.body).toMatchObject({ code: 'DESKTOP_JOB_ENDED', params: { status: 'failed' } });
      expect((await t.api.fail('r', 'job_1', 'CODING_AGENT_FAILED', {})).status).toBe(409);
      expect(t.store.job(LOCAL_PARTITION, 'job_1')!.errorCode).toBe('CODING_AGENT_CLI_MISSING');
      expect((await t.api.finish('r', 'job_9', {})).status).toBe(404);
      expect((await t.api.fail('r', 'job_9', 'X', {})).status).toBe(404);
    } finally {
      t.cleanup();
    }
  });

  it('fails a job still queued (the loop found no CLI) and takes it out of the queue', async () => {
    const t = setup();
    try {
      t.api.enqueue(LOCAL_PARTITION, job());
      expect((await t.api.fail('r', 'job_1', 'CODING_AGENT_CLI_MISSING', { agent: 'x' })).status).toBe(200);
      expect((await t.api.nextJob('r', 0)).status).toBe(204);
    } finally {
      t.cleanup();
    }
  });

  it('saves a preference in the running job\'s partition, with its servers when given', async () => {
    const t = setup();
    try {
      t.api.enqueue('cust_1', job());
      await t.api.nextJob('r', 0);
      const saved = await t.api.savePreference('chat', 'C1', 'edit', [{ kind: 'local', id: 's1' }]);
      expect(saved.status).toBe(200);
      expect(t.store.preference('cust_1', 'chat', 'C1')).toMatchObject({ level: 'edit', mcpServers: [{ kind: 'local', id: 's1' }] });
      expect(t.store.preference(LOCAL_PARTITION, 'chat', 'C1')).toBeNull();
      await t.api.savePreference('project', 'P1', 'read');
      expect(t.store.preference('cust_1', 'project', 'P1')).toMatchObject({ level: 'read', mcpServers: [] });
    } finally {
      t.cleanup();
    }
  });

  describe('questions', () => {
    const request = (id: string, prompt = 'Which port?') => ({ type: 'coding_question', request_id: id, prompt, options: [{ label: '3000' }, { label: '3500' }], multiSelect: false });

    async function running() {
      const t = setup();
      t.api.enqueue(LOCAL_PARTITION, job());
      await t.api.nextJob('r', 0);
      t.listen('job_1');
      return t;
    }

    it('keeps a question open on the job, hands it to the listener and answers its ids', async () => {
      const t = await running();
      try {
        const asked = await t.api.askQuestion('r', 'job_1', request('q1'));
        expect(asked.status).toBe(200);
        const { questionId, requestId } = asked.body as { questionId: string; requestId: string };
        expect(requestId).toBe('q1');
        expect(t.store.question(LOCAL_PARTITION, questionId)).toMatchObject({ jobId: 'job_1', status: 'open', requestId: 'q1', request: request('q1') });
        expect(t.heard.at(-1)).toMatchObject({ kind: 'question', question: { questionId, requestId: 'q1' } });
        expect((await t.api.askQuestion('r', 'job_9', request('q'))).status).toBe(404);
        const noId = await t.api.askQuestion('r', 'job_1', { type: 'coding_question', prompt: 'x' });
        const body = noId.body as { questionId: string; requestId: string };
        expect(body.requestId).toBe(body.questionId);
      } finally {
        t.cleanup();
      }
    });

    it('answers 204 while open, then 200 with the reply and selections once answered by request id', async () => {
      const t = await running();
      try {
        const { questionId } = (await t.api.askQuestion('r', 'job_1', request('q1'))).body as { questionId: string };
        expect((await t.api.questionAnswer('r', 'job_1', questionId, 0)).status).toBe(204);
        const waiting = t.api.questionAnswer('r', 'job_1', questionId, 25);
        await wait(15);
        expect(t.api.answer('job_1', 'q1', '3500', ['3500'])).toMatchObject({ status: 'answered', reply: '3500', selections: ['3500'] });
        const reply = await waiting;
        expect(reply.status).toBe(200);
        expect(reply.body).toMatchObject({ questionId, requestId: 'q1', reply: '3500', selections: ['3500'] });
        expect(t.heard.at(-1)).toMatchObject({ kind: 'answered', question: { questionId, reply: '3500' } });
        expect(t.api.answer('job_1', 'q1', 'again')).toBeNull();
        expect((await t.api.questionAnswer('r', 'job_1', 'cq_none', 0)).status).toBe(404);
      } finally {
        t.cleanup();
      }
    });

    it('answers the newest open question when the answer names none', async () => {
      const t = await running();
      try {
        const first = (await t.api.askQuestion('r', 'job_1', request('q1'))).body as { questionId: string };
        await wait(2);
        const second = (await t.api.askQuestion('r', 'job_1', request('q2'))).body as { questionId: string };
        expect(t.api.answer('job_1', null, 'yes')).toMatchObject({ questionId: second.questionId, requestId: 'q2' });
        expect((await t.api.questionAnswer('r', 'job_1', first.questionId, 0)).status).toBe(204);
        expect(t.api.answer('job_1', null, 'no')).toMatchObject({ questionId: first.questionId });
        expect(t.api.openQuestions('job_1')).toEqual([]);
      } finally {
        t.cleanup();
      }
    });

    it.each([
      ['finish', (t: LocalJobApi) => t.finish('r', 'job_1', { finalAnswer: 'done' })],
      ['fail', (t: LocalJobApi) => t.fail('r', 'job_1', 'CODING_AGENT_FAILED', {})],
      ['stop', async (t: LocalJobApi) => t.stop('job_1', STOPPED_CODE)],
      ['the time limit', async (t: LocalJobApi) => t.stop('job_1', 'CODING_AGENT_TIME_LIMIT', { minutes: '30' })],
    ])('withdraws the open questions on %s, so a poll waiting on one gets 410', async (_name, end) => {
      const t = await running();
      try {
        const { questionId } = (await t.api.askQuestion('r', 'job_1', request('q1'))).body as { questionId: string };
        const waiting = t.api.questionAnswer('r', 'job_1', questionId, 25);
        await wait(15);
        await end(t.api);
        expect((await waiting).status).toBe(410);
        expect((await t.api.questionAnswer('r', 'job_1', questionId, 0)).status).toBe(410);
        expect(t.store.question(LOCAL_PARTITION, questionId)!.status).toBe('withdrawn');
        expect(t.api.answer('job_1', 'q1', 'late')).toBeNull();
      } finally {
        t.cleanup();
      }
    });
  });

  it('stops a running job with the code given and takes a queued one out of the queue; an ended job is left as it ended', async () => {
    const t = setup();
    try {
      t.api.enqueue(LOCAL_PARTITION, job({ jobId: 'a' }));
      t.api.enqueue(LOCAL_PARTITION, job({ jobId: 'b' }));
      expect(t.api.stop('b')).toBe(true);
      expect(t.store.job(LOCAL_PARTITION, 'b')).toMatchObject({ status: 'stopped', errorCode: STOPPED_CODE });
      await t.api.nextJob('r', 0);
      t.listen('a');
      expect(t.api.stop('a', 'CODING_AGENT_TIME_LIMIT', { minutes: '30' })).toBe(true);
      expect(t.store.job(LOCAL_PARTITION, 'a')).toMatchObject({ status: 'stopped', errorCode: 'CODING_AGENT_TIME_LIMIT', errorParams: { minutes: '30' } });
      expect(t.heard).toEqual([{ kind: 'ended', status: 'stopped', code: 'CODING_AGENT_TIME_LIMIT', params: { minutes: '30' } }]);
      expect(t.api.stop('a')).toBe(false);
      expect((await t.api.nextJob('r', 0)).status).toBe(204);
      expect((await t.api.finish('r', 'a', {})).status).toBe(409);
    } finally {
      t.cleanup();
    }
  });

  it('closes the jobs a crash or quit left queued or running, in every partition, as disconnected with their questions withdrawn', async () => {
    const t = setup();
    try {
      t.store.upsertAccount({ id: 'cust_1', kind: 'customer' });
      t.api.enqueue(LOCAL_PARTITION, job({ jobId: 'done' }));
      await t.api.nextJob('r', 0);
      await t.api.finish('r', 'done', { finalAnswer: 'ok' });
      t.api.enqueue(LOCAL_PARTITION, job({ jobId: 'running' }));
      await t.api.nextJob('r', 0);
      await t.api.askQuestion('r', 'running', { type: 'coding_question', request_id: 'q', prompt: 'x' });
      t.api.enqueue(LOCAL_PARTITION, job({ jobId: 'queued' }));
      t.api.enqueue('cust_1', job({ jobId: 'theirs' }));

      const relaunched = new LocalJobApi(t.store);
      expect(relaunched.recover().sort()).toEqual(['queued', 'running', 'theirs']);
      for (const id of ['queued', 'running']) expect(t.store.job(LOCAL_PARTITION, id)).toMatchObject({ status: 'failed', errorCode: DISCONNECTED_CODE });
      expect(t.store.job('cust_1', 'theirs')).toMatchObject({ status: 'failed', errorCode: DISCONNECTED_CODE });
      expect(t.store.job(LOCAL_PARTITION, 'done')!.status).toBe('finished');
      expect(t.store.questions(LOCAL_PARTITION, 'running').map((q) => q.status)).toEqual(['withdrawn']);
      expect(relaunched.recover()).toEqual([]);
      expect(relaunched.knows('running')).toBe(true);
      expect(relaunched.knows('nope')).toBe(false);
    } finally {
      t.cleanup();
    }
  });
});
