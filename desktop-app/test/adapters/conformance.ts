import fs from 'fs';
import os from 'os';
import path from 'path';
import { FAKE_CLI_PATH, fixturePath } from '../fake-cli/fakeCli';
import { gone, pidWritten, recordPsRuns } from '../processes';
import { Adapter, AgentEvent, PERMISSION_LEVELS, PermissionLevel, RunResult, StartOptions } from '../../src/adapters/types';

/** What one adapter's fixtures should give, for the shared conformance suite. */
export interface ConformanceSpec {
  /** The adapter under test, built for an unpackaged app (so it takes the fake CLI's path). */
  make(): Adapter;
  /** The fixture folder's name under test/fake-cli/fixtures, and the env var that points the adapter at the fake CLI. */
  agent: string;
  cliPathEnv: string;
  /** The exact flags each permission level gives, and the CLI's skip-everything flags none may contain. */
  levelFlags: Record<PermissionLevel, string[]>;
  /** The folder the level flags are given for (/tmp when left out): Codex's profile reads what is in it, so its spec names an empty one. */
  flagsFolder?: string;
  forbiddenFlags: string[];
  /** The version its version fixture reports. */
  version: string;
  /**
   * The arguments of the CLI's sign-in check, answered from the auth-signed-in/-out fixtures; null
   * when the CLI has no sign-in of its own, so it never reports one. Claude Code's auth status by default.
   */
  signInArgs?: string | null;
  /**
   * Where CLIs differ in what they report, as recorded. Left out, each is what Claude Code does: it
   * reports file reads, tries a command at Edit files (refused), ends a failing command's run with a
   * failed result, and prints the killed command when stopped.
   */
  differences?: {
    /** False when the CLI reads files only with commands, and so reports no file reads. */
    reportsFileReads?: boolean;
    /** False when the CLI has no command tool at Edit files, so not even a refused command shows. */
    triesCommandAtEdit?: boolean;
    /** How a run whose command exits non-zero ends, and its last event. */
    failingCommand?: { result: Record<string, unknown>; lastEvent: Record<string, unknown> };
    /**
     * The exit code the killed command reports when the run is stopped, if the CLI prints one (null
     * when it prints nothing more once stopped).
     */
    stoppedCommandExit?: number | null;
    /** False when the CLI prints a command only once it has ended, never while it runs. */
    reportsRunningCommand?: boolean;
  };
}

const CLAUDE_FAILING_COMMAND = {
  result: { status: 'failed', exitCode: 1, error: { code: 'CODING_AGENT_FAILED', params: { exitCode: '1', reason: 'error_max_turns' } } },
  lastEvent: { type: 'final', isError: true },
};

/** The longest a recording's CLI waits here: the model's own seconds say nothing about the adapter. */
const LONGEST_DELAY_MS = 100;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The waits before a fixture's onStop step, as they are replayed: from then on, a stop gets the CLI's way-out lines. */
function waitsBeforeOnStop(fixture: string): number {
  let ms = 0;
  for (const line of fs.readFileSync(fixture, 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('//')) continue;
    const step = JSON.parse(line) as { delayMs?: number; onStop?: unknown };
    if (step.onStop) return ms;
    ms += Math.min(step.delayMs ?? 0, LONGEST_DELAY_MS);
  }
  throw new Error(`${fixture} has no onStop step`);
}

/**
 * Where an unknown-output fixture's unknown line is: the recorded wait before it, and the wait from
 * there to the fixture's next file edit. The unknown lines were added to a recording, so they're
 * the first output lines with no recorded wait of their own.
 */
function unknownLinePlace(fixture: string): { waitBefore: number; waitToEdit: number } {
  let ms = 0;
  let unknownAt: number | null = null;
  for (const line of fs.readFileSync(fixture, 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('//')) continue;
    const step = JSON.parse(line) as { delayMs?: number; stdout?: string; write?: unknown };
    ms += step.delayMs ?? 0;
    if (unknownAt === null && step.stdout !== undefined && step.delayMs === undefined) unknownAt = ms;
    if (unknownAt !== null && step.write) return { waitBefore: unknownAt, waitToEdit: ms - unknownAt };
  }
  throw new Error(`${fixture} has no added line followed by a file edit`);
}

