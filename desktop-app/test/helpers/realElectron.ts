import { spawnSync } from 'child_process';
import path from 'path';

/** For one run, Electron's own start included: on a Mac short of memory that alone can take over a minute. */
const ELECTRON_MS = 200_000;
/** What a test that starts one gives jest: more than that. */
export const ELECTRON_TEST_MS = 240_000;

/**
 * Runs Node with `args`, as `name`, and throws unless it ends with 0: a plain Error with the code, the signal and
 * what it wrote to stderr. Node's own for a timeout points to itself, and a jest worker can't send
 * such a one on: the suite then ends without saying which test failed, or why.
 */
export function runNode(name: string, args: string[], timeout: number): void {
  const { error, status, signal, stderr } = spawnSync(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout });
  if (!error && status === 0) return;
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? status;
  throw new Error(`${name} failed, code ${code}, signal ${signal}: ${stderr}`);
}

/** A script of this folder in a real Electron, with the file that says what it is to do. By the package's own launcher: jest maps `electron` itself to a stand-in. */
export function runElectron(script: string, spec: string): void {
  runNode(script, [path.join(__dirname, '../../node_modules/electron/cli.js'), path.join(__dirname, script), spec], ELECTRON_MS);
}
