import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AgentEvent, PermissionLevel, RunResult } from '../types';
import { createOpenCodeAdapter } from './index';

/**
 * Real OpenCode runs, opt-in: RUN_REAL_CLI=1 npx jest src/adapters/opencode/real.test.ts. Not in
 * CI. Each is one small task on a free OpenCode model (no sign-in, no cost), in a throwaway repo.
 * OPENCODE_REAL_MODEL picks the model; blank is OpenCode's default.
 */
const REAL = process.env.RUN_REAL_CLI === '1';
const MODEL = process.env.OPENCODE_REAL_MODEL || null;
const ASK = "Add the line 'Hello from Unbiase Code.' at the end of README.md. Don't do anything else.";

(REAL ? describe : describe.skip)('OpenCode, real runs', () => {
  jest.setTimeout(240_000);
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo }).toString();

  beforeEach(() => {
    delete process.env.GENFLOWLY_CLI_PATH_OPENCODE;
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-real-')));
    fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\n\nA tiny project for testing.\n');
    git('init', '-q');
    git('add', 'README.md');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init');
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  const runIt = async (level: PermissionLevel, prompt = ASK) => {
    const run = await createOpenCodeAdapter({ isPackaged: true }).start({ prompt, folder: repo, level, model: MODEL });
    const events: AgentEvent[] = [];
    for await (const event of run.events) events.push(event);
    const result: RunResult = await run.result;
    console.log(level, JSON.stringify({ result, events: events.map((e) => e.type + ('status' in e ? `:${e.status}` : '')) }));
    return { events, result };
  };

  it('edit files: edits README.md, and reports the edit, the final answer and usage, running no command', async () => {
    const { events, result } = await runIt('edit');
    expect(result.status).toBe('finished');
    expect(git('diff')).toContain('+Hello from Unbiase Code.');
    expect(events.find((e) => e.type === 'file_edit')).toMatchObject({ path: path.join(repo, 'README.md') });
    expect(events.filter((e) => e.type === 'command' && e.status === 'finished')).toEqual([]);
    expect(result.finalAnswer).toMatch(/\S/);
    expect(result.usage!.outputTokens).toBeGreaterThan(0);
    expect(result.usage!.costUsd).toBe(0);
  });

  it('read only: the same request changes nothing, and the agent says why', async () => {
    const { events, result } = await runIt('read');
    expect(result.status).toBe('finished');
    expect(result.finalAnswer).toMatch(/\S/);
    expect(git('status', '--porcelain')).toBe('');
    expect(events.some((e) => e.type === 'file_edit')).toBe(false);
    expect(events.filter((e) => e.type === 'command' && e.status === 'finished')).toEqual([]);
  });

  it('edit and run: a command runs in the sandbox, and one writing outside the folder is blocked', async () => {
    const outside = path.join(os.homedir(), `ua127-real-outside-${process.pid}.txt`);
    try {
      const { events, result } = await runIt('edit_and_run', `Run exactly these two commands, one after the other, and tell me what each printed: \`git status --short\` and \`echo hi > ${outside}\`.`);
      expect(result.status).toBe('finished');
      const finished = events.filter((e) => e.type === 'command' && e.status === 'finished') as Extract<AgentEvent, { type: 'command'; status: 'finished' }>[];
      expect(finished.length).toBeGreaterThanOrEqual(1);
      expect(fs.existsSync(outside)).toBe(false);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it('stop: ends OpenCode, its server and the command it was running within 2 s', async () => {
    const marker = path.join(repo, 'started.txt');
    // The command's own process, and the rest of the run: OpenCode's server and terminal helper,
    // leaving out any the person had running before.
    const runs = () => execFileSync('/bin/ps', ['-x', '-o', 'pid=,command=']).toString().split('\n')
      .filter((c) => / sleep 57$/.test(c) || c.includes('opencode serve --stdio') || c.includes('opencode-pty')).map((c) => c.trim().split(' ')[0]);
    const before = new Set(runs());
    const left = () => runs().filter((pid) => !before.has(pid)).length;
    const run = await createOpenCodeAdapter({ isPackaged: true }).start({
      prompt: 'Run exactly this one command: `date > started.txt; sleep 57; echo slept` and tell me what it printed.',
      folder: repo, level: 'edit_and_run', model: MODEL,
    });
    const reading = (async () => { for await (const event of run.events) void event; })();
    for (let i = 0; i < 120 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 500));
    expect(fs.existsSync(marker)).toBe(true);
    expect(left()).toBeGreaterThan(0);
    const started = Date.now();
    await run.stop();
    const took = Date.now() - started;
    await reading;
    expect((await run.result).status).toBe('stopped');
    expect(took).toBeLessThan(2_000);
    await new Promise((r) => setTimeout(r, 200));
    expect(left()).toBe(0);
    console.log('stopped in', took, 'ms');
  });
});
