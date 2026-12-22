import fs from 'fs';
import path from 'path';
import type { AgentEvent, RunResult } from '../adapters/types';
import type { ConversationRecord } from './model';
import type { AgentDataStore, WorkspaceRecord } from './store';
import { titleFrom } from './importers/types';

/** What a run's record needs to know about its job. */
export interface RunToRecord {
  jobId: string;
  agent: string;
  prompt: string;
  startedAt: Date;
  /** For a review pass (UA-404): the job it reviewed, and the title the record gets. */
  reviewOf?: string;
  title?: string;
}

/**
 * A run made by Unbiase Code, kept in the workspace record's history next to the imports: every
 * event appended to a JSONL file as it is sent to the server, and the run indexed as a conversation
 * when it ends. The same record the server holds, the Mac's own copy.
 */
export class RunRecorder {
  private readonly file: string;
  private readonly turns: ConversationRecord['turns'] = [];
  private readonly events: ConversationRecord['events'] = [];

  constructor(private readonly store: AgentDataStore, private readonly record: WorkspaceRecord, private readonly run: RunToRecord, private readonly now: () => Date = () => new Date()) {
    this.file = store.rawPath(record, 'unbiase' as never, `${run.jobId}.jsonl`);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({ type: 'run', jobId: run.jobId, agent: run.agent, prompt: run.prompt, at: run.startedAt.toISOString(), ...(run.reviewOf && { reviewOf: run.reviewOf }) }) + '\n', { mode: 0o600 });
    this.turns.push({ role: 'user', text: run.prompt, at: run.startedAt.toISOString() });
  }

  push(event: AgentEvent): void {
    const at = this.now().toISOString();
    fs.appendFileSync(this.file, JSON.stringify({ at, ...event }) + '\n');
    if (event.type === 'message') this.turns.push({ role: 'assistant', text: event.text, at });
    else if (event.type === 'final') {
      if (event.text.trim() && this.turns[this.turns.length - 1]?.text !== event.text) this.turns.push({ role: 'assistant', text: event.text, at });
    } else this.events.push({ at, event });
  }

  finish(result: RunResult): void {
    const at = this.now().toISOString();
    fs.appendFileSync(this.file, JSON.stringify({ type: 'result', at, status: result.status, exitCode: result.exitCode }) + '\n');
    this.store.index.upsertConversation({
      conversation: {
        id: `unbiase:${this.run.jobId}`,
        vendor: 'unbiase',
        vendorId: this.run.jobId,
        folderId: this.record.id,
        title: this.run.title ?? titleFrom(this.run.prompt, 'Coding run'),
        startedAt: this.run.startedAt.toISOString(),
        endedAt: at,
        model: this.run.agent,
        rawPath: this.file,
      },
      turns: this.turns,
      events: this.events,
    }, at);
    this.store.changed();
  }
}
