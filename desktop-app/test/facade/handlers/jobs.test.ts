import { jobHandlers, jobRecord, MAX_EVENTS_PAGE } from '../../../src/facade/handlers/jobs';
import type { Job } from '../../../src/runner/job';
import { DIFF_CHUNK_CHARS, LocalJobApi } from '../../../src/runner/localJobApi';
import { LOCAL_PARTITION } from '../../../src/store/buildStore';
import { call, expectShape, fakeRequest, proxyShape, tempStore } from './fakeRequest';

const job: Job = {
  jobId: 'job_abc', runId: 'run_1', nodeId: 'code', status: 'queued', prompt: 'Add a line.',
  settings: { agent: 'claude-code', model: 'opus', workspace: 'site', maxLevel: 'edit', timeLimitMinutes: 30, stepName: 'Claude Code', agentName: 'Claude Code' },
  preferences: { level: 'edit', source: 'chat', conversationId: 'C1', projectId: 'P1', agentId: null, mcpServers: [] },
};

describe('the coding job record and diff routes (UA-455)', () => {
  const temp = tempStore();
  const handlers = jobHandlers(temp.store);
  const local = new LocalJobApi(temp.store);
  const diff = 'a'.repeat(DIFF_CHUNK_CHARS) + 'b'.repeat(100);

  beforeAll(async () => {
    local.enqueue(LOCAL_PARTITION, job);
    await local.nextJob('r-1', 0);
    await local.startJob('r-1', job.jobId, { folder: '/Users/me/site', agentVersion: '2.0.0', level: 'edit', model: 'opus', approval: { source: 'chat' } });
    const events = Array.from({ length: 7 }, (_, i) => ({ seq: i + 1, at: 't', type: 'message', text: `e${i + 1}` }));
    await local.sendEvents('r-1', job.jobId, events);
    await local.finish('r-1', job.jobId, {
      finalAnswer: 'Done.', exitStatus: 0, diff, diffTruncated: false, filesChanged: [{ path: 'README.md', added: 1, removed: 0 }],
      git: { repo: true, branch: 'main', commitBefore: 'a', commitAfter: 'a', dirtyBefore: false, dirtyAfter: true },
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
  });
  afterAll(() => temp.cleanup());

  it('answers the record in the proxy\'s shape: the job\'s attributes, its events, the next page and the connector calls', async () => {
    const { status, body } = await call(handlers['jobs.record'], { path: `/v1/coding-jobs/${job.jobId}` }, { jobId: job.jobId });
    expect(status).toBe(200);
    expectShape(body, proxyShape('codingJobRecord'));
    const record = body as { job: Record<string, unknown>; events: { seq: number }[]; nextAfter: number | null; mcpCalls: unknown[] };
    expect(record.job).toMatchObject({
      customerId: 'local', jobId: 'job_abc', runnerId: 'r-1', status: 'finished', runId: 'run_1', nodeId: 'code', prompt: 'Add a line.',
      agent: 'claude-code', model: 'opus', workspace: 'site', maxLevel: 'edit', stepName: 'Claude Code', agentName: 'Claude Code', timeLimitMinutes: 30,
      conversationId: 'C1', projectId: 'P1', resolvedLevel: 'edit', resolvedFrom: 'chat', folder: '/Users/me/site', agentVersion: '2.0.0', level: 'edit',
      approval: { source: 'chat' }, finalAnswer: 'Done.', exitStatus: 0, usage: { inputTokens: 10 }, git: { repo: true }, filesChanged: [{ path: 'README.md', added: 1, removed: 0 }],
      diffTruncated: false, diffBytes: diff.length,
    });
    expect(record.job).not.toHaveProperty('errorCode');
    expect(record.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(record.nextAfter).toBeNull();
    expect(record.mcpCalls).toEqual([]);
  });

  it('pages the events after a sequence number, within the limit', async () => {
    const first = (await call(handlers['jobs.record'], { path: `/v1/coding-jobs/${job.jobId}`, query: { limit: '3' } }, { jobId: job.jobId })).body as { events: { seq: number }[]; nextAfter: number | null };
    expect(first.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(first.nextAfter).toBe(3);
    const second = (await call(handlers['jobs.record'], { path: `/v1/coding-jobs/${job.jobId}`, query: { after: '3', limit: '3' } }, { jobId: job.jobId })).body as { events: { seq: number }[]; nextAfter: number | null };
    expect(second.events.map((e) => e.seq)).toEqual([4, 5, 6]);
    expect(second.nextAfter).toBe(6);
    const last = (await call(handlers['jobs.record'], { path: `/v1/coding-jobs/${job.jobId}`, query: { after: '6', limit: '9999' } }, { jobId: job.jobId })).body as { events: { seq: number }[]; nextAfter: number | null };
    expect(last.events.map((e) => e.seq)).toEqual([7]);
    expect(last.nextAfter).toBeNull();
    expect(MAX_EVENTS_PAGE).toBe(500);
  });

  it('answers the diff as text, its chunks joined, and 404 for a job that isn\'t the partition\'s', async () => {
    const response = await handlers['jobs.diff'](fakeRequest({ path: `/v1/coding-jobs/${job.jobId}/diff` }), { jobId: job.jobId });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');
    expect(await response.text()).toBe(diff);
    const missing = await call(handlers['jobs.diff'], { path: '/v1/coding-jobs/job_x/diff' }, { jobId: 'job_x' });
    expect(missing).toEqual({ status: 404, body: { error: "There's no coding job 'job_x' in your account.", code: 'CODING_JOB_NOT_FOUND', params: { jobId: 'job_x' } } });
    expect((await call(handlers['jobs.record'], { path: `/v1/coding-jobs/${job.jobId}`, partition: 'cust_other' }, { jobId: job.jobId })).status).toBe(404);
  });

  it('drops the attributes a job doesn\'t have, as the record\'s item has only what was written', () => {
    const queued = jobRecord(temp.store.job(LOCAL_PARTITION, job.jobId)!);
    expect(Object.values(queued).every((v) => v !== null && v !== undefined)).toBe(true);
    local.enqueue(LOCAL_PARTITION, { ...job, jobId: 'job_queued', preferences: null });
    const fields = jobRecord(temp.store.job(LOCAL_PARTITION, 'job_queued')!);
    expect(Object.keys(fields).sort()).toEqual(['agent', 'agentName', 'customerId', 'jobId', 'maxLevel', 'model', 'nodeId', 'prompt', 'runId', 'status', 'stepName', 'timeLimitMinutes', 'workspace']);
  });
});
