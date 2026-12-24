import fs from 'fs';
import path from 'path';
import { scrub } from '../runner/log';

/** How much of each log the file carries: its last lines. */
export const LOG_TAIL_LINES = 400;

export interface DiagnosticsInput {
  /** Where the file goes. */
  dir: string;
  /** What the app is: versions, the engine's state, the Mac. Values only, never a path or a URL. */
  facts: Record<string, string | number | boolean | null>;
  /** The logs whose tails go in: runner.log, engine.log. */
  logs: string[];
  /** Every secret the app holds now (tokens, the engine token, vendor keys): taken out of everything written. */
  secrets: readonly (string | null | undefined)[];
  now?: Date;
}

function tail(file: string, lines: number): string[] {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.split('\n').filter(Boolean).slice(-lines);
  } catch {
    return [];
  }
}

/**
 * Export diagnostics (I-9 rules 13 and 43): one text file with the app's facts and the tail of each
 * log, every line scrubbed again of the tokens and keys the app holds, though the logs never carry
 * one. The file's path, which the page is never told.
 */
export function writeDiagnostics(input: DiagnosticsInput): string {
  const now = input.now ?? new Date();
  fs.mkdirSync(input.dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const file = path.join(input.dir, `diagnostics-${stamp}.txt`);
  const parts = [`Unbiase Code diagnostics, ${now.toISOString()}`, ...Object.entries(input.facts).map(([key, value]) => `${key}: ${value === null ? '-' : String(value)}`)];
  for (const log of input.logs) parts.push('', `--- ${path.basename(log)} (last ${LOG_TAIL_LINES} lines) ---`, ...tail(log, LOG_TAIL_LINES));
  fs.writeFileSync(file, `${scrub(parts.join('\n'), input.secrets)}\n`, { mode: 0o600 });
  return file;
}
