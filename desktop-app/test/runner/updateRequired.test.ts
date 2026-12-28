import { EventEmitter } from 'events';
import { mcpServerHandlers } from '../../src/facade/handlers/mcpServers';
import { AutoUpdaterLike, Updater, UpdateState } from '../../src/main/updater';
import { RunnerApi, UpdateRequiredError } from '../../src/runner/api';
import { Runner, RunnerState } from '../../src/runner/runner';
import { SYNC_CODES } from '../../src/sync/syncEngine';
import { LOCAL_PARTITION } from '../../src/store/buildStore';
import { call } from '../facade/handlers/fakeRequest';
import { harness, synced, USER } from '../sync/harness';
import { JOB_MS, localJob, localLoop, until } from './localLoopHarness';

jest.setTimeout(2 * JOB_MS + 30_000);

const REFUSED = { code: 'DESKTOP_UPDATE_REQUIRED', params: { minimumVersion: '0.4.0', currentRelease: '0.4.1' } };

/** Our API refusing this version: every call is a 426. */
function refusingFetch() {
  return jest.fn(async (_url: string, _init: object) => ({ status: 426, text: async () => JSON.stringify(REFUSED) }));
}

class FakeSquirrel extends EventEmitter implements AutoUpdaterLike {
  setFeedURL = jest.fn();
  checkForUpdates = jest.fn();
  quitAndInstall = jest.fn();
}

/**
 * The update-required gate as main.ts wires it (UA-464, design rule 34): a runner call's 426 stops
 * the runner and tells the updater, which shows "Update required"; the job source polls the server
 * only with a connected runner, so the local queue is all the loop takes from; nothing holds jobs.
 */
describe('a 426 from the server (UA-464)', () => {
  it('shows the update-required state and stops the server side only: a local job runs to the end, with no server poll', async () => {
    const fetchImpl = refusingFetch();
    const api = new RunnerApi('https://api.example.invalid', () => 'tok', { fetch: fetchImpl, userAgent: 'GenflowlyDesktop/0.3.0 runner/r-1' });
    const states: RunnerState[] = [];
    const runner = new Runner({ api, runnerId: 'r-1', deviceName: 'Mac', appVersion: '0.3.0', adapters: async () => [], log: () => undefined, updateRecheckMs: 60 * 60_000 });
    runner.onState((state) => states.push(state));
    const updates = new Updater({
      feedUrl: 'https://api.example.invalid/api/v1/desktop/releases', currentVersion: '0.3.0', autoUpdater: new FakeSquirrel(), log: () => undefined,
      host: { jobRunning: () => false, holdJobs: () => undefined, resumeJobs: () => undefined, endJob: async () => undefined, importRunning: () => false, cancelImport: async () => undefined, leaving: () => undefined },
      // Nothing downloads here: a 426 only puts the updater in update-required.
      files: { download: async () => '/nowhere/update.zip', offer: async () => 'http://127.0.0.1:1/feed', discard: async () => undefined },
    });
    const updateStates: UpdateState[] = [];
    updates.onState((state) => updateStates.push(state));
    api.onUpdateRequired((required) => {
      runner.updateRequired(required.minimumVersion);
      updates.required(required.minimumVersion, required.currentRelease);
    });
    const t = localLoop({ server: api, hasServer: () => runner.state.kind === 'connected' || runner.state.kind === 'running' });
    try {
      runner.signIn();
      await until(() => runner.state.kind === 'update-required', 5_000);
      expect(runner.state).toEqual({ kind: 'update-required', minimumVersion: '0.4.0' });
      expect(updates.state).toMatchObject({ kind: 'update-required', minimumVersion: '0.4.0', version: '0.4.1', currentVersion: '0.3.0' });
      expect(updates.holdsJobs).toBe(false);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl.mock.calls[0][0]).toContain('/api/v1/desktop/runners');

      if (!updates.holdsJobs) t.loop.start();
      t.local.enqueue(LOCAL_PARTITION, localJob());
      await until(() => t.store.job(LOCAL_PARTITION, 'job_local')?.status === 'finished');
      expect(t.store.job(LOCAL_PARTITION, 'job_local')).toMatchObject({ status: 'finished', exitStatus: 0, finalAnswer: 'Added the line.' });
      expect(t.seen[0]).toMatchObject({ jobId: 'job_local', source: 'local' });
      expect(t.fake.starts).toHaveLength(1);
      // The server heard nothing more: no job poll, no job call.
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(runner.state.kind).toBe('update-required');
      expect(updates.state.kind).toBe('update-required');

      // The local handlers answer as before.
      const handlers = mcpServerHandlers(t.store);
      const created = await call(handlers['mcp.create'], { body: { name: 'GitHub', command: 'npx', args: [], secretNames: ['GITHUB_TOKEN'] } });
      expect(created.status).toBe(201);
      expect((await call(handlers['mcp.list'])).body).toMatchObject({ servers: [{ name: 'GitHub' }] });
    } finally {
      runner.stop();
      t.cleanup();
    }
  });

  it('a server poll refused mid-run is an UpdateRequiredError the source backs off on, and the local job still runs', async () => {
    const polls: string[] = [];
    const server = {
      nextJob: async () => { polls.push('nextJob'); throw new UpdateRequiredError('0.4.0', null); },
      startJob: async () => { throw new UpdateRequiredError('0.4.0', null); },
      sendEvents: async () => { throw new UpdateRequiredError('0.4.0', null); },
      finish: async () => { throw new UpdateRequiredError('0.4.0', null); },
      fail: async () => { throw new UpdateRequiredError('0.4.0', null); },
      savePreference: async () => { throw new UpdateRequiredError('0.4.0', null); },
      askQuestion: async () => { throw new UpdateRequiredError('0.4.0', null); },
      questionAnswer: async () => { throw new UpdateRequiredError('0.4.0', null); },
    };
    const t = localLoop({ server });
    try {
      t.loop.start();
      t.local.enqueue(LOCAL_PARTITION, localJob());
      await until(() => t.store.job(LOCAL_PARTITION, 'job_local')?.status === 'finished');
      expect(t.store.job(LOCAL_PARTITION, 'job_local')).toMatchObject({ status: 'finished', exitStatus: 0 });
      expect(t.store.preference(LOCAL_PARTITION, 'chat', 'C1')).toMatchObject({ level: 'edit' });
      expect(polls.length).toBeGreaterThanOrEqual(1);
    } finally {
      t.cleanup();
    }
  });

  it('halts the sync with Update required while the Build store keeps answering locally', async () => {
    const h = await harness({ identity: { mode: 'signedIn', user: USER }, version: '0.3.0' });
    try {
      h.server.minimumVersion = '0.4.0';
      const mine = h.store.createConversation(USER.id, { title: 'Stuck' });
      h.engine.start();
      await synced(h);
      expect(h.engine.status()).toMatchObject({ phase: 'halted', lastError: SYNC_CODES.UPDATE_REQUIRED, pendingCount: 1 });
      const handlers = mcpServerHandlers(h.store);
      expect((await call(handlers['mcp.list'], { partition: USER.id })).status).toBe(200);
      expect(h.store.conversation(USER.id, mine.id)?.title).toBe('Stuck');
      h.store.updateConversation(USER.id, mine.id, { title: 'Still here' });
      expect(h.store.conversation(USER.id, mine.id)?.title).toBe('Still here');
      expect(h.server.pushes).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});
