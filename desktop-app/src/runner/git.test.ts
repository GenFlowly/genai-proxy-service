import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { cutBytes, MAX_DIFF_BYTES, outcome, snapshot } from './git';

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
    expect(await snapshot(folder)).toEqual({ repo: true, branch: 'main', commit: run('rev-parse', 'HEAD'), dirty: false });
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
    expect(result.diff).toContain('+++ b/notes.txt\n+one\n+two');
    expect(result.diffTruncated).toBe(false);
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
