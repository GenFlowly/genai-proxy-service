import type { AgentEvent } from '../../adapters/types';
import type { ConversationRecord } from '../model';
import { titleFrom } from './types';

type Block = { type?: string; [key: string]: unknown };
type Record_ = { [key: string]: unknown };

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read']);
const EXCERPT = 2_000;

interface ToolUse {
  name: string;
  input: Record<string, unknown>;
}

function excerpt(value: string): string {
  return value.length > EXCERPT ? `${value.slice(0, EXCERPT)}…` : value;
}

function str(input: Record<string, unknown>, key: string): string {
  return typeof input[key] === 'string' ? (input[key] as string) : '';
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((b) => (b && typeof b === 'object' && (b as Block).type === 'text' ? String((b as Block).text ?? '') : '')).join('');
  return '';
}

/** What Claude Code added to the person's words: reminders and attached results, not what they said. */
export function spokenText(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '')
    .replace(/<command-name>[\s\S]*?<\/command-name>/g, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, '')
    .replace(/<command-args>[\s\S]*?<\/command-args>/g, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '')
    .replace(/\[SYSTEM NOTIFICATION - NOT USER INPUT\][\s\S]*?(?=\n\n|$)/g, '')
    .replace(/<\/?pasted_content[^>]*>/g, '')
    .trim();
}

/**
 * Turns the records of one Claude Code transcript (projects/<slug>/<uuid>.jsonl) into a
 * conversation: the person's and the agent's words as turns, the tools as events, in order.
 * Only `user` and `assistant` records carry the conversation; the rest is Claude Code's bookkeeping.
 */
export class ClaudeTranscript {
  private readonly tools = new Map<string, ToolUse>();
  private readonly turns: ConversationRecord['turns'] = [];
  private readonly events: ConversationRecord['events'] = [];
  private title: string | null = null;
  private model: string | null = null;
  private startedAt: string | null = null;
  private endedAt: string | null = null;
  private cwd: string | null = null;

  record(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    const record = value as Record_;
    if (typeof record.cwd === 'string' && !this.cwd) this.cwd = record.cwd;
    const at = typeof record.timestamp === 'string' ? record.timestamp : null;
    if (at) {
      this.startedAt ??= at;
      this.endedAt = at;
    }
    if (record.type === 'ai-title' && typeof record.title === 'string' && record.title.trim()) {
      this.title = record.title.trim();
      return;
    }
    if (record.isSidechain === true) return;
    if (record.type === 'assistant') this.assistant(record, at);
    else if (record.type === 'user') this.user(record, at);
  }

  private assistant(record: Record_, at: string | null): void {
    const message = (record.message ?? {}) as Record_;
    if (typeof message.model === 'string' && !this.model) this.model = message.model;
    const content = message.content;
    if (typeof content === 'string') {
      if (content.trim()) this.turns.push({ role: 'assistant', text: content, at });
      return;
    }
    if (!Array.isArray(content)) return;
    for (const block of content as Block[]) {
      if (block.type === 'text') {
        const text = String(block.text ?? '');
        if (text.trim()) this.turns.push({ role: 'assistant', text, at });
      } else if (block.type === 'tool_use') {
        const use = { name: String(block.name ?? 'tool'), input: (block.input as Record<string, unknown>) ?? {} };
        this.tools.set(String(block.id), use);
        if (use.name === 'Bash') this.events.push({ at, event: { type: 'command', status: 'started', id: String(block.id), command: str(use.input, 'command') } });
      }
    }
  }

  private user(record: Record_, at: string | null): void {
    const message = (record.message ?? {}) as Record_;
    const content = message.content;
    if (typeof content === 'string') {
      const text = spokenText(content);
      if (text && record.isMeta !== true) this.turns.push({ role: 'user', text, at });
      return;
    }
    if (!Array.isArray(content)) return;
    const details = (record.toolUseResult ?? {}) as Record<string, unknown>;
    for (const block of content as Block[]) {
      if (block.type === 'text') {
        const text = spokenText(String(block.text ?? ''));
        if (text && record.isMeta !== true) this.turns.push({ role: 'user', text, at });
      } else if (block.type === 'tool_result') {
        const event = this.toolResult(block, details);
        if (event) this.events.push({ at, event });
      }
    }
  }

  private toolResult(block: Block, details: Record<string, unknown>): AgentEvent | null {
    const id = String(block.tool_use_id ?? '');
    const use = this.tools.get(id) ?? { name: 'tool', input: {} };
    const text = contentText(block.content);
    const failed = block.is_error === true;
    const refused = failed && /<tool_use_error>/.test(text);
    const reason = text.replace(/<\/?tool_use_error>/g, '').trim();
    const mcp = /^mcp__(.+?)__(.+)$/.exec(use.name);
    if (mcp) {
      const status = refused ? 'refused' : failed ? 'failed' : 'used';
      const result = status === 'used' ? text : reason;
      return { type: 'mcp_call', status, server: mcp[1], tool: use.name, arguments: excerpt(JSON.stringify(use.input)), ...(result && { text: excerpt(result) }) };
    }
    if (use.name === 'Bash') {
      const command = str(use.input, 'command');
      if (refused) return { type: 'command', status: 'refused', id, command, text: excerpt(reason) };
      const exit = failed ? /^Exit code (\d+)/.exec(text) : null;
      const output = failed ? text.replace(/^Exit code \d+\n?/, '') : [details.stdout, details.stderr].filter((v) => typeof v === 'string' && v).join('\n') || text;
      return { type: 'command', status: 'finished', id, command, exitCode: exit ? Number(exit[1]) : failed ? 1 : 0, output: excerpt(output) };
    }
    if (refused || failed) return { type: 'tool', status: refused ? 'refused' : 'failed', tool: use.name, text: excerpt(reason) };
    if (READ_TOOLS.has(use.name)) return { type: 'file_read', path: str(use.input, 'file_path') };
    if (EDIT_TOOLS.has(use.name)) return { type: 'file_edit', path: str(use.input, 'file_path') || str(use.input, 'notebook_path') };
    const about = str(use.input, 'pattern') || str(use.input, 'url') || str(use.input, 'query') || str(use.input, 'description') || str(use.input, 'prompt');
    return { type: 'tool', status: 'used', tool: use.name, ...(about && { text: excerpt(about) }) };
  }

  get folder(): string | null {
    return this.cwd;
  }

  /** Whether anything was said: a transcript with no turns is bookkeeping only. */
  get empty(): boolean {
    return this.turns.length === 0 && this.events.length === 0;
  }

  toRecord(id: string, vendorId: string, folderId: string, rawPath: string | null): ConversationRecord {
    const firstPrompt = this.turns.find((t) => t.role === 'user')?.text ?? '';
    return {
      conversation: {
        id,
        vendor: 'claude-code',
        vendorId,
        folderId,
        title: this.title ?? titleFrom(firstPrompt, 'Untitled conversation'),
        startedAt: this.startedAt,
        endedAt: this.endedAt,
        model: this.model,
        rawPath,
      },
      turns: this.turns,
      events: this.events,
    };
  }
}
