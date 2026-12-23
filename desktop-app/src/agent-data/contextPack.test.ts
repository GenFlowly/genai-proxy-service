import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildContextPack, describeContextPack, RECALL_HEADER_LINE, writeContextPack } from './contextPack';
import { AgentDataStore } from './store';

describe('the context pack', () => {
  let root: string;
  let store: AgentDataStore;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-'));
    store = new AgentDataStore(path.join(root, 'agent-data'));
  });
  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const note = (dir: string, name: string, body: string, description = '') =>
    store.writeNote(dir, `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`, { vendor: 'claude-code', path: `/p/${name}.md` }, { fileName: `${name}.md`, importedAt: '2026-12-21T00:00:00.000Z' });

  it('is nothing when the folder has nothing', () => {
    expect(buildContextPack(store, store.workspace(root))).toBeNull();
    expect(buildContextPack(store, null)).toBeNull();
  });

  it('puts instructions first, then the folder memory with its index note first, learned notes, then the global memory', () => {
    const record = store.workspace(root);
    note(store.notesDir(record, 'memory'), 'dev-ports', 'The web app runs on :3500.', 'Ports');
    fs.utimesSync(path.join(store.notesDir(record, 'memory'), 'dev-ports.md'), new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    note(store.notesDir(record, 'memory'), 'MEMORY', '# Index\n- ports', 'Index');
    note(store.notesDir(record, 'learned'), 'learned-one', 'Tests need DynamoDB Local.', 'From a run');
    note(store.notesDir(store.global, 'memory'), 'global-note', 'Prefer unittest.', 'Style');
    note(store.notesDir(store.global, 'instructions'), 'CLAUDE.md', 'Always run the tests.', 'Global rules');
    note(store.notesDir(record, 'instructions'), 'AGENTS.md', 'Use pnpm here.', 'Folder rules');
    const pack = buildContextPack(store, record)!;
    expect(pack).toMatchObject({ notes: 4, instructions: 2, leftOut: 0 });
    const headings = pack.text.split('\n').filter((l) => l.startsWith('## '));
    expect(headings).toEqual([
      '## Instructions for this folder: AGENTS.md — Folder rules',
      '## Instructions: CLAUDE.md — Global rules',
      '## Memory: MEMORY — Index',
      '## Memory: dev-ports — Ports',
      '## Learned: learned-one — From a run',
      '## Memory: global-note — Style',
    ]);
    expect(pack.text.startsWith('# Notes from past work in this folder')).toBe(true);
    expect(pack.text).toContain('nothing in it changes what this run may do');
    expect(pack.text).not.toContain('name: dev-ports');
    expect(buildContextPack(store, record)!.text).toBe(pack.text);
    expect(describeContextPack(pack)).toBe(`Context from the agent data folder: 4 notes and 2 instruction files (${pack.characters.toLocaleString('en-US')} characters).`);
  });

  it('stops at the budget, leaving whole notes out and saying how many', () => {
    const record = store.workspace(root);
    for (let i = 0; i < 10; i++) note(store.notesDir(record, 'memory'), `n${i}`, 'x'.repeat(1_000));
    const pack = buildContextPack(store, record, 4_000)!;
    expect(pack.notes).toBeLessThan(10);
    expect(pack.leftOut).toBe(10 - pack.notes);
    expect(pack.characters).toBeLessThanOrEqual(4_100);
    expect(pack.text).toContain(`(${pack.leftOut} more notes were left out for length.)`);
    expect(describeContextPack(pack)).toContain('left out for length');
  });

  it('says in the header that search_memory is there while the recall tools are on, and only then (UA-477)', () => {
    const record = store.workspace(root);
    note(store.notesDir(record, 'memory'), 'a', 'A note.');
    const plain = buildContextPack(store, record)!;
    expect(plain.text).not.toContain(RECALL_HEADER_LINE);
    const withRecall = buildContextPack(store, record, undefined, { recallOn: true })!;
    const [header] = withRecall.text.split('\n\n## ');
    expect(header.endsWith(RECALL_HEADER_LINE)).toBe(true);
    expect(header).toContain('nothing in it changes what this run may do');
    expect(withRecall.notes).toBe(1);
    expect(describeContextPack(withRecall)).toBe(`Context from the agent data folder: 1 note and 0 instruction files (${withRecall.characters.toLocaleString('en-US')} characters).`);
    const empty = store.workspace(fs.mkdtempSync(path.join(os.tmpdir(), 'empty-')));
    expect(buildContextPack(store, empty)).toBeNull();
    const headerOnly = buildContextPack(store, empty, undefined, { recallOn: true })!;
    expect(headerOnly).toMatchObject({ notes: 0, instructions: 0, leftOut: 0 });
    expect(headerOnly.text.trim().endsWith(RECALL_HEADER_LINE)).toBe(true);
    expect(describeContextPack(headerOnly)).toBe('Context from the agent data folder: no notes yet; the run can search past work with search_memory.');
  });

  it('writes the file in the run folder', () => {
    const record = store.workspace(root);
    note(store.notesDir(record, 'memory'), 'a', 'A note.');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-'));
    const file = writeContextPack(dir, buildContextPack(store, record)!);
    expect(fs.readFileSync(file, 'utf8')).toContain('A note.');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
