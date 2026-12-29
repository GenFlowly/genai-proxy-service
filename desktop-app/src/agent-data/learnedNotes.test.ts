import fs from 'fs';
import os from 'os';
import path from 'path';
import { checkLearnedNotes, describeLearned, learnedNotesInstruction, snapshotLearned, fenced } from './learnedNotes';
import { AgentDataStore } from './store';

describe('learned notes', () => {
  let root: string;
  let store: AgentDataStore;
  let dir: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'learned-'));
    store = new AgentDataStore(path.join(root, 'agent-data'));
    dir = store.notesDir(store.workspace(root), 'learned');
  });
  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const write = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);

  it('tells the agent where and how, and that nothing else outside the folder may be written', () => {
    const text = learnedNotesInstruction(dir);
    expect(text).toContain(dir);
    expect(text).toMatch(/one markdown file per fact/);
    expect(text).toMatch(/Never a secret/);
    expect(text).toMatch(/Nothing else may be written outside the working folder/);
  });

  it('keeps a good note with the run as its source, and sets the rest aside with a reason', () => {
    write('old.md', '---\nname: old\ndescription: there before\n---\nOld.\n');
    const before = snapshotLearned(dir);
    write('ports.md', '---\nname: dev-ports\ndescription: Which ports the dev servers use\n---\n\nThe web app runs on :3500 for the Mac app.\n');
    write('notes.txt', 'plain');
    write('big.md', `---\nname: big\ndescription: too long\n---\n${'x'.repeat(5_000)}\n`);
    write('bare.md', 'Tests need DynamoDB Local on 8009.\n');
    write('empty.md', '---\nname: e\ndescription: d\n---\n\n');
    write('key.md', '---\nname: key\ndescription: oops\n---\nToken: ghp_abcdefghijklmnopqrstuvwxyz0123456789\n');
    write('MEMORY.md', '# Memory Index\n\n- [Ports](ports.md) — dev ports\n');
    const outcome = checkLearnedNotes(store, dir, before, 'job_9');
    expect(outcome.kept).toEqual(['MEMORY.md', 'bare.md', 'ports.md']);
    expect(outcome.quarantined.map((q) => [q.name, q.reason]).sort()).toEqual([
      ['big.md', 'too long'],
      ['empty.md', 'no text'],
      ['key.md', 'looks like it holds a key'],
      ['notes.txt', 'not markdown'],
    ]);
    expect(fs.readFileSync(path.join(dir, 'bare.md'), 'utf8')).toMatch(/^---\nname: bare\ndescription: Tests need DynamoDB Local on 8009.\nsource: unbiase run job_9\n/);
    expect(fs.readFileSync(path.join(dir, 'ports.md'), 'utf8')).toContain('source: unbiase run job_9');
    expect(fs.readdirSync(path.join(dir, 'quarantine'))).toHaveLength(4);
    expect(fs.existsSync(path.join(dir, 'old.md'))).toBe(true);
    expect(store.listNotes(dir).map((n) => n.name).sort()).toEqual(['MEMORY', 'bare', 'dev-ports', 'old']);
    expect(describeLearned(outcome)).toEqual({
      text: 'Notes for next time: 3 learned notes kept, 4 set aside (big.md: too long; empty.md: no text; key.md: looks like it holds a key; notes.txt: not markdown).',
      kept: 3, setAside: 4,
    });
  });

  it('says nothing when the run wrote nothing, and a changed old note is checked again', () => {
    write('old.md', '---\nname: old\ndescription: d\n---\nOld.\n');
    const before = snapshotLearned(dir);
    expect(describeLearned(checkLearnedNotes(store, dir, before, 'job_1'))).toBeNull();
    fs.utimesSync(path.join(dir, 'old.md'), new Date(), new Date(Date.now() + 5_000));
    fs.appendFileSync(path.join(dir, 'old.md'), 'More.\n');
    expect(checkLearnedNotes(store, dir, before, 'job_2').kept).toEqual(['old.md']);
  });

  it('treats bare name and description lines at the top as frontmatter without fences', () => {
    expect(fenced('name: DynamoDB Local\ndescription: Start it first.\nThe tests need it.\n')).toBe('---\nname: DynamoDB Local\ndescription: Start it first.\n---\nThe tests need it.\n');
    expect(fenced('---\nname: x\n---\nbody')).toBe('---\nname: x\n---\nbody');
    expect(fenced('description: only\nbody')).toBe('description: only\nbody');
    expect(fenced('The tests need it.')).toBe('The tests need it.');
  });
});