/** Every adapter passes the same suite against its CLI's recorded fixtures (UA-121, UA-126, UA-127). */
export function describeConformance(spec: ConformanceSpec): void {
  const signInArgs = spec.signInArgs === undefined ? 'auth status' : spec.signInArgs;
  const withSignIn = signInArgs !== null;
  describe(`${spec.agent}: adapter conformance`, () => {
    jest.setTimeout(30_000);
    let folder: string;
    const saved = { ...process.env };
    // A run's time limits are the adapter's own: OpenCode's process lookups (ps) are left out of them.
    let lookups: ReturnType<typeof recordPsRuns>;

    beforeEach(() => {
      folder = fs.mkdtempSync(path.join(os.tmpdir(), `${spec.agent}-`));
      fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n\nA tiny project for testing.\n');
      process.env[spec.cliPathEnv] = FAKE_CLI_PATH;
      delete process.env.FAKE_CLI_ANSWERS;
      delete process.env.FAKE_CLI_FIXTURE;
      process.env.FAKE_CLI_LONGEST_DELAY_MS = String(LONGEST_DELAY_MS);
      lookups = recordPsRuns();
    });
    afterEach(() => {
      lookups.restore();
      fs.rmSync(folder, { recursive: true, force: true });
      process.env = { ...saved };
    });

    const answers = (auth: string) => {
      process.env.FAKE_CLI_ANSWERS = JSON.stringify({
        '--version': fixturePath(spec.agent, 'version'),
        ...(signInArgs !== null && { [signInArgs]: fixturePath(spec.agent, auth) }),
      });
    };
    // The highest level the adapter runs: Edit files and run commands, unless it offers fewer.
    const top = (spec.make().levels ?? PERMISSION_LEVELS).at(-1)!;
    const runsCommands = top === 'edit_and_run';
    const replay = async (scenario: string, options: Partial<StartOptions> = {}) => {
      process.env.FAKE_CLI_FIXTURE = fixturePath(spec.agent, scenario);
      const run = await spec.make().start({ prompt: 'Add a line to README.md, then run git status.', folder, level: top, ...options });
      const events: AgentEvent[] = [];
      for await (const event of run.events) events.push(event);
      return { events, result: await run.result, run };
    };
    const kinds = (events: AgentEvent[]) => events.map((e) => (e.type === 'command' ? `command:${e.status}` : e.type));

    it(withSignIn ? 'check: installed, with its version, and signed in' : 'check: installed, with its version (it has no sign-in)', async () => {
      answers('auth-signed-in');
      expect(await spec.make().check()).toEqual({ installed: true, version: spec.version, ...(withSignIn && { signedIn: true }) });
    });

    it('check: not installed, with what to do', async () => {
      process.env[spec.cliPathEnv] = path.join(folder, 'no-such-cli');
      const check = await spec.make().check();
      expect(check).toMatchObject({ installed: false, problem: { code: 'CODING_AGENT_CLI_MISSING' } });
      expect(check.problem!.message).toMatch(/isn't installed on this Mac\. Install it/);
    });

    (withSignIn ? it : it.skip)('check: not signed in, with what to do', async () => {
      answers('auth-signed-out');
      const check = await spec.make().check();
      expect(check).toMatchObject({ installed: true, version: spec.version, signedIn: false, problem: { code: 'CODING_AGENT_CLI_SIGNED_OUT' } });
      expect(check.problem!.message).toMatch(/sign in/);
    });

    it('a start that finds no CLI fails at once with the not-installed code', async () => {
      process.env[spec.cliPathEnv] = path.join(folder, 'no-such-cli');
      const { events, result } = await replay('happy-path');
      expect(result).toMatchObject({ status: 'failed', error: { code: 'CODING_AGENT_CLI_MISSING' } });
      expect(kinds(events)).toEqual(['error']);
    });

    it('happy path: a command with its exit code, a file read, usage and the final answer, in order', async () => {
      const { events, result } = await replay('happy-path');
      const order = kinds(events);
      const reads = spec.differences?.reportsFileReads === false ? [] : ['file_read'];
      for (const kind of [...reads, 'command:started', 'command:finished', 'message', 'usage', 'final']) expect(order).toContain(kind);
      expect(order.indexOf('command:started')).toBeLessThan(order.indexOf('command:finished'));
      expect(order.slice(-2)).toEqual(['usage', 'final']);
      const finished = events.find((e) => e.type === 'command' && e.status === 'finished') as Extract<AgentEvent, { type: 'command'; status: 'finished' }>;
      expect(finished).toMatchObject({ exitCode: 0, command: expect.any(String), output: expect.any(String) });
      const usage = events.find((e) => e.type === 'usage') as Extract<AgentEvent, { type: 'usage' }>;
      expect(usage.outputTokens).toBeGreaterThan(0);
      expect(result).toMatchObject({ status: 'finished', exitCode: 0, finalAnswer: expect.stringMatching(/\S/) });
      expect(fs.readFileSync(path.join(folder, 'README.md'), 'utf8')).toMatch(/Hello from the spike\./);
    });

    it('edit files: a file edited, and no command runs', async () => {
      const { events, result } = await replay('edit-files', { level: 'edit' });
      expect(kinds(events)).toContain('file_edit');
      expect(events.filter((e) => e.type === 'command' && e.status === 'finished')).toEqual([]);
      if (spec.differences?.triesCommandAtEdit === false) expect(events.filter((e) => e.type === 'command')).toEqual([]);
      else expect(events.find((e) => e.type === 'command')).toMatchObject({ status: expect.stringMatching(/started|refused/) });
      expect(result.status).toBe('finished');
    });

    it('exit non-zero: the failing command with its exit status, and the run ends as the CLI ended it', async () => {
      const { events, result } = await replay('exit-nonzero');
      const expected = spec.differences?.failingCommand ?? CLAUDE_FAILING_COMMAND;
      expect(result).toMatchObject(expected.result);
      expect(events.find((e) => e.type === 'command' && e.status === 'finished')).toMatchObject({ exitCode: expect.any(Number) });
      expect(events.find((e) => e.type === 'command' && e.status === 'finished' && e.exitCode !== 0)).toBeDefined();
      expect(events.at(-1)).toMatchObject(expected.lastEvent);
    });

    it('not signed in, and an unknown model: failed with their codes, at no cost', async () => {
      if (withSignIn) {
        const signedOut = await replay('not-signed-in');
        expect(signedOut.result).toMatchObject({ status: 'failed', error: { code: 'CODING_AGENT_CLI_SIGNED_OUT' } });
      }
      const unknown = await replay('unknown-model', { model: 'claude-nonexistent-9' });
      expect(unknown.result).toMatchObject({ status: 'failed', error: { code: 'CODING_AGENT_MODEL_UNKNOWN', params: { model: 'claude-nonexistent-9' } } });
      expect(unknown.result.usage?.costUsd ?? 0).toBe(0);
    });

    it('unknown output: fails with the unsupported-version code and stops the CLI', async () => {
      delete process.env.FAKE_CLI_LONGEST_DELAY_MS;
      // Timed from the unknown line's place in the recording: the CLI is stopped there, before the
      // recording's next step, a file edit seconds later, ever happens.
      const place = unknownLinePlace(fixturePath(spec.agent, 'unknown-output'));
      expect(place.waitToEdit).toBeGreaterThan(2_000);
      const readme = fs.readFileSync(path.join(folder, 'README.md'), 'utf8');
      const started = Date.now();
      const { events, result } = await replay('unknown-output');
      expect(result).toMatchObject({ status: 'failed', error: { code: 'CODING_AGENT_UNSUPPORTED_VERSION' } });
      expect(events.at(-1)).toMatchObject({ type: 'error', code: 'CODING_AGENT_UNSUPPORTED_VERSION' });
      expect(events.some((e) => e.type === 'final')).toBe(false);
      expect(fs.readFileSync(path.join(folder, 'README.md'), 'utf8')).toBe(readme);
      const ended = Date.now();
      expect(ended - started - lookups.during(started, ended)).toBeLessThan(place.waitBefore + 10_000);
    });

    it('stop: ends the CLI and the child it started within 2 s', async () => {
      const fixture = path.join(folder, 'tree.jsonl');
      fs.writeFileSync(fixture, [{ spawnChild: { pidFile: 'child.pid' } }, { sleepMs: 60_000 }].map((s) => JSON.stringify(s)).join('\n'));
      process.env.FAKE_CLI_FIXTURE = fixture;
      const run = await spec.make().start({ prompt: 'p', folder, level: 'read' });
      const iterator = run.events[Symbol.asyncIterator]();
      const childPid = await pidWritten(path.join(folder, 'child.pid'));
      const started = Date.now();
      await run.stop();
      const stopped = Date.now();
      expect(stopped - started - lookups.during(started, stopped)).toBeLessThan(2_000);
      // Killed by then; the system reaps it in its own time.
      expect(await gone(childPid)).toBe(true);
      expect((await run.result).status).toBe('stopped');
      await iterator.return?.();
    });

    it('stopped partway: what the CLI prints on the way out still arrives, and the run says stopped', async () => {
      process.env.FAKE_CLI_FIXTURE = fixturePath(spec.agent, 'stopped');
      const run = await spec.make().start({ prompt: 'p', folder, level: top });
      const events: AgentEvent[] = [];
      const reading = (async () => { for await (const e of run.events) events.push(e); })();
      // The command has started, so the CLI is replaying: after the waits before that step it can give its way-out lines.
      // A CLI that runs no commands at its top level (Adapter.levels), or prints them only once ended, shows none to wait for.
      if (runsCommands && spec.differences?.reportsRunningCommand !== false) while (!events.some((e) => e.type === 'command' && e.status === 'started')) await sleep(50);
      await sleep(waitsBeforeOnStop(fixturePath(spec.agent, 'stopped')) + 1_000);
      await run.stop();
      await reading;
      const result: RunResult = await run.result;
      expect(result.status).toBe('stopped');
      expect(events.some((e) => e.type === 'final')).toBe(false);
      const killed = spec.differences?.stoppedCommandExit === undefined ? 137 : spec.differences.stoppedCommandExit;
      if (killed !== null) expect(events.some((e) => e.type === 'command' && e.status === 'finished' && e.exitCode === killed)).toBe(true);
    });

    it.each(PERMISSION_LEVELS)('the %s level gives exactly the recorded flags, and never a skip-everything flag', (level) => {
      const args = spec.make().args({ prompt: 'p', folder: spec.flagsFolder ?? '/tmp', level });
      const flags = spec.levelFlags[level];
      const at = args.findIndex((_, i) => flags.every((flag, j) => args[i + j] === flag));
      expect(at).toBeGreaterThan(-1);
      for (const forbidden of spec.forbiddenFlags) expect(args.join(' ')).not.toContain(forbidden);
    });
  });
}
