import fs from 'fs';
import os from 'os';
import path from 'path';
import { ChunkIndex } from '../search/chunks';
import { fakeModel } from '../search/embedding/fakeModel';
import { SearchService } from '../search/searchService';
import { buildContextPack, buildRankedContextPack, describeContextPack, RECALL_HEADER_LINE, writeContextPack } from './contextPack';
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
    expect(pack).toMatchObject({ notes: 4, instructions: 2, leftOut: 0, ranked: false });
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
    expect(pack.text.split('\n')[0]).toBe(`# Notes from past work in this folder (${pack.leftOut} of 10 notes left out for length; the rest in their usual order)`);
    expect(describeContextPack(pack)).toContain('left out for length');
    expect(describeContextPack(pack)).not.toContain('ranked');
  });

  describe('ranked by relevance (UA-474)', () => {
    const lay = () => {
      const record = store.workspace(root);
      const memory = store.notesDir(record, 'memory');
      note(memory, 'MEMORY', '# Index\n- the notes', 'Index');
      for (let i = 0; i < 6; i++) {
        note(memory, `filler-${i}`, `Filler ${i}: ${'nothing of note. '.repeat(40)}`, `Filler ${i}`);
        fs.utimesSync(path.join(memory, `filler-${i}.md`), new Date(1_800_000_000_000 - i), new Date(1_800_000_000_000 - i));
      }
      note(memory, 'dynamo-ports', `DynamoDB Local listens on port 8000 for the tests. ${'More about dynamo ports. '.repeat(30)}`, 'Ports');
      fs.utimesSync(path.join(memory, 'dynamo-ports.md'), new Date(1_600_000_000_000), new Date(1_600_000_000_000));
      note(store.notesDir(record, 'learned'), 'learned-dynamo', 'The tests need DynamoDB Local running first.', 'Learned');
      note(store.notesDir(store.global, 'memory'), 'style', 'Prefer unittest.', 'Style');
      note(store.notesDir(store.global, 'instructions'), 'CLAUDE.md', 'Always run the tests.', 'Rules');
      return record;
    };
    const headings = (text: string) => text.split('\n').filter((l) => l.startsWith('## '));

    it('is the fixed-order pack when everything fits, without asking the ranker', async () => {
      const record = lay();
      const rank = jest.fn(async () => ['x']);
      const ranked = (await buildRankedContextPack(store, record, 100_000, 'dynamo ports', rank))!;
      expect(rank).not.toHaveBeenCalled();
      expect(ranked.text).toBe(buildContextPack(store, record, 100_000)!.text);
      expect(ranked.ranked).toBe(false);
    });

    it('over budget, keeps the instructions and the index note first, then the notes the ranker names, and says so in the first line', async () => {
      const record = lay();
      const plain = buildContextPack(store, record, 3_000)!;
      expect(headings(plain.text).some((h) => h.includes('dynamo-ports'))).toBe(false);
      const rank = jest.fn(async (prompt: string, workspaces: string[]) => {
        expect(prompt).toBe('make the dynamo tests pass on port 8000');
        expect(workspaces).toEqual([record.id, 'global']);
        return [`workspaces/${record.id}/memory/dynamo-ports.md`, `workspaces/${record.id}/memory/learned/learned-dynamo.md`, 'global/memory/style.md'];
      });
      const ranked = (await buildRankedContextPack(store, record, 3_000, 'make the dynamo tests pass on port 8000', rank))!;
      expect(ranked.ranked).toBe(true);
      expect(headings(ranked.text).slice(0, 4)).toEqual(['## Instructions: CLAUDE.md — Rules', '## Memory: MEMORY — Index', '## Memory: dynamo-ports — Ports', '## Learned: learned-dynamo — Learned']);
      expect(ranked.text.split('\n')[0]).toBe(`# Notes from past work in this folder (${ranked.leftOut} of 10 notes left out for length; the rest ranked by relevance to this run)`);
      expect(ranked.leftOut).toBeGreaterThan(0);
      expect(ranked.instructions).toBe(1);
      expect(describeContextPack(ranked)).toContain('the rest ranked by relevance to the prompt');
      expect((await buildRankedContextPack(store, record, 3_000, 'make the dynamo tests pass on port 8000', rank))!.text).toBe(ranked.text);
      expect((await buildRankedContextPack(store, record, 3_000, 'anything', async () => []))!.text).toBe(plain.text.replace('in their usual order', 'ranked by relevance to this run'));
    });

    it('falls back to the fixed order without a ranker, with an empty prompt, or when the ranker fails', async () => {
      const record = lay();
      const plain = buildContextPack(store, record, 3_000)!;
      expect((await buildRankedContextPack(store, record, 3_000, 'dynamo', null))!.text).toBe(plain.text);
      expect((await buildRankedContextPack(store, record, 3_000, '  ', async () => ['x']))!.text).toBe(plain.text);
      expect((await buildRankedContextPack(store, record, 3_000, 'dynamo', async () => { throw new Error('worker gone'); }))!.text).toBe(plain.text);
      expect(await buildRankedContextPack(store, null, 3_000, 'dynamo', async () => [])).toMatchObject({ instructions: 1 });
    });

    it('with the search service and the fake model, keeps the oldest note when it alone speaks of the prompt', async () => {
      const record = lay();
      const index = new ChunkIndex(store.paths.indexFile);
      const service = new SearchService({ index, agentData: store, models: { builtin: [fakeModel(32)] }, spawn: () => { throw new Error('no worker'); }, log: () => undefined });
      try {
        await service.indexNow();
        const rank = (prompt: string, workspaces: string[]) => service.rankNotes(prompt, workspaces);
        const pack = (await buildRankedContextPack(store, record, 3_000, 'DynamoDB Local port 8000 tests', rank))!;
        expect(pack.ranked).toBe(true);
        expect(headings(pack.text)).toContain('## Memory: dynamo-ports — Ports');
        expect(headings(pack.text)).toContain('## Learned: learned-dynamo — Learned');
        expect(headings(pack.text)[1]).toBe('## Memory: MEMORY — Index');
        expect((await buildRankedContextPack(store, record, 3_000, 'DynamoDB Local port 8000 tests', rank))!.text).toBe(pack.text);
      } finally {
        await service.stop();
        index.close();
      }
    });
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

  it('keeps the recall line in the header while the notes are ranked for the prompt', async () => {
    const record = store.workspace(root);
    const memory = store.notesDir(record, 'memory');
    for (let i = 0; i < 6; i++) note(memory, `filler-${i}`, `Filler ${i}: ${'nothing of note. '.repeat(40)}`, `Filler ${i}`);
    note(memory, 'dynamo-ports', `DynamoDB Local listens on port 8000. ${'More about dynamo ports. '.repeat(30)}`, 'Ports');
    fs.utimesSync(path.join(memory, 'dynamo-ports.md'), new Date(1_600_000_000_000), new Date(1_600_000_000_000));
    const rank = async () => [`workspaces/${record.id}/memory/dynamo-ports.md`];
    const pack = (await buildRankedContextPack(store, record, 3_000, 'dynamo port 8000', rank, { recallOn: true }))!;
    expect(pack.ranked).toBe(true);
    const [header] = pack.text.split('\n\n## ');
    expect(header.endsWith(RECALL_HEADER_LINE)).toBe(true);
    expect(header.startsWith(`# Notes from past work in this folder (${pack.leftOut} of 7 notes left out for length; the rest ranked by relevance to this run)`)).toBe(true);
    expect(pack.text.split('\n').filter((l) => l.startsWith('## '))[0]).toBe('## Memory: dynamo-ports — Ports');
    expect((await buildRankedContextPack(store, record, 3_000, 'dynamo port 8000', rank))!.text).not.toContain(RECALL_HEADER_LINE);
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
