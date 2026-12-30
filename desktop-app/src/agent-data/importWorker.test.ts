import fs from 'fs';
import os from 'os';
import path from 'path';
import { runWorker } from './importWorker';
import { vendorHomes } from './paths';
import { AgentDataStore } from './store';
import type { FromWorker, ToWorker, WorkerPort } from './workerProtocol';
import { FakeHome, layClaudeCodeHome } from '../../test/agent-data/fakeHomes';

/** A port the test holds both ends of. */
function fakePort() {
  const out: FromWorker[] = [];
  let listener: ((m: ToWorker) => void) | null = null;
  const port: WorkerPort = {
    send: (message) => out.push(message),
    onMessage: (l) => {
      listener = l;
    },
  };
  return { port, out, deliver: (m: ToWorker) => listener?.(m) };
}

describe('the import worker', () => {
  let home: FakeHome;
  let root: string;
  beforeEach(() => {
    home = new FakeHome();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-'));
  });
  afterEach(() => {
    home.remove();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('runs the vendor it is started for against the store it is given, reporting progress and the summary', async () => {
    layClaudeCodeHome(home);
    const { port, out, deliver } = fakePort();
    const exit = jest.fn();
    await runWorker(port, exit);
    deliver({ type: 'start', vendor: 'claude-code', storeRoot: path.join(root, 'agent-data'), homes: vendorHomes({}, home.root, home.root) });
    while (!out.some((m) => m.type === 'done' || m.type === 'failed')) await new Promise((r) => setTimeout(r, 20));
    const done = out.find((m) => m.type === 'done');
    expect(done).toMatchObject({ type: 'done', summary: { vendor: 'claude-code', counts: { conversations: 3, notes: 2 } } });
    expect(out.filter((m) => m.type === 'progress').length).toBeGreaterThan(2);
    expect(exit).toHaveBeenCalledWith(0);
    const store = new AgentDataStore(path.join(root, 'agent-data'));
    expect(store.index.listConversations().total).toBe(3);
    store.close();
  });

  it('stops when cancelled, and says so', async () => {
    layClaudeCodeHome(home);
    const { port, out, deliver } = fakePort();
    await runWorker(port, jest.fn());
    deliver({ type: 'cancel' });
    deliver({ type: 'start', vendor: 'claude-code', storeRoot: path.join(root, 'agent-data'), homes: vendorHomes({}, home.root, home.root) });
    while (!out.some((m) => m.type === 'done')) await new Promise((r) => setTimeout(r, 20));
    expect(out.find((m) => m.type === 'done')).toMatchObject({ summary: { cancelled: true, counts: { conversations: 0 } } });
  });

  it('fails a vendor it has no importer for', async () => {
    const { port, out, deliver } = fakePort();
    const exit = jest.fn();
    await runWorker(port, exit);
    deliver({ type: 'start', vendor: 'cursor', storeRoot: path.join(root, 'agent-data'), homes: vendorHomes({}, home.root, home.root) });
    await new Promise((r) => setTimeout(r, 20));
    expect(out).toEqual([{ type: 'failed', message: 'No importer for cursor.', error: 'NO_IMPORTER' }]);
    expect(exit).toHaveBeenCalledWith(2);
  });
});
