import { ApiReply, Unreachable } from '../../src/runner/api';
import type { ServerEvent } from '../../src/runner/events';
import type { Job } from '../../src/runner/job';
import { JobSource } from '../../src/runner/jobSource';
import { LocalJobApi, type JobApi } from '../../src/runner/localJobApi';
import { Runner } from '../../src/runner/runner';
import { LOCAL_PARTITION } from '../../src/store/buildStore';
import { tempStore } from '../facade/handlers/fakeRequest';

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function job(jobId: string): Job {
  return {
    jobId, runId: `run_${jobId}`, nodeId: 'code', status: 'running', prompt: 'Do it.',
    settings: { agent: 'fake', workspace: 'site' },
    preferences: { level: 'edit', source: 'chat', conversationId: 'C1', projectId: null, agentId: null },
  };
}

/** The server's side: a queue, and a note of every call made for a job. */
function fakeServer(jobs: Job[] = []) {
  const queue = [...jobs];
  const calls: { call: string; jobId: string }[] = [];
  const events: Record<string, ServerEvent[]> = {};
  let faults: (ApiReply | Error)[] = [];
  const note = (call: string, jobId: string): ApiReply => {
    calls.push({ call, jobId });
    return { status: 200, body: {} };
  };
  const api: JobApi = {
    nextJob: jest.fn(async (): Promise<ApiReply> => {
      const fault = faults.shift();
      if (fault instanceof Error) throw fault;
      if (fault) return fault;
      const next = queue.shift();
      if (!next) {
        await wait(15);
        return { status: 204, body: null };
      }
      return { status: 200, body: next };
    }),
    startJob: async (_r, jobId) => note('startJob', jobId),
    sendEvents: async (_r, jobId, batch) => {
      (events[jobId] ??= []).push(...(batch as ServerEvent[]));
      return note('sendEvents', jobId);
    },
    finish: async (_r, jobId) => note('finish', jobId),
    fail: async (_r, jobId) => note('fail', jobId),
    savePreference: async (scope, id) => note('savePreference', `${scope}:${id}`),
    askQuestion: async (_r, jobId) => ({ status: 200, body: { questionId: `cq_${jobId}`, requestId: 'q' } }),
    questionAnswer: async (_r, jobId) => note('questionAnswer', jobId),
  };
  return { api, calls, events, queue, fault: (list: (ApiReply | Error)[]) => (faults = list) };
}

function setup(serverJobs: Job[] = [], hasServer = () => true) {
  const temp = tempStore();
  const server = fakeServer(serverJobs);
  const local = new LocalJobApi(temp.store);
  const logged: string[] = [];
  const source = new JobSource({ server: server.api, hasServer, local, log: (event) => logged.push(event), sleep: (ms) => wait(Math.min(ms, 10)), backoffMs: [20, 20] });
  return { ...temp, server, local, source, logged };
}

