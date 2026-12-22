import fs from 'fs';
import readline from 'readline';

export interface JsonlStats {
  /** Lines read, the dropped ones included. */
  lines: number;
  /** Lines that weren't JSON, or were over the size limit. */
  bad: number;
  /** The file ended mid-line; that line was dropped. */
  truncated: boolean;
}

export interface JsonlOptions {
  /** A line longer than this is counted as bad and skipped. */
  maxLineChars?: number;
}

const DEFAULT_MAX_LINE = 64 * 1024 * 1024;

/** Whether the file's last byte is a newline. A file still being written usually isn't. */
function endsWithNewline(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    if (size === 0) return true;
    const buffer = Buffer.alloc(1);
    fs.readSync(fd, buffer, 0, 1, size - 1);
    return buffer[0] === 0x0a;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Reads a JSON Lines file a line at a time, never the whole file. A final line with no newline
 * belongs to a writer still at work and is dropped; a line that isn't JSON is counted and skipped.
 */
export async function forEachJsonl(
  file: string,
  fn: (value: unknown, line: number) => void | Promise<void>,
  options: JsonlOptions = {},
): Promise<JsonlStats> {
  const maxLine = options.maxLineChars ?? DEFAULT_MAX_LINE;
  const truncated = !endsWithNewline(file);
  const stats: JsonlStats = { lines: 0, bad: 0, truncated };
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const pending: string[] = [];
  for await (const line of lines) {
    // With a truncated file, the current line is only handed on once the next one proves it was whole.
    if (truncated) {
      pending.push(line);
      if (pending.length < 2) continue;
    }
    const current = truncated ? pending.shift()! : line;
    stats.lines++;
    if (!current.trim()) continue;
    if (current.length > maxLine) {
      stats.bad++;
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(current);
    } catch {
      stats.bad++;
      continue;
    }
    await fn(value, stats.lines);
  }
  return stats;
}
