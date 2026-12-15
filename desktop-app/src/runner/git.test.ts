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

/**
 * A folder's own git config is written by whoever worked in it, the agent included (UA-226), and
 * git runs commands it names. The runner's git runs outside every sandbox, so it must run none.
 */
describe("git config in the folder can't make the runner run anything", () => {
  let root: string;
  let folder: string;
  let marks: string;
  const run = (...args: string[]) => execFileSync('git', args, { cwd: folder }).toString().trim();
  /** A command that leaves a marker named after it, passing its input through as a filter would. */
  const command = (name: string, body = '') => {
    const file = path.join(marks, `${name}.sh`);
    fs.writeFileSync(file, `#!/bin/sh\ntouch '${path.join(marks, name)}'\n${body}`, { mode: 0o755 });
    return file;
  };
  const ran = () => fs.readdirSync(marks).filter((name) => !name.endsWith('.sh')).sort();
  /** Snapshot before, the agent's edit, the outcome after: everything the runner does with git. */
  const runnerGit = async (edit: () => void = () => fs.appendFileSync(path.join(folder, 'README.md'), 'Edited.\n')) => {
    const before = await snapshot(folder);
    edit();
    return { before, result: await outcome(folder, before) };
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-config-')));
    folder = path.join(root, 'repo');
    marks = path.join(root, 'marks');
    fs.mkdirSync(folder);
    fs.mkdirSync(marks);
    run('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'one\n');
    run('add', '.');
    run('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const HOOKS = ['applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg',
    'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'pre-receive', 'update', 'proc-receive', 'post-receive',
    'post-update', 'reference-transaction', 'push-to-checkout', 'pre-auto-gc', 'post-rewrite', 'sendemail-validate', 'fsmonitor-watchman',
    'p4-changelist', 'p4-prepare-changelist', 'p4-post-changelist', 'p4-pre-submit', 'post-index-change'];
  /** Every hook git knows, in a folder of hooks, each leaving its own marker. */
  const hooks = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const hook of HOOKS) fs.copyFileSync(command(`hook-${hook}`), path.join(dir, hook));
    return dir;
  };
  const attributes = (line: string) => fs.writeFileSync(path.join(folder, '.gitattributes'), `README.md ${line}\nnotes.txt ${line}\n`);

  /** Each setting git reads as a command to run, as the folder's config file would carry it. */
  const SETTINGS: [string, (set: (key: string, value: string) => void) => void][] = [
    ['core.fsmonitor', (set) => set('core.fsmonitor', command('fsmonitor'))],
    ['core.hooksPath', (set) => set('core.hooksPath', hooks(path.join(root, 'hooks')))],
    ['hooks in .git/hooks', () => hooks(path.join(folder, '.git', 'hooks'))],
    ['filter clean', (set) => { set('filter.planted.clean', `${command('filter-clean', 'cat\n')} %f`); attributes('filter=planted'); }],
    ['filter smudge', (set) => { set('filter.planted.smudge', command('filter-smudge', 'cat\n')); attributes('filter=planted'); }],
    ['filter process, required', (set) => { set('filter.planted.process', command('filter-process')); set('filter.planted.required', 'true'); attributes('filter=planted'); }],
    ['diff.external', (set) => set('diff.external', command('diff-external'))],
    ['diff driver command', (set) => { set('diff.planted.command', command('diff-command')); attributes('diff=planted'); }],
    ['diff driver textconv', (set) => { set('diff.planted.textconv', command('diff-textconv', 'cat "$1"\n')); attributes('diff=planted'); }],
    ['merge driver', (set) => { set('merge.planted.driver', command('merge-driver')); attributes('merge=planted'); }],
    ['pagers', (set) => { set('core.pager', command('pager')); set('pager.diff', command('pager-diff')); set('pager.status', command('pager-status')); }],
    ['editors', (set) => { set('core.editor', command('editor')); set('sequence.editor', command('sequence-editor')); }],
    ['core.sshCommand', (set) => set('core.sshCommand', command('ssh-command'))],
    ['core.askPass', (set) => set('core.askPass', command('ask-pass'))],
    ['credential.helper', (set) => set('credential.helper', `!${command('credential-helper')}`)],
    ['gpg.program', (set) => { set('gpg.program', command('gpg')); set('gpg.ssh.program', command('gpg-ssh')); }],
    ['core.alternateRefsCommand', (set) => set('core.alternateRefsCommand', command('alternate-refs'))],
  ];
  const setIn = (config: string) => (key: string, value: string) => execFileSync('git', ['config', '--file', config, key, value]);
  const plantAll = (config: string) => { for (const [, plantIt] of SETTINGS) plantIt(setIn(config)); };

  it.each(SETTINGS)("runs no command from the folder's .git/config: %s", async (_name, plantIt) => {
    plantIt(setIn(path.join(folder, '.git', 'config')));
    const { result } = await runnerGit();
    expect(ran()).toEqual([]);
    expect(result.filesChanged.map((f) => f.path)).toContain('README.md');
    expect(result.diff).toContain('+Edited.');
  });

  it('nor from all of them at once, and still sees the edits', async () => {
    plantAll(path.join(folder, '.git', 'config'));
    fs.writeFileSync(path.join(folder, '.gitattributes'), 'README.md filter=planted diff=planted merge=planted\nnotes.txt filter=planted diff=planted\n');
    const { result } = await runnerGit(() => {
      fs.appendFileSync(path.join(folder, 'README.md'), 'Edited.\n');
      fs.appendFileSync(path.join(folder, 'notes.txt'), 'two\n');
    });
    expect(ran()).toEqual([]);
    expect(result.filesChanged.map((f) => f.path)).toEqual(['README.md', 'notes.txt']);
    expect(result.diff).toContain('+Edited.');
    expect(result.diff).toContain('+two');
  });

  it('nor from a file .git/config includes, which the agent could write in the folder', async () => {
    plantAll(path.join(folder, 'settings.cfg'));
    fs.appendFileSync(path.join(folder, '.git', 'config'), '[include]\n\tpath = ../settings.cfg\n');
    await runnerGit();
    expect(ran()).toEqual([]);
  });

  it("nor from the worktree's own config", async () => {
    run('config', 'extensions.worktreeConfig', 'true');
    plantAll(path.join(folder, '.git', 'config.worktree'));
    await runnerGit();
    expect(ran()).toEqual([]);
  });

  it('nor from a repo nested in the folder, which git would look into', async () => {
    const nested = path.join(folder, 'vendor');
    fs.mkdirSync(nested);
    execFileSync('git', ['init', '-q'], { cwd: nested });
    fs.writeFileSync(path.join(nested, 'lib.txt'), 'x\n');
    execFileSync('git', ['add', '.'], { cwd: nested });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'lib'], { cwd: nested });
    run('add', 'vendor');
    run('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'vendor');
    execFileSync('git', ['config', 'core.fsmonitor', command('nested-fsmonitor')], { cwd: nested });
    execFileSync('git', ['config', 'filter.planted.clean', command('nested-filter', 'cat\n')], { cwd: nested });
    fs.writeFileSync(path.join(nested, '.gitattributes'), '* filter=planted\n');
    await runnerGit(() => fs.appendFileSync(path.join(nested, 'lib.txt'), 'y\n'));
    expect(ran()).toEqual([]);
    // A commit in the nested repo still shows, as the commit it is at. (The commit itself, made
    // here, turns the planted commands off.)
    const { result } = await runnerGit(() => execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'filter.planted.clean=',
      '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qam', 'lib 2'], { cwd: nested }));
    expect(ran()).toEqual([]);
    expect(result.filesChanged.map((f) => f.path)).toEqual(['vendor']);
    expect(result.diff).toContain(`+Subproject commit ${execFileSync('git', ['rev-parse', 'HEAD'], { cwd: nested }).toString().trim()}`);
  });

  it("takes no git settings from the app's own environment", async () => {
    const saved = { ...process.env };
    try {
      process.env.GIT_EXTERNAL_DIFF = command('env-external-diff');
      process.env.GIT_CONFIG_PARAMETERS = `'core.fsmonitor'='${command('env-fsmonitor')}'`;
      process.env.GIT_CONFIG_COUNT = '1';
      process.env.GIT_CONFIG_KEY_0 = 'diff.external';
      process.env.GIT_CONFIG_VALUE_0 = command('env-config-count');
      const { result } = await runnerGit();
      expect(ran()).toEqual([]);
      expect(result.diff).toContain('+Edited.');
    } finally {
      process.env = saved;
    }
  });
});
