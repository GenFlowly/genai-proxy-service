import fs from 'fs';
import path from 'path';

/** The fake sidecar's script, beside this file. */
export const FAKE_SIDECAR = path.join(__dirname, 'fake-sidecar.js');

/** What the fake reads from `<dataDir>/fake-engine.json` (see fake-sidecar.js). */
export interface FakeEngineKnobs {
  version?: string;
  startDelayMs?: number;
  notReadyMs?: number;
  crashAfterMs?: number;
  crashOnStart?: boolean;
  exitCode?: number;
  ignoreSigterm?: boolean;
  rssMb?: number;
  pendingRuns?: number;
  removalOpen?: boolean;
  says?: ['stdout' | 'stderr', string][];
}

/**
 * An engine folder whose `bin/python3.11` runs the fake sidecar with this Node, so the supervisor
 * starts it exactly as it starts the real one: `bin/python3.11 -m hosts.mac` in the folder.
 */
export function makeFakeEngine(dir: string, node = process.execPath): string {
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.copyFileSync(FAKE_SIDECAR, path.join(dir, 'fake-sidecar.js'));
  const wrapper = path.join(dir, 'bin', 'python3.11');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(node)} "$(dirname "$0")/../fake-sidecar.js" "$@"\n`, { mode: 0o755 });
  return dir;
}

export function setKnobs(dataDir: string, knobs: FakeEngineKnobs): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'fake-engine.json'), JSON.stringify(knobs));
}

export interface FakeStart {
  pid: number;
  argv: string[];
  cwd: string;
  env: string[];
  tokenLeaked: boolean;
  /** The launch line's crashReports. */
  crashReports?: boolean;
  /** The launch line's wokeFromSleep, false when absent. */
  wokeFromSleep?: boolean;
}

/** Every start the fake recorded in the data folder, oldest first. */
export function fakeStarts(dataDir: string): FakeStart[] {
  try {
    return fs.readFileSync(path.join(dataDir, 'fake-engine-starts.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as FakeStart);
  } catch {
    return [];
  }
}
