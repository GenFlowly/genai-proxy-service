import crypto from 'crypto';
import type { CommandLine } from './types';

/** What stands in for a value that looks like a secret. */
export const HIDDEN = '<hidden>';

/** A name that says its value is a secret: a flag, a query parameter, a header or a variable. */
const SECRET_NAME = /(token|secret|passw|api[-_]?key|apikey|access[-_]?key|private[-_]?key|auth|credential|bearer|session|cookie|signature)/i;
/** `--flag=value`, `-f=value`, `NAME=value`. */
const ASSIGNMENT = /^(-{0,2}[A-Za-z0-9_.-]+)=(.*)$/s;
/** `Name: value`, as a header passed as an argument. */
const HEADER = /^([A-Za-z0-9-]+):\s*(.+)$/s;
const FLAG = /^-{1,2}[A-Za-z0-9_.-]+$/;
const WEB_SCHEMES = ['http:', 'https:', 'ws:', 'wss:'];

/**
 * A Mac-run server's command line with the values of secret-looking arguments hidden: `--token=…`,
 * the argument after `--api-key`, `Authorization: …`, `GITHUB_TOKEN=…`. Variable names are kept.
 */
export function commandLine(program: string, args: readonly string[]): CommandLine {
  const out: string[] = [];
  let hideNext = false;
  for (const arg of args) {
    if (hideNext) {
      hideNext = false;
      out.push(HIDDEN);
      continue;
    }
    const assignment = ASSIGNMENT.exec(arg);
    if (assignment && SECRET_NAME.test(assignment[1])) {
      out.push(`${assignment[1]}=${HIDDEN}`);
      continue;
    }
    const header = HEADER.exec(arg);
    if (header && SECRET_NAME.test(header[1])) {
      out.push(`${header[1]}: ${HIDDEN}`);
      continue;
    }
    if (FLAG.test(arg) && SECRET_NAME.test(arg)) hideNext = true;
    out.push(arg);
  }
  return { program, args: out };
}

/** A remote server's address with its user info and the values of secret-looking query parameters hidden. */
export function redactedAddress(address: string): string {
  let url: URL | null = null;
  try {
    url = new URL(address);
  } catch {
    // Not an address a server is reached at: shown as it is unless it may hold a secret.
  }
  if (!url || !WEB_SCHEMES.includes(url.protocol)) return address.includes('@') || /[?&][^=]*(token|key|secret)/i.test(address) ? HIDDEN : address;
  if (url.username || url.password) {
    url.username = '';
    url.password = '';
  }
  for (const name of [...url.searchParams.keys()]) if (SECRET_NAME.test(name)) url.searchParams.set(name, HIDDEN);
  return url.toString().split(encodeURIComponent(HIDDEN)).join(HIDDEN);
}

/** A folder's part of a connection id: short, stable, and not the path itself. */
export function folderKey(folder: string): string {
  return crypto.createHash('sha256').update(folder).digest('hex').slice(0, 12);
}
