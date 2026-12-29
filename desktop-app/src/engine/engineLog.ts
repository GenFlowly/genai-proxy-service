import fs from 'fs';
import path from 'path';
import { LOG_VERSION, LogFields } from '../runner/log';
import { LOG_MARK } from './contract';

export const LEFT_OUT = '[left out]';

/**
 * A line the sidecar wrote, as engine.log keeps it: whole when the engine's log handler wrote it, and so without any
 * error's text. Of what a library printed past the log only that there was a line.
 */
export function engineOutput(stream: 'stdout' | 'stderr', line: string): LogFields {
  return { stream, line: stream === 'stderr' && line.startsWith(LOG_MARK) ? line.slice(LOG_MARK.length) : LEFT_OUT };
}

const TOKEN = /^[\w.:#-]{1,64}$/;
/** The fields an earlier version put an error's text or the engine's output in. */
const TEXTS = new Set(['message', 'reason', 'error', 'detail', 'line', 'code']);
const OWN_CODE = /^[A-Z]+(?:_[A-Z]+)+$/;
const ERRNO = /^E[A-Z0-9]{2,20}$/;

/** A line this version wrote, or rewrote. RunnerLog writes the fields in this order, and no text comes before them. */
const CURRENT = new RegExp(`^\\{"at":"[^"\\\\]{1,40}","v":${LOG_VERSION},`);

/** A log line without what can hold an error's text; null for one that can't be read. A line of this version has none. */
export function exportedLine(line: string): string | null {
  if (CURRENT.test(line)) return line;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!entry || typeof entry !== 'object') return null;
  const { at, event } = entry;
  const kept = Object.entries(entry).filter(([key]) => !['at', 'v', 'event'].includes(key)).map(([key, value]) => {
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) return [key, value];
    const told = typeof value === 'string' && (TEXTS.has(key) ? OWN_CODE.test(value) || (key === 'code' && ERRNO.test(value)) : TOKEN.test(value));
    return [key, told ? value : LEFT_OUT];
  });
  return JSON.stringify({ at: typeof at === 'string' && TOKEN.test(at) ? at : '-', v: LOG_VERSION, event: String(event), ...Object.fromEntries(kept) });
}

const LOGS = ['runner.log', 'runner.1.log', 'engine.log', 'engine.1.log'];

/**
 * Takes the error texts an earlier version wrote out of the logs on the disk. Before anything logs. Each file is
 * replaced in one step, so a stop in between leaves it as it was for the next start; one that can't be rewritten
 * stays, and the export cleans its lines.
 */
export function cleanEarlierLogs(logsDir: string): void {
  for (const name of LOGS) {
    const file = path.join(logsDir, name);
    const next = `${file}.next`;
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      if (lines.every((line) => CURRENT.test(line))) continue;
      const kept = lines.map(exportedLine).filter((line) => line !== null);
      fs.rmSync(next, { force: true });
      fs.writeFileSync(next, kept.map((line) => `${line}\n`).join(''), { mode: 0o600, flush: true });
      fs.renameSync(next, file);
    } catch {
      // No such log, or a folder that can't be written: logs never stop the app.
      try {
        fs.rmSync(next, { force: true });
      } catch {
        // The next start writes it anew.
      }
    }
  }
}
