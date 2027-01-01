import type { LogFields } from '../runner/log';
import type { ImportProgress, ImportSummary, Vendor } from './model';
import type { AgentHomes } from '../agentHomes';

/** What the main process sends an import worker. */
export type ToWorker =
  | { type: 'start'; vendor: Vendor; storeRoot: string; homes: AgentHomes }
  | { type: 'cancel' };

/** What an import worker sends back. */
export type FromWorker =
  | { type: 'progress'; progress: ImportProgress }
  | { type: 'log'; event: string; fields?: LogFields }
  | { type: 'done'; summary: ImportSummary }
  /** `error` is what the log says of it, as describeError has it. */
  | { type: 'failed'; message: string; error: string };

/** A message port as both Electron's utility process and Node's child process offer one. */
export interface WorkerPort {
  send(message: FromWorker): void;
  onMessage(listener: (message: ToWorker) => void): void;
}
