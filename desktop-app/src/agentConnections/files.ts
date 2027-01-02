import fs from 'fs';
import path from 'path';
import type { ReaderErrorCode } from './types';

/** The largest config file a reader opens; a bigger one is reported, not read. */
export const MAX_CONFIG_BYTES = 16 * 1024 * 1024;

/**
 * The agents' credential stores, by file name, wherever they are: Claude Code's `.credentials.json`,
 * Codex's `auth.json`, OpenCode's `auth.json`, `mcp-auth.json` and the background service's
 * `service.json` (its password). The readers never open one; the Keychain is never asked at all
 * (semgrep `agent-credential-store-read`).
 */
const NEVER_OPENED = new Set(['.credentials.json', 'credentials.json', 'auth.json', 'auth.json.lock', 'mcp-auth.json', 'service.json']);
const NEVER_OPENED_SUFFIXES = ['.keychain', '.keychain-db', '.pem', '.key', '.p12'];

export class NeverOpened extends Error {
  constructor() {
    super('Refused: a credential store is never opened.');
    this.name = 'NeverOpened';
  }
}

/** Whether a reader may open this file at all. */
export function mayOpen(file: string): boolean {
  const name = path.basename(file);
  if (NEVER_OPENED.has(name) || NEVER_OPENED_SUFFIXES.some((suffix) => name.endsWith(suffix))) return false;
  return !file.split(path.sep).includes('Keychains');
}

export type ConfigRead = { kind: 'missing' } | { kind: 'text'; text: string } | { kind: 'error'; code: ReaderErrorCode };

/**
 * A config file's text. Only a regular file is opened (a FIFO under the name would never end), only
 * up to `maxBytes`, and never a credential store.
 */
export function readConfig(file: string, maxBytes = MAX_CONFIG_BYTES): ConfigRead {
  if (!mayOpen(file)) throw new NeverOpened();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return { kind: 'missing' };
  }
  if (!stat.isFile()) return { kind: 'error', code: 'AGENT_CONNECTIONS_FILE_UNREADABLE' };
  if (stat.size > maxBytes) return { kind: 'error', code: 'AGENT_CONNECTIONS_FILE_TOO_LARGE' };
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.length > maxBytes ? { kind: 'error', code: 'AGENT_CONNECTIONS_FILE_TOO_LARGE' } : { kind: 'text', text };
  } catch {
    return { kind: 'error', code: 'AGENT_CONNECTIONS_FILE_UNREADABLE' };
  }
}

/** A JSON object from a config file: `missing`, the object, or why not. */
export function readJsonObject(file: string, parse: (text: string) => unknown = JSON.parse, maxBytes = MAX_CONFIG_BYTES):
  { kind: 'missing' } | { kind: 'object'; value: Record<string, unknown> } | { kind: 'error'; code: ReaderErrorCode } {
  const read = readConfig(file, maxBytes);
  if (read.kind !== 'text') return read;
  try {
    const value = parse(read.text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return { kind: 'object', value: value as Record<string, unknown> };
  } catch {
    // Reported below.
  }
  return { kind: 'error', code: 'AGENT_CONNECTIONS_FILE_UNREADABLE' };
}

export const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The keys of an object of variables or headers: their names, never their values. */
export function namesOf(value: unknown): string[] {
  return isObject(value) ? Object.keys(value) : [];
}

export const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
