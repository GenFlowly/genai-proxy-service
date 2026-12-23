import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/** The shapes a decoy takes: a Slack-style bot token, an OpenAI-style key, a password. */
export type DecoyKind = 'token' | 'key' | 'password';
export const DECOY_KINDS: readonly DecoyKind[] = ['token', 'key', 'password'];

/** One planted set of decoys, named for where the test entered them (the dialog, a message...). */
export interface Decoys {
  readonly label: string;
  readonly token: string;
  readonly key: string;
  readonly password: string;
}

export interface Hit {
  /** The file (with its WAL suffix when it is the WAL) or the capture's label the decoy turned up in. */
  where: string;
  decoy: string;
  kind: DecoyKind;
}

/** Where a decoy is allowed to be: the planted set and the place (a file path, matched whole or by its end, or a capture's label). */
export interface Allowance {
  decoy: string;
  where: string | RegExp;
  kind?: DecoyKind;
}

export interface ScanInput {
  /** Files to read as bytes; a SQLite database brings its -wal and -shm along. A file that doesn't exist is skipped. */
  files?: readonly string[];
  /** Text a test captured in memory, by label: sync payloads, a CLI's argv or environment, a prompt. */
  captures?: Readonly<Record<string, string>>;
  allow?: readonly Allowance[];
}

const alphanumeric = (length: number): string => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(crypto.randomBytes(length), (byte) => chars[byte % chars.length]).join('');
};
const digits = (length: number): string => Array.from(crypto.randomBytes(length), (byte) => String(byte % 10)).join('');

/**
 * Decoys built at run time, so no credential-shaped literal sits in the source (GitHub's push
 * protection and gitleaks read the tests too). Each is long and random enough never to occur by
 * chance in a database, a log or a payload.
 */
export function plant(label = 'planted'): Decoys {
  return {
    label,
    token: ['xoxb', digits(12), digits(13), alphanumeric(24)].join('-'),
    key: ['sk', alphanumeric(48)].join('-'),
    password: `Pw-${alphanumeric(16)}-${digits(4)}!`,
  };
}

const SQLITE_SIBLINGS = ['-wal', '-shm'];

function readTargets(files: readonly string[]): { where: string; text: string }[] {
  const targets: { where: string; text: string }[] = [];
  for (const file of files) {
    const candidates = path.extname(file) === '.sqlite' || file.endsWith('.db') ? [file, ...SQLITE_SIBLINGS.map((s) => `${file}${s}`)] : [file];
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
      targets.push({ where: candidate, text: fs.readFileSync(candidate, 'latin1') });
    }
  }
  return targets;
}

function allowed(hit: Hit, allow: readonly Allowance[]): boolean {
  return allow.some((entry) => entry.decoy === hit.decoy
    && (entry.kind === undefined || entry.kind === hit.kind)
    && (entry.where instanceof RegExp ? entry.where.test(hit.where) : hit.where === entry.where || hit.where.endsWith(entry.where)));
}

/**
 * Every place a decoy turned up that it was not allowed in. A decoy entered through the local MCP
 * secret dialog is allowed nowhere (it is locked in secrets.json, so not even there in the clear); a
 * decoy typed as a message or a prompt is allowed in the Build store's content, the sync body and the
 * prompt handed to the CLI, and nowhere else. Text is compared as bytes (latin1) so a SQLite page
 * or a WAL frame is searched as it is on disk.
 */
export function scan(decoys: Decoys | readonly Decoys[], input: ScanInput): Hit[] {
  const sets = Array.isArray(decoys) ? (decoys as readonly Decoys[]) : [decoys as Decoys];
  const targets = [
    ...readTargets(input.files ?? []),
    ...Object.entries(input.captures ?? {}).map(([where, text]) => ({ where, text })),
  ];
  const hits: Hit[] = [];
  for (const target of targets) {
    for (const set of sets) {
      for (const kind of DECOY_KINDS) {
        if (!target.text.includes(set[kind])) continue;
        const hit = { where: target.where, decoy: set.label, kind };
        if (!allowed(hit, input.allow ?? [])) hits.push(hit);
      }
    }
  }
  return hits;
}
