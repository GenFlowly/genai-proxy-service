import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FAKE_CLI_PATH, runFakeCli } from './fakeCli';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('fake CLI', () => {
  let dir: string;
  let fixture: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-cli-'));
    fixture = path.join(dir, 'fixture.jsonl');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const write = (steps: object[]) => fs.writeFileSync(fixture, steps.map((s) => JSON.stringify(s)).join('\n'));

  it('prints its arguments, then replays the fixture in order and exits with its code', async () => {
    write([{ stdout: '{"type":"a"}' }, { stdout: '{"type":"b"}', delayMs: 20 }, { stderr: 'warn' }, { exit: 3 }]);
    const run = await runFakeCli(fixture, { cwd: dir, args: ['-p', 'hello'] });
    expect(run.stdout).toEqual(['{"type":"a"}', '{"type":"b"}']);
    expect(run.stderr).toEqual([JSON.stringify({ argv: ['-p', 'hello'] }), 'warn']);
    expect(run.code).toBe(3);
  });

  it('waits no longer than it is told to before a line', async () => {
    write([{ stdout: 'a', delayMs: 600_000 }, { exit: 0 }]);
    process.env.FAKE_CLI_LONGEST_DELAY_MS = '10';
    try {
      expect((await runFakeCli(fixture, { cwd: dir })).stdout).toEqual(['a']);
    } finally {
      delete process.env.FAKE_CLI_LONGEST_DELAY_MS;
    }
  });

  it('writes files inside its working folder', async () => {
    write([{ write: { path: 'docs/README.md', append: 'line\n' } }, { write: { path: 'docs/README.md', append: 'more\n' } }]);
    const run = await runFakeCli(fixture, { cwd: dir });
    expect(run.code).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'docs/README.md'), 'utf8')).toBe('line\nmore\n');
  });

  it('refuses to write outside its working folder', async () => {
    write([{ write: { path: '../escape.txt', append: 'x' } }]);
    const run = await runFakeCli(fixture, { cwd: dir });
    expect(run.code).toBe(70);
    expect(fs.existsSync(path.join(dir, '..', 'escape.txt'))).toBe(false);
  });

  it('starts a child that dies with its process group', async () => {
    write([{ spawnChild: true }, { sleepMs: 60000 }]);
    const child = spawn(process.execPath, [FAKE_CLI_PATH], {
      cwd: dir,
      env: { ...process.env, FAKE_CLI_FIXTURE: fixture },
      detached: true,
    });
    const childPid: number = await new Promise((resolve) =>
      child.stdout.on('data', (d) => resolve(JSON.parse(String(d).trim().split('\n')[0]).childPid)),
    );
    expect(isAlive(childPid)).toBe(true);
    process.kill(-child.pid!, 'SIGKILL');
    // A killed process still shows until the system reaps it: a moment, or seconds on a busy Mac.
    for (let i = 0; i < 200 && isAlive(childPid); i++) await new Promise((r) => setTimeout(r, 100));
    expect(isAlive(childPid)).toBe(false);
  }, 30_000);

  it('exits 64 without a fixture', async () => {
    const run = await new Promise<number | null>((resolve) => {
      const env = { ...process.env };
      delete env.FAKE_CLI_FIXTURE;
      spawn(process.execPath, [FAKE_CLI_PATH], { cwd: dir, env }).on('close', resolve);
    });
    expect(run).toBe(64);
  });
});
