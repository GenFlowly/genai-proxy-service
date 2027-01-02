import { spawn } from 'child_process';
import path from 'path';

export const FAKE_CLI_PATH = path.join(__dirname, 'fake-cli.js');
export const FIXTURES_DIR = path.join(__dirname, 'fixtures');
/** The fake CLI's own variables, which an adapter must pass on for it to find its fixture (and record what it was given). */
export const FAKE_CLI_ENV = ['FAKE_CLI_FIXTURE', 'FAKE_CLI_ANSWERS', 'FAKE_CLI_RECORD_INPUT', 'FAKE_CLI_LONGEST_DELAY_MS', 'FAKE_CLI_AGENT_SERVERS', 'FAKE_CLI_POLICY'];

/** The fake CLI's scenarios. Each CLI's recordings live in fixtures/<agent>/<scenario>.jsonl. */
export const SCENARIOS = [
  'happy-path',
  'not-installed',
  'not-signed-in',
  'unknown-model',
  'unknown-output',
  'long-run',
  'exit-nonzero',
  'stopped',
  'edit-files',
] as const;
export type Scenario = (typeof SCENARIOS)[number];

export function fixturePath(agent: string, scenario: Scenario | string): string {
  return path.join(FIXTURES_DIR, agent, `${scenario}.jsonl`);
}

export interface FakeCliRun {
  stdout: string[];
  stderr: string[];
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** Runs the fake CLI to the end, for tests of the fake itself. */
export function runFakeCli(fixture: string, options: { cwd: string; args?: string[] }): Promise<FakeCliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FAKE_CLI_PATH, ...(options.args ?? [])], {
      cwd: options.cwd,
      env: { ...process.env, FAKE_CLI_FIXTURE: fixture },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code, signal) =>
      resolve({ stdout: out.split('\n').filter(Boolean), stderr: err.split('\n').filter(Boolean), code, signal }),
    );
  });
}
