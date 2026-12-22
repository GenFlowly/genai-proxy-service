import fs from 'fs';
import os from 'os';
import path from 'path';
import { checkLearnedNotes, describeLearned, learnedNotesInstruction, snapshotLearned } from './learnedNotes';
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
    write('bare.md', 'No frontmatter here.\n');
    write('key.md', '---\nname: key\ndescription: oops\n---\nToken: ghp_abcdefghijklmnopqrstuvwxyz0123456789\n');
    write('MEMORY.md', '# Memory Index\n\n- [Ports](ports.md) — dev ports\n');
    const outcome = checkLearnedNotes(store, dir, before, 'job_9');
    expect(outcome.kept).toEqual(['MEMORY.md', 'ports.md']);
    expect(outcome.quarantined.map((q) => [q.name, q.reason]).sort()).toEqual([
      ['bare.md', 'no name, description or text'],
      ['big.md', 'too long'],
      ['key.md', 'looks like it holds a key'],
      ['notes.txt', 'not markdown'],
    ]);
    expect(fs.readFileSync(path.join(dir, 'ports.md'), 'utf8')).toContain('source: unbiase run job_9');
    expect(fs.readdirSync(path.join(dir, 'quarantine'))).toHaveLength(4);
    expect(fs.existsSync(path.join(dir, 'old.md'))).toBe(true);
    expect(store.listNotes(dir).map((n) => n.name)).toEqual(['MEMORY', 'dev-ports', 'old']);
    expect(describeLearned(outcome)).toBe('Notes for next time: 2 learned notes kept, 4 set aside (bare.md: no name, description or text; big.md: too long; key.md: looks like it holds a key; notes.txt: not markdown).');
  });

  it('says nothing when the run wrote nothing, and a changed old note is checked again', () => {
    write('old.md', '---\nname: old\ndescription: d\n---\nOld.\n');
    const before = snapshotLearned(dir);
    expect(describeLearned(checkLearnedNotes(store, dir, before, 'job_1'))).toBeNull();
    fs.utimesSync(path.join(dir, 'old.md'), new Date(), new Date(Date.now() + 5_000));
    fs.appendFileSync(path.join(dir, 'old.md'), 'More.\n');
    expect(checkLearnedNotes(store, dir, before, 'job_2').kept).toEqual(['old.md']);
  });
});
