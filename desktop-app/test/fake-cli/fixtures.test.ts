import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FAKE_CLI_PATH, fixturePath, runFakeCli, SCENARIOS } from './fakeCli';

/** The Claude Code recordings (UA-116): each replays as the real run ended. */
const AGENT = 'claude-code';
const steps = (scenario: string) =>
  fs.readFileSync(fixturePath(AGENT, scenario), 'utf8').split('\n')
    .filter((l) => l.trim() && !l.startsWith('//')).map((l) => JSON.parse(l));
const events = (lines: string[]) => lines.flatMap((line) => {
  try {
    return [JSON.parse(line)];
  } catch {
    return [];
  }
});

// They replay at the speed they were recorded: the happy path takes about 6 s.
jest.setTimeout(20000);

describe('Claude Code fixtures', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixtures-'));
    fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n\nA tiny project for testing.\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('has one for every scenario, each saying where it came from', () => {
    for (const scenario of SCENARIOS) {
      const text = fs.readFileSync(fixturePath(AGENT, scenario), 'utf8');
      expect(text.startsWith('// ')).toBe(true);
    }
  });

  it.each([
    ['happy-path', 0], ['edit-files', 0], ['exit-nonzero', 1], ['not-signed-in', 1], ['unknown-model', 1], ['not-installed', 127],
  ])('%s replays and exits %i, as recorded', async (scenario, code) => {
    const run = await runFakeCli(fixturePath(AGENT, scenario), { cwd: dir });
    expect(run.code).toBe(code);
  });

  it('happy-path: edits README.md, runs a command, and ends with the answer, usage and cost', async () => {
    const run = await runFakeCli(fixturePath(AGENT, 'happy-path'), { cwd: dir });
    const all = events(run.stdout);
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toMatch(/Hello from the spike\.\n$/);
    expect(all[0]).toMatchObject({ type: 'system', subtype: 'init', model: 'claude-haiku-5-5', permissionMode: 'acceptEdits' });
    const toolUses = all.flatMap((e) => (e.type === 'assistant' ? e.message.content : [])).filter((b: { type: string }) => b.type === 'tool_use');
    expect(toolUses.map((b: { name: string }) => b.name)).toEqual(['Read', 'Bash']);
    const result = all.at(-1);
    expect(result).toMatchObject({ type: 'result', subtype: 'success', is_error: false });
    expect(result.total_cost_usd).toBeGreaterThan(0);
    expect(result.usage.output_tokens).toBeGreaterThan(0);
  });

  it('not-signed-in and unknown-model: an error the adapter can name, and no cost', async () => {
    for (const [scenario, error] of [['not-signed-in', 'authentication_failed'], ['unknown-model', 'model_not_found']]) {
      const all = events((await runFakeCli(fixturePath(AGENT, scenario), { cwd: dir })).stdout);
      expect(all.find((e) => e.type === 'assistant').error).toBe(error);
      expect(all.at(-1)).toMatchObject({ type: 'result', is_error: true, total_cost_usd: 0 });
    }
  });

  it('exit-nonzero: the failing command carries its exit code in its result', async () => {
    const all = events((await runFakeCli(fixturePath(AGENT, 'exit-nonzero'), { cwd: dir })).stdout);
    const result = all.flatMap((e) => (e.type === 'user' ? e.message.content : [])).find((b: { type: string }) => b.type === 'tool_result');
    expect(result.is_error).toBe(true);
    expect(result.content).toMatch(/^Exit code 128\n/);
    expect(all.at(-1)).toMatchObject({ subtype: 'error_max_turns', is_error: true });
  });

  it('unknown-output: has an event type no adapter knows and a line that is not JSON', async () => {
    const run = await runFakeCli(fixturePath(AGENT, 'unknown-output'), { cwd: dir });
    expect(run.stdout).toContain('Note: this line is not JSON');
    expect(events(run.stdout).some((e) => e.type === 'workspace_snapshot')).toBe(true);
    expect(run.code).toBe(0);
  });

  it('long-run: lasts about a minute, with progress while its command runs', () => {
    const all = steps('long-run');
    const ms = all.reduce((sum: number, step: { delayMs?: number }) => sum + (step.delayMs ?? 0), 0);
    expect(ms).toBeGreaterThan(55000);
    expect(all.some((s: { stdout?: string }) => s.stdout?.includes('"tool_progress"'))).toBe(true);
  });

  it('stopped: on SIGTERM it reports the killed command and exits 143, as Claude Code does', async () => {
    const child = spawn(process.execPath, [FAKE_CLI_PATH], {
      cwd: dir, env: { ...process.env, FAKE_CLI_FIXTURE: fixturePath(AGENT, 'stopped'), FAKE_CLI_SAY_ON_STOP: '1' },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    // Stopped once SIGTERM does what the recording says, not after a fixed time from the start.
    let err = '';
    await new Promise<void>((resolve) => child.stderr.on('data', (d) => {
      err += d;
      if (err.includes('{"onStop":true}')) resolve();
    }));
    child.kill('SIGTERM');
    const code = await new Promise((resolve) => child.on('close', resolve));
    expect(code).toBe(143);
    const lines = out.split('\n').filter(Boolean);
    expect(lines.at(-1)).toContain('Exit code 137');
    expect(events(lines).some((e) => e.type === 'result')).toBe(false);
  });
});
