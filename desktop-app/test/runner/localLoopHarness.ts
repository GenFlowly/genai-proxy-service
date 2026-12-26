import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventQueue } from '../../src/adapters/queue';
import { Adapter, AgentEvent, AgentRun, RunResult, StartOptions } from '../../src/adapters/types';
import type { Job } from '../../src/runner/job';
import { JobLoop } from '../../src/runner/jobLoop';
import { JobSource } from '../../src/runner/jobSource';
import { LocalJobApi, type JobApi } from '../../src/runner/localJobApi';
import { LocalLevels } from '../../src/runner/localLevels';
import { Workspaces } from '../../src/runner/workspaces';
import { tempStore } from '../facade/handlers/fakeRequest';

/** One job starts git about 16 times; on a loaded machine that takes seconds (see jobLoop.test.ts). */
export const JOB_MS = 60_000;

export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until(condition: () => boolean, ms = JOB_MS): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await wait(5);
  }
}

export function gitRepo(): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'local-job-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

/** An adapter whose run reads and edits README.md, then finishes. */
export function fakeAdapter() {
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
export function silentServer() {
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

export interface LocalLoopOptions {
  /** The server's job calls; the silent server when not given. */
  server?: JobApi;
  /** Whether the server may be polled (main.ts: a token and a connected runner); always, when not given. */
  hasServer?: () => boolean;
}

/** The real job loop over the Mac's own queue and a server, with a fake adapter in a fresh git repo. */
export function localLoop(options: LocalLoopOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-loop-'));
  const repo = gitRepo();
  const temp = tempStore();
  const local = new LocalJobApi(temp.store, { sleep: (ms) => wait(Math.min(ms, 10)) });
  const server = silentServer();
  const source = new JobSource({ server: options.server ?? server.api, hasServer: options.hasServer ?? (() => true), local, sleep: (ms) => wait(Math.min(ms, 10)) });
  const fake = fakeAdapter();
  const seen: (Job | null)[] = [];
  const recorded: { job: Job; events: AgentEvent[]; result?: RunResult }[] = [];
  const loop = new JobLoop({
    api: source, runnerId: 'r-1',
    adapters: { get: (id) => (id === 'fake' ? fake.adapter : undefined), check: () => fake.adapter.check() },
    workspaces: new Workspaces(path.join(dir, 'workspaces.json')),
    dialogs: { chooseFolder: async () => repo, approve: async () => ({ level: 'edit', remember: 'chat', servers: [] }), allowPath: async () => 'deny' },
    currentJobPath: path.join(dir, 'current-job.json'),
    localLevels: new LocalLevels(path.join(dir, 'coding-levels.json')),
    appDirs: [],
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

/** A local job as the Build page queues one. */
export function localJob(jobId = 'job_local', prompt = 'Add a line to README.md.'): Job {
  return {
    jobId, runId: 'run_1', nodeId: 'code', status: 'queued', prompt,
    settings: { agent: 'fake', workspace: 'demo', stepName: 'Fix the build', agentName: 'Site fixer', timeLimitMinutes: 30 },
    preferences: { level: null, source: 'none', conversationId: 'C1', projectId: null, agentId: null, mcpServers: [] },
  };
}
