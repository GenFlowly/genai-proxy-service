import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventQueue } from '../../src/adapters/queue';
import { Adapter, AgentEvent, AgentRun, RunResult, StartOptions } from '../../src/adapters/types';
import { AgentCatalog, loadBundledAgents } from '../../src/facade/handlers/agents';
import { LocalOrchestrator } from '../../src/facade/orchestrator/orchestrator';
import type { ServerEvent } from '../../src/runner/events';
import type { Job } from '../../src/runner/job';
import { JobLoop } from '../../src/runner/jobLoop';
import { JobSource } from '../../src/runner/jobSource';
import { LocalJobApi, type JobApi } from '../../src/runner/localJobApi';
import { Workspaces } from '../../src/runner/workspaces';
import { LOCAL_PARTITION } from '../../src/store/buildStore';
import { fakeRequest, tempStore } from '../facade/handlers/fakeRequest';
import { readFrames } from '../facade/orchestrator/harness';

/** One job starts git about 16 times; on a loaded machine that takes seconds (see jobLoop.test.ts). */
const JOB_MS = 60_000;
jest.setTimeout(2 * JOB_MS + 30_000);

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, ms = JOB_MS): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await wait(5);
  }
}

function gitRepo(): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'local-job-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

/** An adapter whose run reads and edits README.md, then finishes. */
function fakeAdapter() {
  const starts: StartOptions[] = [];
  const adapter: Adapter = {
    id: 'fake', name: 'Fake Code', reviews: false,
    check: async () => ({ installed: true, version: '1.0.0', signedIn: true }),
    args: () => [],
    async start(options): Promise<AgentRun> {
      starts.push(options);
      const queue = new EventQueue<AgentEvent>();
      const result = (async (): Promise<RunResult> => {
        queue.push({ type: 'message', text: 'Reading the README.' });
        queue.push({ type: 'file_read', path: path.join(options.folder, 'README.md') });
        fs.appendFileSync(path.join(options.folder, 'README.md'), 'Hello from the agent.\n');
        queue.push({ type: 'file_edit', path: path.join(options.folder, 'README.md') });
        queue.push({ type: 'usage', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 });
        queue.push({ type: 'final', text: 'Added the line.', isError: false });
        queue.end();
        return { status: 'finished', exitCode: 0, finalAnswer: 'Added the line.', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 } };
      })();
      return { events: queue, result, stop: async () => { await result; } };
    },
  };
  return { adapter, starts };
}

/** A server that must never hear of a local job. */
function silentServer() {
  const calls: string[] = [];
  const api: JobApi = {
    nextJob: async () => {
      await wait(10);
      return { status: 204, body: null };
    },
    startJob: async (_r, jobId) => (calls.push(`startJob ${jobId}`), { status: 204, body: null }),
    sendEvents: async (_r, jobId) => (calls.push(`sendEvents ${jobId}`), { status: 200, body: {} }),
    finish: async (_r, jobId) => (calls.push(`finish ${jobId}`), { status: 200, body: {} }),
    fail: async (_r, jobId) => (calls.push(`fail ${jobId}`), { status: 200, body: {} }),
    savePreference: async () => (calls.push('savePreference'), { status: 200, body: {} }),
    askQuestion: async () => (calls.push('askQuestion'), { status: 200, body: {} }),
    questionAnswer: async () => (calls.push('questionAnswer'), { status: 204, body: null }),
  };
  return { api, calls };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-loop-'));
  const repo = gitRepo();
  const temp = tempStore();
  const local = new LocalJobApi(temp.store, { sleep: (ms) => wait(Math.min(ms, 10)) });
  const server = silentServer();
  const source = new JobSource({ server: server.api, hasServer: () => true, local, sleep: (ms) => wait(Math.min(ms, 10)) });
  const fake = fakeAdapter();
  const seen: (Job | null)[] = [];
  const recorded: { job: Job; events: AgentEvent[]; result?: RunResult }[] = [];
  const loop = new JobLoop({
    api: source, runnerId: 'r-1',
    adapters: { get: (id) => (id === 'fake' ? fake.adapter : undefined), check: () => fake.adapter.check() },
    workspaces: new Workspaces(path.join(dir, 'workspaces.json')),
    dialogs: { chooseFolder: async () => repo, approve: async () => ({ level: 'edit', remember: 'chat', servers: [] }) },
    currentJobPath: path.join(dir, 'current-job.json'),
    log: () => undefined,
    onJob: (running) => void seen.push(running?.job ?? null),
    recordRun: (job) => {
      const entry: (typeof recorded)[number] = { job, events: [] };
      recorded.push(entry);
      return { push: (event) => void entry.events.push(event), finish: (result) => { entry.result = result; } };
    },
    sleep: (ms) => wait(Math.min(ms, 5)), waitSec: 1,
  });
  const cleanup = () => {
    loop.pause();
    temp.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  };
  return { ...temp, local, source, server, fake, loop, seen, recorded, repo, cleanup };
}

describe('a local job through the real job loop (UA-452, UA-455)', () => {
  it('leaves a complete record in the store and the Mac\'s run record, asks the server nothing, and saves the dialog\'s preference locally', async () => {
    const t = setup();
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
    const t = setup();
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
