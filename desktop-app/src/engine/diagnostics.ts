import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { cleanText } from '../main/crashScrub';
import { exportedLine } from './engineLog';
import type { SearchCounter } from './search';

/** How much of each log the export carries: its last lines. */
export const LOG_TAIL_LINES = 5_000;

/** The export's file with the search counters, in the text form the cloud's metrics are read in. */
export const COUNTERS_FILE = 'search-counters.txt';

/** What a counter's line may hold (encoding_library/core/metrics.py): a metric of the search, a label of its list, a short word. */
const COUNTER_NAME = /^rag_[a-z_]{1,80}$/;
const COUNTER_LABELS = new Set(['host', 'vendor', 'model', 'kind', 'adapter', 'store', 'state', 'mode', 'policy', 'leg', 'code', 'operation']);
const COUNTER_LABEL_VALUE = /^[\w./-]{0,80}$/;

/** The counters as lines; one that is anything but a number under known names is left out. */
export function counterLines(counters: readonly SearchCounter[]): string[] {
  return counters.flatMap((counter) => {
    const labels = Object.entries(counter?.labels ?? {});
    const known = COUNTER_NAME.test(counter?.name) && typeof counter.value === 'number' && Number.isFinite(counter.value)
      && labels.every(([key, value]) => COUNTER_LABELS.has(key) && typeof value === 'string' && COUNTER_LABEL_VALUE.test(value));
    return known ? [`${counter.name}{${labels.map(([key, value]) => `${key}="${value}"`).join(',')}} ${counter.value}`] : [];
  });
}

export interface DiagnosticsInput {
  /** The zip to write, where the person chose. */
  file: string;
  /** What the app is: versions, the engine's state, the Mac. Values only, never a path or a URL. */
  facts: Record<string, string | number | boolean | null>;
  /** The logs folder: the app's and runner's log, the sidecar's, and their rolled-over copies. */
  logsDir: string;
  /** Every secret the app holds now (tokens, the engine token, vendor keys): taken out of everything written. */
  secrets: readonly (string | null | undefined)[];
  /** The engine's search counters since it started; none when it isn't running. */
  counters?: readonly SearchCounter[] | null;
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
 * Export diagnostics (I-9 rules 13 and 43, UA-627): a zip with the app's facts, the engine's search counters (UA-789:
 * numbers alone) and the tail of every log in the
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
    if (input.counters) fs.writeFileSync(path.join(folder, COUNTERS_FILE), `${cleanText(counterLines(input.counters).join('\n'), context)}\n`, { mode: 0o600 });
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
