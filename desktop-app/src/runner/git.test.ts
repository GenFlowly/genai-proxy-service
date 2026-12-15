import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { cutBytes, MAX_DIFF_BYTES, outcome, snapshot } from './git';

// Most tests start git 16 to 25 times, a new process each: on a busy Mac that takes more than Jest's 5 s default.
jest.setTimeout(30_000);

describe('git before and after a run', () => {
  let folder: string;
  const run = (...args: string[]) => execFileSync('git', args, { cwd: folder }).toString().trim();
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'git-'));
    run('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
    run('add', '.');
    run('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('records the branch, commit and whether it was clean', async () => {
    expect(await snapshot(folder)).toEqual({ repo: true, branch: 'main', commit: run('rev-parse', 'HEAD'), dirty: false, tree: run('rev-parse', 'HEAD^{tree}') });
    fs.appendFileSync(path.join(folder, 'README.md'), 'more\n');
    expect((await snapshot(folder)) as { dirty: boolean }).toMatchObject({ dirty: true });
  });

  it('after the run: the files changed, new files included, and the diff', async () => {
    const before = await snapshot(folder);
    fs.appendFileSync(path.join(folder, 'README.md'), 'Hello.\n');
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'one\ntwo\n');
    const result = await outcome(folder, before);
    expect(result.git).toEqual({ repo: true, branch: 'main', commitBefore: (before as { commit: string }).commit,
      commitAfter: (before as { commit: string }).commit, dirtyBefore: false, dirtyAfter: true });
    expect(result.filesChanged).toEqual([{ path: 'README.md', added: 1, removed: 0 }, { path: 'notes.txt', added: 2, removed: 0 }]);
    expect(result.diff).toContain('+Hello.');
    expect(result.diff).toContain('+++ b/notes.txt\n@@ -0,0 +1,2 @@\n+one\n+two');
    expect(result.diffTruncated).toBe(false);
  });

  it('lists a new binary file the way git does, without its contents', async () => {
    const before = await snapshot(folder);
    fs.mkdirSync(path.join(folder, '__pycache__'));
    fs.writeFileSync(path.join(folder, '__pycache__', 'calc.pyc'), Buffer.from([0x6f, 0x0d, 0x0d, 0x0a, 0x00, 0x00, 0xe3, 0x01]));
    const result = await outcome(folder, before);
    expect(result.filesChanged).toEqual([{ path: '__pycache__/calc.pyc', added: 0, removed: 0 }]);
    expect(result.diff).toContain('Binary files /dev/null and b/__pycache__/calc.pyc differ');
    expect(result.diff).not.toContain('\u0000');
  });

  it("doesn't count changes the folder already had as the run's", async () => {
    fs.appendFileSync(path.join(folder, 'README.md'), 'Left by an earlier run.\n');
    fs.writeFileSync(path.join(folder, 'old.txt'), 'already here\n');
    const before = await snapshot(folder);
    expect(before).toMatchObject({ dirty: true });
    let result = await outcome(folder, before);
    expect(result.filesChanged).toEqual([]);
    expect(result.diff).toBe('');
    fs.writeFileSync(path.join(folder, 'new.txt'), 'mine\n');
    result = await outcome(folder, before);
    expect(result.filesChanged).toEqual([{ path: 'new.txt', added: 1, removed: 0 }]);
    expect(result.diff).not.toContain('earlier run');
  });

  it('leaves the folder, its index and its branches as they were', async () => {
    fs.appendFileSync(path.join(folder, 'README.md'), 'Edited.\n');
    fs.writeFileSync(path.join(folder, 'untracked.txt'), 'new\n');
    run('add', 'README.md');
    const status = run('status', '--porcelain');
    const index = fs.readFileSync(path.join(folder, '.git', 'index'));
    const refs = run('show-ref');
    await outcome(folder, await snapshot(folder));
    expect(run('status', '--porcelain')).toBe(status);
    expect(fs.readFileSync(path.join(folder, '.git', 'index')).equals(index)).toBe(true);
    expect(run('show-ref')).toBe(refs);
  });

  it('counts a commit the agent made against where the run started', async () => {
    const before = await snapshot(folder);
    fs.appendFileSync(path.join(folder, 'README.md'), 'Committed.\n');
    run('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qam', 'agent');
    const result = await outcome(folder, before);
    expect(result.git).toMatchObject({ commitAfter: run('rev-parse', 'HEAD'), dirtyAfter: false });
    expect(result.diff).toContain('+Committed.');
  });

  it('cuts a 3 MB diff at 2 MB, with a note', async () => {
    const before = await snapshot(folder);
    fs.writeFileSync(path.join(folder, 'big.txt'), 'x'.repeat(99) + '\n'.repeat(1) + ('y'.repeat(99) + '\n').repeat(30_000));
    const result = await outcome(folder, before);
    expect(result.diffTruncated).toBe(true);
    expect(Buffer.byteLength(result.diff)).toBeLessThanOrEqual(MAX_DIFF_BYTES + 100);
    expect(result.diff).toMatch(/\[The diff was cut at 2 MB\.\]\n$/);
  });

  it('says so when the folder is not a git repo', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'plain-'));
    try {
      expect(await snapshot(plain)).toEqual({ repo: false });
      expect(await outcome(plain, { repo: false })).toEqual({ git: { repo: false }, filesChanged: [], diff: '', diffTruncated: false });
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });

  it('cuts on a whole character', () => {
    expect(cutBytes('héllo', 2)).toEqual({ text: 'h', cut: true });
    expect(cutBytes('hi', 10)).toEqual({ text: 'hi', cut: false });
  });
});
