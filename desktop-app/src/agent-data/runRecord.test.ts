import fs from 'fs';
import os from 'os';
import path from 'path';
import { RunRecorder } from './runRecord';
import { AgentDataStore } from './store';

describe('the run record', () => {
  let root: string;
  let store: AgentDataStore;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'runrec-'));
    store = new AgentDataStore(path.join(root, 'agent-data'));
  });
  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps every event as it goes, and indexes the run as a conversation of its own when it ends', () => {
    const record = store.workspace(root, 'demo');
    let tick = 0;
    const now = () => new Date(Date.UTC(2026, 11, 21, 10, 0, tick++));
    const recorder = new RunRecorder(store, record, { jobId: 'job_1', agent: 'Claude Code', prompt: 'Fix the flaky test', startedAt: new Date(Date.UTC(2026, 11, 21, 9, 59)) }, now);
    recorder.push({ type: 'message', text: 'Looking.' });
    recorder.push({ type: 'file_read', path: 'tests/test_x.py' });
    recorder.push({ type: 'command', status: 'finished', id: 'c1', command: 'pytest', exitCode: 0, output: 'ok' });
    recorder.push({ type: 'usage', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
    recorder.push({ type: 'final', text: 'Fixed it.', isError: false });
    recorder.finish({ status: 'finished', exitCode: 0 });
    const listed = store.index.listConversations({ folderId: record.id });
    expect(listed.total).toBe(1);
    expect(listed.items[0]).toMatchObject({ id: 'unbiase:job_1', vendor: 'unbiase', title: 'Fix the flaky test', model: 'Claude Code', turns: 3, startedAt: '2026-12-21T09:59:00.000Z' });
    expect(store.index.turns('unbiase:job_1').map((t) => [t.role, t.text])).toEqual([['user', 'Fix the flaky test'], ['assistant', 'Looking.'], ['assistant', 'Fixed it.']]);
    expect(store.index.events('unbiase:job_1').map((e) => e.event.type)).toEqual(['file_read', 'command', 'usage']);
    const lines = fs.readFileSync(listed.items[0].rawPath!, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ type: 'run', jobId: 'job_1', prompt: 'Fix the flaky test' });
    expect(lines.at(-1)).toMatchObject({ type: 'result', status: 'finished' });
    expect(lines).toHaveLength(7);
    expect(store.index.listConversations({ vendor: 'unbiase' }).total).toBe(1);
  });
});
