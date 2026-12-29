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

/** A number, or a name as errors are given one (ENOENT, MODEL_DOWNLOAD_FAILED, SQRLCodeSignatureErrorDomain); a key or an id isn't one. */
const ERROR_CODE = /^(?:-?\d{1,6}|[a-z]{2,24}(?:_[a-z]{1,24}){0,5}|[A-Z]{2,24}(?:_[A-Z]{1,24}){0,5}|(?:[A-Z]{1,5}[a-z]{2,20}){1,6})$/;
const FRAMES = 3;

/**
 * What a log line says of an error: its class, the codes it carries and where in our code it was made. Never its
 * text, which quotes what a tool, a server or the person said, and which people would send us with the diagnostics.
 */
export function describeError(error: unknown, causes = 2): string {
  if (!(error instanceof Error)) return typeof error;
  const { domain, code, kind, status, cause } = error as Error & Record<'domain' | 'code' | 'kind' | 'status', unknown>;
  const told = [domain, code, kind, status].filter((value) => (typeof value === 'string' || typeof value === 'number') && ERROR_CODE.test(String(value)));
  // Some of our errors have their code for a text (TOOL_CALL_DENIED); a single word may be someone's.
  if (!told.includes(error.message) && /^[A-Z]+(?:_[A-Z]+)+$/.test(error.message)) told.push(error.message);
  const stack = String(error.stack ?? '');
  const at = stack.indexOf(error.message);
  const frames = at < 0 ? [] : [...stack.slice(at + error.message.length).matchAll(/^\s+at (.+)$/gm)].slice(0, FRAMES).map((frame) => frame[1]);
  const from = cause instanceof Error && causes > 0 ? ` from ${describeError(cause, causes - 1)}` : '';
  return `${error.name}${told.length ? ` (${told.join(' ')})` : ''}${frames.length ? ` at ${frames.join(' < ')}` : ''}${from}`;
}

/** The lines written since no field of one holds an error's text; a line without it is an earlier version's. */
export const LOG_VERSION = 2;

/**
 * The runner's local log, one JSON line per action, in the app's log folder. It records what the
 * runner did (connected, a job's id and state), never a token, a prompt or a file's contents; an
 * error goes in as describeError has it, and every line is scrubbed of tokens anyway. It rolls over
 * to runner.1.log past maxBytes.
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
    const line = scrub(JSON.stringify({ at: this.now().toISOString(), v: LOG_VERSION, event, ...fields }), this.secrets()) + '\n';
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
