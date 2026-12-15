import fs from 'fs';
import os from 'os';
import path from 'path';
import { commonBinFolders, findOnPath, loginShellPath, resolveCli } from './shellPath';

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