describe('the composite job source (UA-452)', () => {
  it('hands out a local job marked local, and a server job marked server, one per call', async () => {
    const t = setup([job('s1')]);
    try {
      t.local.enqueue(LOCAL_PARTITION, job('l1'));
      const handed: string[] = [];
      for (let i = 0; i < 2; i++) {
        const reply = await t.source.nextJob('r-1', 1);
        expect(reply.status).toBe(200);
        handed.push(`${(reply.body as Job).jobId}:${(reply.body as Job).source}`);
      }
      expect(handed.sort()).toEqual(['l1:local', 's1:server']);
      expect(t.source.originOf('l1')).toBe('local');
      expect(t.source.originOf('s1')).toBe('server');
      expect((await t.source.nextJob('r-1', 0)).status).toBe(204);
    } finally {
      t.cleanup();
    }
  });

  it('parks a server job that arrives while a local one was handed out, and hands it out on the next call', async () => {
    const t = setup();
    try {
      let answerServer: (reply: ApiReply) => void = () => undefined;
      (t.server.api.nextJob as jest.Mock).mockImplementationOnce(() => new Promise<ApiReply>((resolve) => (answerServer = resolve)));
      const first = t.source.nextJob('r-1', 5);
      await wait(10);
      t.local.enqueue(LOCAL_PARTITION, job('l1'));
      expect(((await first).body as Job).jobId).toBe('l1');
      answerServer({ status: 200, body: job('s1') });
      await wait(5);
      expect(t.source.holding('l1')).toBe('s1');
      const second = await t.source.nextJob('r-1', 0);
      expect((second.body as Job).jobId).toBe('s1');
      expect((second.body as Job).source).toBe('server');
    } finally {
      t.cleanup();
    }
  });

  it('routes every later call to the job\'s own source: a server job\'s events never reach the store, a local job\'s never reach the server', async () => {
    const t = setup([job('s1')]);
    try {
      t.local.enqueue(LOCAL_PARTITION, job('l1'));
      await t.source.nextJob('r-1', 1);
      await t.source.nextJob('r-1', 1);
      const event = (seq: number): ServerEvent => ({ seq, at: 'now', type: 'message', text: `e${seq}` });
      await t.source.startJob('r-1', 's1', { folder: '/s' });
      await t.source.sendEvents('r-1', 's1', [event(1)]);
      await t.source.askQuestion('r-1', 's1', { type: 'coding_question', prompt: 'x' });
      await t.source.questionAnswer('r-1', 's1', 'cq_s1', 0);
      await t.source.finish('r-1', 's1', { finalAnswer: 'server done' });
      expect(t.server.calls.map((c) => c.call)).toEqual(['startJob', 'sendEvents', 'questionAnswer', 'finish']);
      expect(t.store.job(LOCAL_PARTITION, 's1')).toBeNull();

      t.server.calls.length = 0;
      expect((await t.source.startJob('r-1', 'l1', { folder: '/l', level: 'edit' })).status).toBe(204);
      expect(await t.source.sendEvents('r-1', 'l1', [event(1), event(2)])).toEqual({ status: 200, body: { lastSeq: 2 } });
      const asked = await t.source.askQuestion('r-1', 'l1', { type: 'coding_question', request_id: 'q1', prompt: 'x' });
      expect(asked.status).toBe(200);
      t.local.answer('l1', 'q1', 'yes');
      expect((await t.source.questionAnswer('r-1', 'l1', (asked.body as { questionId: string }).questionId, 0)).status).toBe(200);
      expect((await t.source.finish('r-1', 'l1', { finalAnswer: 'local done' })).status).toBe(200);
      expect(t.server.calls).toEqual([]);
      expect(t.server.events.l1).toBeUndefined();
      expect(t.store.job(LOCAL_PARTITION, 'l1')).toMatchObject({ status: 'finished', finalAnswer: 'local done', folder: '/l' });
      expect(t.store.jobEvents(LOCAL_PARTITION, 'l1')).toHaveLength(2);

      await t.source.fail('r-1', 's1', 'CODING_AGENT_STOPPED', {});
      expect(t.server.calls).toEqual([{ call: 'fail', jobId: 's1' }]);
    } finally {
      t.cleanup();
    }
  });

  it('saves a preference from the run dialog with the current job\'s source', async () => {
    const t = setup([job('s1')]);
    try {
      t.local.enqueue(LOCAL_PARTITION, job('l1'));
      const first = (await t.source.nextJob('r-1', 1)).body as Job;
      await t.source.savePreference('chat', 'C1', 'edit');
      const second = (await t.source.nextJob('r-1', 1)).body as Job;
      await t.source.savePreference('chat', 'C2', 'read');
      const local = first.source === 'local' ? 'C1' : 'C2';
      const server = local === 'C1' ? 'C2' : 'C1';
      expect([first.source, second.source].sort()).toEqual(['local', 'server']);
      expect(t.store.preference(LOCAL_PARTITION, 'chat', local)).not.toBeNull();
      expect(t.store.preference(LOCAL_PARTITION, 'chat', server)).toBeNull();
      expect(t.server.calls).toEqual([{ call: 'savePreference', jobId: `chat:${server}` }]);
    } finally {
      t.cleanup();
    }
  });

  it('names a server job in the heartbeat and never a local one', async () => {
    const t = setup([job('s1')]);
    try {
      t.local.enqueue(LOCAL_PARTITION, job('l1'));
      const first = (await t.source.nextJob('r-1', 1)).body as Job;
      const second = (await t.source.nextJob('r-1', 1)).body as Job;
      const local = first.source === 'local' ? first : second;
      const server = first.source === 'server' ? first : second;
      expect(t.source.holding(local.jobId)).toBeNull();
      expect(t.source.holding(server.jobId)).toBe(server.jobId);
      expect(t.source.holding(null)).toBeNull();

      const beats: unknown[] = [];
      const runner = new Runner({
        api: {
          register: async () => ({ status: 200, body: {} }),
          heartbeat: async (_r, body) => {
            beats.push(body);
            return { status: 200, body: {} };
          },
        },
        runnerId: 'r-1', deviceName: 'mac', appVersion: '1.0.0', adapters: async () => [], log: () => undefined,
        heartbeatMs: 5, holding: () => t.source.holding(local.jobId),
      });
      runner.signIn();
      await wait(40);
      runner.stop();
      expect(beats.length).toBeGreaterThan(0);
      for (const beat of beats) expect(beat).toMatchObject({ jobId: null });
    } finally {
      t.cleanup();
    }
  });

  it('never polls the server without a token, and a local job never waits on a server that is down', async () => {
    const offline = setup([], () => false);
    try {
      offline.local.enqueue(LOCAL_PARTITION, job('l1'));
      expect(((await offline.source.nextJob('r-1', 1)).body as Job).jobId).toBe('l1');
      expect(offline.server.api.nextJob).not.toHaveBeenCalled();
    } finally {
      offline.cleanup();
    }
    const down = setup();
    try {
      down.server.fault([new Unreachable('no connection'), { status: 503, body: null }, new Error('boom')]);
      for (let i = 0; i < 3; i++) {
        expect((await down.source.nextJob('r-1', 0)).status).toBe(204);
        await wait(30);
      }
      expect(down.server.api.nextJob).toHaveBeenCalledTimes(3);
      down.local.enqueue(LOCAL_PARTITION, job('l1'));
      const started = Date.now();
      expect(((await down.source.nextJob('r-1', 1)).body as Job).jobId).toBe('l1');
      expect(Date.now() - started).toBeLessThan(500);
      expect(down.logged).toEqual(['server job poll: 503', 'server job poll error']);
      await wait(30);
      down.server.queue.push(job('s1'));
      let handed: Job | null = null;
      for (let i = 0; i < 5 && !handed; i++) {
        const reply = await down.source.nextJob('r-1', 1);
        if (reply.status === 200) handed = reply.body as Job;
      }
      expect(handed?.jobId).toBe('s1');
    } finally {
      down.cleanup();
    }
  });

  it('routes a job from an earlier session by whether the store knows it', async () => {
    const t = setup();
    try {
      t.local.enqueue(LOCAL_PARTITION, job('old'));
      await t.local.nextJob('r-1', 0);
      const fresh = new JobSource({ server: t.server.api, hasServer: () => true, local: t.local });
      expect((await fresh.fail('r-1', 'old', 'CODING_AGENT_DISCONNECTED', {})).status).toBe(200);
      expect(t.store.job(LOCAL_PARTITION, 'old')).toMatchObject({ status: 'failed', errorCode: 'CODING_AGENT_DISCONNECTED' });
      await fresh.fail('r-1', 'unknown', 'CODING_AGENT_DISCONNECTED', {});
      expect(t.server.calls).toEqual([{ call: 'fail', jobId: 'unknown' }]);
    } finally {
      t.cleanup();
    }
  });
});
