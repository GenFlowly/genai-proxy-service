import fs from 'fs';
import os from 'os';
import path from 'path';
import { FAKE_CLI_PATH, fixturePath } from '../fake-cli/fakeCli';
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
  forbiddenFlags: string[];
  /** The version its version fixture reports. */
  version: string;
  /**
   * The arguments check() starts the CLI with, as the fake CLI matches them: for its version, and
   * for whether it's signed in (null: the CLI has no sign-in of its own, so it never reports one).
   * Claude Code's by default: --version and auth status.
   */
  checkArgs?: { version: string; signIn: string | null };
  /** The reason a run that exits non-zero gives in its failure (Claude Code's error_max_turns by default). */
  failedReason?: string;
  /**
   * The exit code the CLI reports, on its way out, for the command a Stop killed (Claude Code's 137
   * by default), or null when it prints nothing more once stopped.
   */
  stoppedCommandExit?: number | null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Every adapter passes the same suite against its CLI's recorded fixtures (UA-121, UA-126, UA-127). */
export function describeConformance(spec: ConformanceSpec): void {
  const checkArgs = spec.checkArgs ?? { version: '--version', signIn: 'auth status' };
  const failedReason = spec.failedReason ?? 'error_max_turns';
  const stoppedCommandExit = spec.stoppedCommandExit === undefined ? 137 : spec.stoppedCommandExit;
  const withSignIn = checkArgs.signIn !== null;
  describe(`${spec.agent}: adapter conformance`, () => {
    jest.setTimeout(30_000);
    let folder: string;
    const saved = { ...process.env };

    beforeEach(() => {
      folder = fs.mkdtempSync(path.join(os.tmpdir(), `${spec.agent}-`));
      fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n\nA tiny project for testing.\n');
      process.env[spec.cliPathEnv] = FAKE_CLI_PATH;
      delete process.env.FAKE_CLI_ANSWERS;
      delete process.env.FAKE_CLI_FIXTURE;
    });
    afterEach(() => {
      fs.rmSync(folder, { recursive: true, force: true });
      process.env = { ...saved };
    });

    const answers = (auth: string) => {
      process.env.FAKE_CLI_ANSWERS = JSON.stringify({
        [checkArgs.version]: fixturePath(spec.agent, 'version'),
        ...(checkArgs.signIn !== null && { [checkArgs.signIn]: fixturePath(spec.agent, auth) }),
      });
    };
    // The highest level the adapter runs: Edit files and run commands, unless it offers fewer.
    const top = (spec.make().levels ?? PERMISSION_LEVELS).at(-1)!;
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
      for (const kind of ['file_read', 'command:started', 'command:finished', 'message', 'usage', 'final']) expect(order).toContain(kind);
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
      expect(events.find((e) => e.type === 'command')).toMatchObject({ status: expect.stringMatching(/started|refused/) });
      expect(result.status).toBe('finished');
    });

    it('exit non-zero: a failed result with the exit status', async () => {
      const { events, result } = await replay('exit-nonzero');
      expect(result).toMatchObject({ status: 'failed', exitCode: 1, error: { code: 'CODING_AGENT_FAILED', params: { exitCode: '1', reason: failedReason } } });
      expect(events.find((e) => e.type === 'command' && e.status === 'finished')).toMatchObject({ exitCode: expect.any(Number) });
      expect(events.at(-1)).toMatchObject({ type: 'final', isError: true });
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
      const started = Date.now();
      const { events, result } = await replay('unknown-output');
      expect(result).toMatchObject({ status: 'failed', error: { code: 'CODING_AGENT_UNSUPPORTED_VERSION' } });
      expect(events.at(-1)).toMatchObject({ type: 'error', code: 'CODING_AGENT_UNSUPPORTED_VERSION' });
      expect(events.some((e) => e.type === 'final')).toBe(false);
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('stop: ends the CLI and the child it started within 2 s', async () => {
      const fixture = path.join(folder, 'tree.jsonl');
      fs.writeFileSync(fixture, [{ spawnChild: { pidFile: 'child.pid' } }, { sleepMs: 60_000 }].map((s) => JSON.stringify(s)).join('\n'));
      process.env.FAKE_CLI_FIXTURE = fixture;
      const run = await spec.make().start({ prompt: 'p', folder, level: 'read' });
      const iterator = run.events[Symbol.asyncIterator]();
      const pidFile = path.join(folder, 'child.pid');
      for (let i = 0; i < 50 && !fs.existsSync(pidFile); i++) await sleep(100);
      const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
      expect(childPid).toBeGreaterThan(0);
      const started = Date.now();
      await run.stop();
      for (let i = 0; i < 20 && alive(childPid); i++) await sleep(100);
      expect(alive(childPid)).toBe(false);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect((await run.result).status).toBe('stopped');
      await iterator.return?.();
    });

    it('stopped partway: what the CLI prints on the way out still arrives, and the run says stopped', async () => {
      process.env.FAKE_CLI_FIXTURE = fixturePath(spec.agent, 'stopped');
      const run = await spec.make().start({ prompt: 'p', folder, level: top });
      const events: AgentEvent[] = [];
      const reading = (async () => { for await (const e of run.events) events.push(e); })();
      await sleep(6_000);
      await run.stop();
      await reading;
      const result: RunResult = await run.result;
      expect(result.status).toBe('stopped');
      expect(events.some((e) => e.type === 'final')).toBe(false);
      if (stoppedCommandExit !== null) {
        expect(events.some((e) => e.type === 'command' && e.status === 'finished' && e.exitCode === stoppedCommandExit)).toBe(true);
      }
    });

    it.each(PERMISSION_LEVELS)('the %s level gives exactly the recorded flags, and never a skip-everything flag', (level) => {
      const args = spec.make().args({ prompt: 'p', folder: '/tmp', level });
      const flags = spec.levelFlags[level];
      const at = args.findIndex((_, i) => flags.every((flag, j) => args[i + j] === flag));
      expect(at).toBeGreaterThan(-1);
      for (const forbidden of spec.forbiddenFlags) expect(args.join(' ')).not.toContain(forbidden);
    });
  });
}
