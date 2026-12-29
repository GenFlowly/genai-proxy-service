import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { cleanText } from '../main/crashScrub';
import { exportedLine } from './engineLog';

/** How much of each log the export carries: its last lines. */
export const LOG_TAIL_LINES = 5_000;

export interface DiagnosticsInput {
  /** The zip to write, where the person chose. */
  file: string;
  /** What the app is: versions, the engine's state, the Mac. Values only, never a path or a URL. */
  facts: Record<string, string | number | boolean | null>;
  /** The logs folder: the app's and runner's log, the sidecar's, and their rolled-over copies. */
  logsDir: string;
  /** Every secret the app holds now (tokens, the engine token, vendor keys): taken out of everything written. */
  secrets: readonly (string | null | undefined)[];
  now?: Date;
  zip?: (folder: string, file: string) => Promise<void>;
}

function tail(file: string, lines: number): string {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

/** Zips a folder's files with macOS's ditto, as Finder's Compress does. */
async function dittoZip(folder: string, file: string): Promise<void> {
  await promisify(execFile)('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', folder, file]);
}

/**
 * Export diagnostics (I-9 rules 13 and 43, UA-627): a zip with the app's facts and the tail of every log in the
 * logs folder, without the error texts an earlier version wrote (exportedLine) and each line scrubbed again of the
 * tokens and keys the app holds and of any key shape, though the logs never carry one. Written to the file the person
 * chose; returns it.
 */
export async function exportDiagnostics(input: DiagnosticsInput): Promise<string> {
  const now = input.now ?? new Date();
  const context = { roots: [], home: os.homedir(), secrets: input.secrets, tags: {} };
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-diagnostics-'));
  try {
    const folder = path.join(staging, `Unbiase Code diagnostics ${now.toISOString().slice(0, 10)}`);
    fs.mkdirSync(folder, { mode: 0o700 });
    const facts = [`Unbiase Code diagnostics, ${now.toISOString()}`, ...Object.entries(input.facts).map(([key, value]) => `${key}: ${value === null ? '-' : String(value)}`)];
    fs.writeFileSync(path.join(folder, 'about.txt'), `${cleanText(facts.join('\n'), context)}\n`, { mode: 0o600 });
    const logs = fs.existsSync(input.logsDir) ? fs.readdirSync(input.logsDir).filter((name) => name.endsWith('.log')).sort() : [];
    for (const name of logs) {
      const exported = tail(path.join(input.logsDir, name), LOG_TAIL_LINES).split('\n').map(exportedLine).filter((line) => line !== null);
      fs.writeFileSync(path.join(folder, name), `${cleanText(exported.join('\n'), context)}\n`, { mode: 0o600 });
    }
    fs.mkdirSync(path.dirname(input.file), { recursive: true });
    fs.rmSync(input.file, { force: true });
    await (input.zip ?? dittoZip)(folder, input.file);
    fs.chmodSync(input.file, 0o600);
    return input.file;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** The name the save panel offers. */
export function diagnosticsFileName(now = new Date()): string {
  return `Unbiase Code diagnostics ${now.toISOString().slice(0, 10)}.zip`;
}
