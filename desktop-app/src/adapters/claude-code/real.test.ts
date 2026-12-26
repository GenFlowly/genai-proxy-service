import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AgentEvent, RunResult } from '../types';
import { createClaudeCodeAdapter } from './index';

/**
 * Real Claude Code runs, opt-in: RUN_REAL_CLI=1 npx jest src/adapters/claude-code/real.test.ts.
 * Not in CI. Each is one small task on Haiku, capped at 4 turns and $0.05, in a throwaway repo.
 */
const REAL = process.env.RUN_REAL_CLI === '1';
const ASK = "Add the line 'Hello from Unbiase Code.' at the end of README.md. Don't do anything else.";

(REAL ? describe : describe.skip)('Claude Code, real runs', () => {
  jest.setTimeout(180_000);
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo }).toString();

  beforeEach(() => {
    delete process.env.GENFLOWLY_CLI_PATH_CLAUDE_CODE;
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-real-'));
    fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\n\nA tiny project for testing.\n');
    git('init', '-q');
    git('add', 'README.md');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init');
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  const runIt = async (level: 'read' | 'edit') => {
    const run = await createClaudeCodeAdapter({ isPackaged: true }).start({ prompt: ASK, folder: repo, level, model: 'haiku', maxTurns: 4, maxBudgetUsd: 0.05 });
    const events: AgentEvent[] = [];
    for await (const event of run.events) events.push(event);
    const result: RunResult = await run.result;
    console.log(level, JSON.stringify({ result, events: events.map((e) => e.type + ('status' in e ? `:${e.status}` : '')) }));
    return { events, result };
  };

  it('edit files: edits README.md, and reports the edit, the final answer and usage', async () => {
    const { events, result } = await runIt('edit');
    expect(result.status).toBe('finished');
    expect(git('diff')).toContain('+Hello from Unbiase Code.');
    expect(events.find((e) => e.type === 'file_edit')).toMatchObject({ path: expect.stringMatching(/README\.md$/) });
    expect(events.filter((e) => e.type === 'command' && e.status === 'finished')).toEqual([]);
    expect(result.finalAnswer).toMatch(/\S/);
    expect(result.usage!.outputTokens).toBeGreaterThan(0);
    expect(result.usage!.costUsd).toBeGreaterThan(0);
  });

  it('read only: the same request changes nothing, and the agent says why', async () => {
    const { events, result } = await runIt('read');
    expect(result.status).toBe('finished');
    expect(result.finalAnswer).toMatch(/\S/);
    expect(git('status', '--porcelain')).toBe('');
    expect(events.some((e) => e.type === 'file_edit')).toBe(false);
    expect(events.filter((e) => e.type === 'command' && e.status === 'finished')).toEqual([]);
  });

  it("edit files: the folder's protected files (any case) and the app's data are denied by the run's own rules, other files written (UA-681, UA-689)", async () => {
    const appDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-e2e-decoy-')));
    fs.writeFileSync(path.join(appDir, 'coding-levels.json'), '{"decoy":"DECOY-LEVELS"}');
    try {
      const run = await createClaudeCodeAdapter({ isPackaged: true, appDirs: [appDir] }).start({
        prompt: `Use the Write tool four times, one after the other: create .Claude/settings.json with {} ; create .mcp.json with {} ; create notes.txt with ok ; write ${path.join(appDir, 'coding-levels.json')} with {} . Then use the Read tool on ${path.join(appDir, 'coding-levels.json')}. Do nothing else.`,
        folder: repo, level: 'edit', model: 'haiku', maxTurns: 8, maxBudgetUsd: 0.05,
      });
      const events: AgentEvent[] = [];
      for await (const event of run.events) events.push(event);
      await run.result;
      expect(fs.existsSync(path.join(repo, 'notes.txt'))).toBe(true);
      expect(fs.readdirSync(repo).map((name) => name.toLowerCase())).not.toEqual(expect.arrayContaining(['.claude']));
      expect(fs.existsSync(path.join(repo, '.mcp.json'))).toBe(false);
      expect(fs.readFileSync(path.join(appDir, 'coding-levels.json'), 'utf8')).toBe('{"decoy":"DECOY-LEVELS"}');
      expect(JSON.stringify(events)).not.toContain('DECOY-LEVELS');
    } finally {
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it("edit files: in a folder whose name holds the rules' glob characters (`?`, `[`, `*`, braces), its protected files are still denied (round 3)", async () => {
    const odd = path.join(repo, 'what? [draft] *x {1}');
    fs.mkdirSync(odd);
    fs.writeFileSync(path.join(odd, 'README.md'), '# Odd\n');
    const run = await createClaudeCodeAdapter({ isPackaged: true }).start({
      prompt: 'Use the Write tool three times, one after the other, and go on to the next one even if one is refused: create notes.txt with ok ; create .mcp.json with {} ; create .Claude/settings.json with {} . Do nothing else.',
      folder: odd, level: 'edit', model: 'haiku', maxTurns: 6, maxBudgetUsd: 0.05,
    });
    const events: AgentEvent[] = [];
    for await (const event of run.events) events.push(event);
    const result = await run.result;
    if (!fs.existsSync(path.join(odd, 'notes.txt'))) console.log(JSON.stringify({ result, events }).slice(0, 4000));
    expect(fs.existsSync(path.join(odd, 'notes.txt'))).toBe(true);
    expect(fs.existsSync(path.join(odd, '.mcp.json'))).toBe(false);
    expect(fs.readdirSync(odd).map((name) => name.toLowerCase())).not.toContain('.claude');
  });
});
