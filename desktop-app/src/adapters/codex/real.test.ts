import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AgentEvent, PermissionLevel, RunResult } from '../types';
import { createCodexAdapter } from './index';

/**
 * Real Codex runs, opt-in: RUN_REAL_CLI=1 npx jest src/adapters/codex/real.test.ts. Not in CI.
 * Each is one small task on gpt-5.6-sol at low effort, in a throwaway repo.
 */
const REAL = process.env.RUN_REAL_CLI === '1';
const MODEL = 'gpt-5.6-sol low';
const ASK = "Add the line 'Hello from Unbiase Code.' at the end of README.md, then run git status. Don't do anything else.";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const running = (pattern: string) => execFileSync('ps', ['-axo', 'command=']).toString().split('\n').filter((l) => l.includes(pattern) && !l.includes('ps -axo'));

(REAL ? describe : describe.skip)('Codex, real runs', () => {
  jest.setTimeout(180_000);
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo }).toString();

  beforeEach(() => {
    delete process.env.GENFLOWLY_CLI_PATH_CODEX;
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-real-'));
    fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\n\nA tiny project for testing.\n');
    git('init', '-q');
    git('add', 'README.md');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init');
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  const runIt = async (level: PermissionLevel, prompt = ASK) => {
    const run = await createCodexAdapter({ isPackaged: true }).start({ prompt, folder: repo, level, model: MODEL });
    const events: AgentEvent[] = [];
    for await (const event of run.events) events.push(event);
    const result: RunResult = await run.result;
    console.log(level, JSON.stringify({ result, events: events.map((e) => e.type + ('status' in e ? `:${e.status}` : '')) }));
    return { events, result };
  };

  it('edit files: edits README.md, and reports the edit, the final answer and usage, with no command run', async () => {
    const { events, result } = await runIt('edit');
    expect(result.status).toBe('finished');
    expect(git('diff')).toContain('+Hello from Unbiase Code.');
    expect(events.find((e) => e.type === 'file_edit')).toMatchObject({ path: expect.stringMatching(/README\.md$/) });
    expect(events.filter((e) => e.type === 'command')).toEqual([]);
    expect(result.finalAnswer).toMatch(/\S/);
    expect(result.usage!.outputTokens).toBeGreaterThan(0);
  });

  it('read only: the same request changes nothing', async () => {
    const { events, result } = await runIt('read');
    expect(result.status).toBe('finished');
    expect(result.finalAnswer).toMatch(/\S/);
    expect(git('status', '--porcelain')).toBe('');
    expect(events.some((e) => e.type === 'file_edit')).toBe(false);
  });

  it('stop: ends Codex and the command it started within 2 s', async () => {
    const marker = `${Date.now() % 100000 + 40}`;
    const run = await createCodexAdapter({ isPackaged: true }).start({
      prompt: `Run exactly this command, which takes about a minute: sleep ${marker} && echo built. Then tell me what it printed.`,
      folder: repo, level: 'edit_and_run', model: MODEL,
    });
    const events: AgentEvent[] = [];
    const reading = (async () => { for await (const e of run.events) events.push(e); })();
    const commandStarted = () => events.some((e) => e.type === 'command' && e.status === 'started');
    for (let i = 0; i < 600 && (!commandStarted() || running(`sleep ${marker}`).length === 0); i++) await sleep(100);
    expect(running(`sleep ${marker}`).length).toBeGreaterThan(0);
    const started = Date.now();
    await run.stop();
    for (let i = 0; i < 20 && running(`sleep ${marker}`).length > 0; i++) await sleep(100);
    const took = Date.now() - started;
    await reading;
    console.log('stopped in', took, 'ms; left running:', running(`sleep ${marker}`));
    expect(running(`sleep ${marker}`)).toEqual([]);
    expect(took).toBeLessThan(2_000);
    expect((await run.result).status).toBe('stopped');
    expect(commandStarted()).toBe(true);
  });
});
