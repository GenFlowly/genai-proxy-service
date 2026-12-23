import type { ServerEvent } from '../../src/runner/events';
import type { Job } from '../../src/runner/job';
import { AgentCatalog, loadBundledAgents } from '../../src/facade/handlers/agents';
import { LocalOrchestrator } from '../../src/facade/orchestrator/orchestrator';
import { LOCAL_PARTITION } from '../../src/store/buildStore';
import { fakeRequest } from '../facade/handlers/fakeRequest';
import { readFrames } from '../facade/orchestrator/harness';
import { JOB_MS, localLoop, until } from './localLoopHarness';

jest.setTimeout(2 * JOB_MS + 30_000);

describe('a local job through the real job loop (UA-452, UA-455)', () => {
  it('leaves a complete record in the store and the Mac\'s run record, asks the server nothing, and saves the dialog\'s preference locally', async () => {
    const t = localLoop();
    try {
      t.loop.start();
      const job: Job = {
        jobId: 'job_local', runId: 'run_1', nodeId: 'code', status: 'queued', prompt: 'Add a line to README.md.',
        settings: { agent: 'fake', workspace: 'demo', stepName: 'Fix the build', agentName: 'Site fixer', timeLimitMinutes: 30 },
        preferences: { level: null, source: 'none', conversationId: 'C1', projectId: null, agentId: null, mcpServers: [] },
      };
      t.local.enqueue(LOCAL_PARTITION, job);
      await until(() => t.store.job(LOCAL_PARTITION, 'job_local')?.status === 'finished');
      const record = t.store.job(LOCAL_PARTITION, 'job_local')!;
      expect(record).toMatchObject({ status: 'finished', runnerId: 'r-1', folder: t.repo, agentVersion: '1.0.0', level: 'edit', approval: { source: 'dialog', remember: 'chat' }, exitStatus: 0, finalAnswer: 'Added the line.', diffTruncated: false, filesChanged: [{ path: 'README.md', added: 1, removed: 0 }] });
      expect(record.claimedAt && record.startedAt && record.endedAt).toBeTruthy();
      expect((record.git as { repo: boolean; branch: string }).repo).toBe(true);
      expect((record.usage as { inputTokens: number }).inputTokens).toBe(10);
      expect(t.store.jobDiff(LOCAL_PARTITION, 'job_local')).toContain('+Hello from the agent.');
      expect(t.store.jobEvents(LOCAL_PARTITION, 'job_local').map((e) => (e.event as ServerEvent).type)).toEqual(['message', 'file_read', 'file_edit', 'usage', 'final']);
      expect((t.store.jobEvents(LOCAL_PARTITION, 'job_local')[1].event as ServerEvent).path).toBe('README.md');
      expect(t.store.preference(LOCAL_PARTITION, 'chat', 'C1')).toMatchObject({ level: 'edit' });
      expect(t.server.calls).toEqual([]);
      expect(t.seen[0]).toMatchObject({ jobId: 'job_local', source: 'local' });
      expect(t.fake.starts[0]).toMatchObject({ prompt: 'Add a line to README.md.', folder: t.repo, level: 'edit' });
      expect(t.fake.starts[0]).not.toHaveProperty('source');
      expect(t.recorded).toHaveLength(1);
      expect(t.recorded[0].events.map((e) => e.type)).toEqual(['message', 'file_read', 'file_edit', 'usage', 'final']);
      expect(t.recorded[0].result).toMatchObject({ status: 'finished', exitCode: 0 });
      expect(t.loop.running).toBeNull();
    } finally {
      t.cleanup();
    }
  });

  it('carries a whole Build turn: the orchestrator\'s job runs on the loop and the page gets the answer', async () => {
    const t = localLoop();
    try {
      const fakeAgent = { ...loadBundledAgents()[0], graphId: 'local-fake', name: 'Fake', nodes: [{ nodeId: 'code', nodeType: 'CODING_AGENT', name: 'Fake Code', config: JSON.stringify({ agent: 'fake', workspace: 'demo', input_template: '{original_query}' }), instructionName: null }] };
      t.store.putAgent(LOCAL_PARTITION, { id: fakeAgent.graphId, spec: fakeAgent, origin: 'local' });
      const orchestrator = new LocalOrchestrator({ store: t.store, agents: new AgentCatalog(t.store, []), jobs: t.local, stopJob: (jobId) => t.loop.stopJobs([jobId]), keepAliveMs: 60_000 });
      t.loop.start();
      const response = await orchestrator.generate(fakeRequest({
        method: 'POST', path: '/v1/generate-text-stream',
        body: { aiConfig: { aiVendor: 'OPENAI' }, prompt: { prompt: 'Add a line to README.md.' }, agentId: 'local-fake', client: 'web' },
      }));
      const stream = readFrames(response);
      await stream.done;
      expect(stream.failure).toBeNull();
      expect(stream.of('c').map((f) => f.v)).toEqual(['Added the line.']);
      expect(stream.frames.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
      const phases = stream.activity().filter((e) => e.type === 'step.coding').flatMap((e) => e.events as { phase?: string; type: string }[]).map((e) => e.phase ?? e.type);
      expect(phases).toEqual(['claimed', 'started', 'message', 'file_read', 'file_edit', 'usage', 'final']);
      expect(stream.activity().find((e) => e.type === 'step.end')).toMatchObject({ exit_status: 0, files_changed: [{ path: 'README.md', added: 1, removed: 0 }], response: 'Added the line.' });
      const conversationId = response.headers.get('X-Conversation-Id')!;
      expect(t.store.messages(LOCAL_PARTITION, conversationId).map((m) => [m.role, m.content])).toEqual([['user', 'Add a line to README.md.'], ['assistant', 'Added the line.']]);
      expect(t.server.calls).toEqual([]);
    } finally {
      t.cleanup();
    }
  });
});
