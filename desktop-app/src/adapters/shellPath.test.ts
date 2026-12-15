import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { askLoginShell, commonBinFolders, findOnPath, LOGIN_SHELL_LIMIT_MS, loginShellPath, resolveCli, withUsualFolders } from './shellPath';

/** These start a real login shell: on a busy Mac that can take more than Jest's 5 s default. */
const LOGIN_SHELL_TEST_MS = 30_000;

describe('finding a coding CLI', () => {
  let dir: string;
  const saved = { ...process.env };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bin-'));
    fs.mkdirSync(path.join(dir, 'a'));
    fs.mkdirSync(path.join(dir, 'b'));
    fs.writeFileSync(path.join(dir, 'a', 'claude'), '', { mode: 0o644 });
    fs.writeFileSync(path.join(dir, 'b', 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    process.env = { ...saved };
  });

  it('takes the first executable on the PATH, skipping one that cannot run', () => {
    expect(findOnPath('claude', `${dir}/a:${dir}/b`)).toBe(path.join(dir, 'b', 'claude'));
    expect(findOnPath('codex', `${dir}/a:${dir}/b`)).toBeNull();
    expect(findOnPath('claude', '')).toBeNull();
  });

  it("the login shell's PATH has the usual install folders, so an app opened from the Dock finds Homebrew's", async () => {
    const found = (await loginShellPath()).split(':');
    expect(found).toEqual(expect.arrayContaining(['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')]));
    expect(commonBinFolders('/Users/dev')).toContain('/Users/dev/.claude/local');
  }, LOGIN_SHELL_TEST_MS);

  it('an unpackaged app takes the CLI from GENFLOWLY_CLI_PATH_<AGENT>; a packaged one never does', async () => {
    const fakeCli = path.join(dir, 'b', 'claude');
    process.env.GENFLOWLY_CLI_PATH_CLAUDE_CODE = fakeCli;
    expect((await resolveCli('claude-code', 'no-such-binary', false)).file).toBe(fakeCli);
    expect((await resolveCli('claude-code', 'no-such-binary', true)).file).toBeNull();
    process.env.GENFLOWLY_CLI_PATH_CLAUDE_CODE = path.join(dir, 'missing');
    expect((await resolveCli('claude-code', 'claude', false)).file).toBeNull();
  }, LOGIN_SHELL_TEST_MS);
});

describe('asking the login shell for its PATH', () => {
  /**
   * The app's limit. Its startup files must have run by then: they write the pids these tests
   * check. Idle zsh gets there in 20 ms, but with test:coverage and the e2e suite running, 1 s once
   * wasn't enough.
   */
  const LIMIT_MS = LOGIN_SHELL_LIMIT_MS;
  /** Room for ending the shell on a busy Mac: far less than the startup files would take. */
  const MARGIN_MS = 2_000;
  let zdotdir: string;
  beforeEach(() => {
    zdotdir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdotdir-'));
  });
  afterEach(() => fs.rmSync(zdotdir, { recursive: true, force: true }));

  /** A zsh whose only startup file of the person's is this .zshrc, in a test ZDOTDIR. */
  const shellWith = (zshrc: string): NodeJS.ProcessEnv => {
    fs.writeFileSync(path.join(zdotdir, '.zshrc'), zshrc);
    return { ...process.env, ZDOTDIR: zdotdir };
  };
  const pidIn = (name: string) => Number(fs.readFileSync(path.join(zdotdir, name), 'utf8'));
  /** Whether a process group has no process left, once the system has reaped what was killed. */
  const groupGone = async (pgid: number) => {
    for (let i = 0; i < 50; i++) {
      try {
        execFileSync('pgrep', ['-g', String(pgid)]);
      } catch {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  };
  /** A killed process stays in the table until the system reaps it; pgrep already leaves it out. */
  const processGone = async (pid: number) => {
    for (let i = 0; i < 50; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  };

  it('a normal shell gives the PATH its startup files set, as the shell itself prints it', async () => {
    const env = shellWith('export PATH="/opt/ua211/bin:$PATH"\n');
    const printed = execFileSync('/bin/zsh', ['-ilc', 'printf "%s" "$PATH"'], { env }).toString();
    expect(printed.startsWith('/opt/ua211/bin:')).toBe(true);
    expect(await askLoginShell('/bin/zsh', env)).toBe(printed);
  }, LOGIN_SHELL_TEST_MS);

  it('a shell slower than the limit is ended at the limit, and nothing of it is left', async () => {
    const env = shellWith('echo $$ > "$ZDOTDIR/shell.pid"\nsleep 60\n');
    const started = Date.now();
    expect(await askLoginShell('/bin/zsh', env, LIMIT_MS)).toBeNull();
    expect(Date.now() - started).toBeLessThan(LIMIT_MS + MARGIN_MS);
    expect(await groupGone(pidIn('shell.pid'))).toBe(true);
  }, LOGIN_SHELL_TEST_MS);

  it('a shell that never returns is ended at the limit, with the child it started', async () => {
    const env = shellWith('echo $$ > "$ZDOTDIR/shell.pid"\nsleep 600 &\necho $! > "$ZDOTDIR/child.pid"\nwhile true; do sleep 1; done\n');
    const started = Date.now();
    expect(await askLoginShell('/bin/zsh', env, LIMIT_MS)).toBeNull();
    expect(Date.now() - started).toBeLessThan(LIMIT_MS + MARGIN_MS);
    expect(await groupGone(pidIn('shell.pid'))).toBe(true);
    expect(await processGone(pidIn('child.pid'))).toBe(true);
  }, LOGIN_SHELL_TEST_MS);

  it('what the startup files leave running ends with the shell, and its PATH still counts', async () => {
    const env = shellWith('echo $$ > "$ZDOTDIR/shell.pid"\nsleep 600 &\nexport PATH="/opt/ua211/bin:$PATH"\n');
    const found = await askLoginShell('/bin/zsh', env, LIMIT_MS + MARGIN_MS);
    expect(found?.startsWith('/opt/ua211/bin:')).toBe(true);
    expect(await groupGone(pidIn('shell.pid'))).toBe(true);
  }, LOGIN_SHELL_TEST_MS);

  it("without the shell's PATH, it is this app's own PATH and the usual install folders, each once", () => {
    expect(withUsualFolders(null, '/usr/bin:/bin:/custom/bin')).toBe(['/usr/bin', '/bin', '/custom/bin',
      ...commonBinFolders().filter((folder) => !['/usr/bin', '/bin'].includes(folder))].join(':'));
    expect(withUsualFolders('/opt/ua211/bin:/usr/bin', '/usr/bin').split(':').slice(0, 2)).toEqual(['/opt/ua211/bin', '/usr/bin']);
  });
});
