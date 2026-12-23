import fs from 'fs';
import path from 'path';

const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
// Stops at a quote: the text is a JSON line, and the token must not take the fields after it with it.
const BEARER = /(Bearer\s+)[^\s"\\]+/gi;

/** The text with every token taken out: the ones we hold, anything after "Bearer", and JWTs. */
export function scrub(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join('[token]');
  return out.replace(BEARER, '$1[token]').replace(JWT, '[token]');
}

export type LogFields = Record<string, string | number | boolean | null | undefined>;

/**
 * The runner's local log, one JSON line per action, in the app's log folder. It records what the
 * runner did (connected, a job's id and state), never a token, a prompt or a file's contents; every
 * line is scrubbed of tokens anyway. It rolls over to runner.1.log past maxBytes.
 */
export class RunnerLog {
  constructor(
    private readonly file: string,
    private readonly secrets: () => readonly (string | null | undefined)[],
    private readonly maxBytes = 1_000_000,
    private readonly now: () => Date = () => new Date(),
  ) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  get folder(): string {
    return path.dirname(this.file);
  }

  write(event: string, fields: LogFields = {}): void {
    const line = scrub(JSON.stringify({ at: this.now().toISOString(), event, ...fields }), this.secrets()) + '\n';
    try {
      if (fs.existsSync(this.file) && fs.statSync(this.file).size + line.length > this.maxBytes) {
        fs.renameSync(this.file, this.file.replace(/\.log$/, '.1.log'));
      }
      fs.appendFileSync(this.file, line, { mode: 0o600 });
    } catch {
      // A log that can't be written mustn't stop the runner.
    }
  }
}
