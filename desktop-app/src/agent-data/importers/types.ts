import { describeError, LogFields } from '../../runner/log';
import type { Counts, ImportProgress, ImportSummary, SourceInfo, Vendor } from '../model';
import type { AgentHomes } from '../../agentHomes';
import type { AgentDataStore } from '../store';

/** What an importer gets to work with. */
export interface ImportContext {
  store: AgentDataStore;
  homes: AgentHomes;
  /** Where the import stands; every call is the whole state for this vendor. */
  progress(progress: Partial<ImportProgress>): void;
  /** True once the person cancelled: the importer stops at the next file. */
  cancelled(): boolean;
  log(event: string, fields?: LogFields): void;
  now(): Date;
}

/** One vendor's importer. */
export interface Importer {
  vendor: Vendor;
  /** What this vendor keeps on the Mac, counted cheaply, before any import. */
  detect(homes: AgentHomes): Promise<SourceInfo>;
  run(context: ImportContext): Promise<ImportSummary>;
}

/** Keeps an import's counts and errors as it goes. */
export class ImportTally {
  readonly counts: Counts = { conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 0 };
  skipped = 0;
  readonly errors: { path: string; code: string }[] = [];
  bytes = 0;
  done = 0;
  total = 0;

  constructor(readonly vendor: Vendor, private readonly context: ImportContext, readonly startedAt = context.now().toISOString()) {}

  error(file: string, error: unknown): void {
    const code = error instanceof Error ? (error.name === 'Error' ? error.message.split(':')[0] : error.name) : String(error);
    this.errors.push({ path: file, code: code.slice(0, 80) });
    this.context.log('import error', { vendor: this.vendor, path: file, error: describeError(error) });
  }

  report(phase: string): void {
    this.context.progress({ vendor: this.vendor, phase, done: this.done, total: this.total, bytes: this.bytes });
  }

  summary(cancelled = false): ImportSummary {
    return { vendor: this.vendor, startedAt: this.startedAt, finishedAt: this.context.now().toISOString(), counts: this.counts, skipped: this.skipped, errors: this.errors, cancelled };
  }
}

/** A conversation's title from its first prompt: the first line, trimmed to fit. */
export function titleFrom(text: string, fallback: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (!line) return fallback;
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}
