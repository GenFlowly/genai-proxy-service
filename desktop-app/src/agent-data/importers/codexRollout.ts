import { unwrapCommand } from '../../adapters/codex/parser';
import type { ConversationRecord } from '../model';
import { titleFrom } from './types';

type Json = { [key: string]: unknown };

const EXCERPT = 2_000;
const SHELL_TOOLS = new Set(['shell', 'shell_command', 'exec_command', 'container.exec']);
/** Tools whose call carries nothing worth an event of its own; what they did arrives as items. */
const QUIET_TOOLS = new Set(['exec', 'update_plan', 'write_stdin', 'view_image']);
/** A message made of one XML-tagged block is Codex's own framing (environment, instructions), not the person's words. */
const INJECTED = /^<([a-z_]+)(?:\s[^>]*)?>[\s\S]*<\/\1>$/;

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const excerpt = (value: string): string => (value.length > EXCERPT ? `${value.slice(0, EXCERPT)}…` : value);

/** The command as the person would type it: Codex records argv, usually the login shell around the real command. */
function commandText(command: unknown): string {
  if (!Array.isArray(command)) return unwrapCommand(str(command));
  const argv = command.map(String);
  if (argv.length === 3 && /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh$/.test(argv[0]) && /^-l?c$/.test(argv[1])) return argv[2];
  return argv.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ');
}

/** The files an apply_patch patch touches, in order. */
export function patchPaths(patch: string): string[] {
  const paths: string[] = [];
  for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) paths.push(match[1].trim());
  return paths;
}

/** The text in a message's content items, whatever the vendor's name for the text item. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((item) => (item && typeof item === 'object' ? str((item as Json).text) : '')).join('');
}

/** A shell tool's output: the output and exit code, from the JSON Codex once wrote or the text it writes now. */
function shellOutput(raw: string, failed: boolean): { output: string; exitCode: number } {
  try {
    const parsed = JSON.parse(raw) as Json;
    if (parsed && typeof parsed === 'object' && typeof parsed.output === 'string') {
      const exitCode = (parsed.metadata as Json | undefined)?.exit_code;
      return { output: parsed.output, exitCode: typeof exitCode === 'number' ? exitCode : failed ? 1 : 0 };
    }
  } catch {
    // Plain text, as newer Codex writes it.
  }
  const exit = /^(?:Exit code|exit(?:ed)?):? (\d+)/im.exec(raw);
  const output = raw.replace(/^(?:Exit code|exit(?:ed)?):? \d+\n?/im, '').replace(/^Wall time:? [^\n]*\n?/im, '').replace(/^Output:\n/im, '');
  return { output, exitCode: exit ? Number(exit[1]) : failed ? 1 : 0 };
}

interface PendingCall {
  name: string;
  arguments: string;
  command?: string;
}

/**
 * Turns the lines of one Codex rollout (sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl) into
 * a conversation. Recorded on codex-cli 0.177.4: every line is {timestamp, type, payload}. The
 * words are `response_item` messages (user and assistant; developer ones are Codex's own framing).
 * What Codex did arrives as `event_msg` items (CommandExecution, FileChange, McpToolCall), which
 * newer Codex writes; older rollouts carry the same as `function_call` and `custom_tool_call`
 * response items with their outputs, which are read only while no item event has been seen, so a
 * rollout that has both never counts a call twice.
 */
export class CodexRollout {
  private readonly turns: ConversationRecord['turns'] = [];
  private readonly events: ConversationRecord['events'] = [];
  private readonly pending = new Map<string, PendingCall>();
  private readonly startedCommands = new Set<string>();
  private structured = false;
  private model: string | null = null;
  private startedAt: string | null = null;
  private endedAt: string | null = null;
  private cwd: string | null = null;
  private threadId: string | null = null;

  record(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    const line = value as Json;
    const payload = (line.payload && typeof line.payload === 'object' ? line.payload : {}) as Json;
    const at = typeof line.timestamp === 'string' ? line.timestamp : null;
    if (at) {
      this.startedAt ??= at;
      this.endedAt = at;
    }
    switch (line.type) {
      case 'session_meta':
        this.cwd ??= str(payload.cwd) || null;
        this.threadId ??= str(payload.id) || str(payload.session_id) || null;
        this.model ??= str(payload.model) || null;
        return;
      case 'turn_context':
        this.cwd ??= str(payload.cwd) || null;
        this.model ??= str(payload.model) || null;
        return;
      case 'token_usage_record':
        this.model ??= str(payload.model) || null;
        return;
      case 'response_item':
        this.responseItem(payload, at);
        return;
      case 'event_msg':
        this.eventMsg(payload, at);
        return;
      default:
        return;
    }
  }

  private responseItem(item: Json, at: string | null): void {
    switch (item.type) {
      case 'message':
        this.message(item, at);
        return;
      case 'function_call':
      case 'custom_tool_call':
        if (this.structured) return;
        this.call(item, at);
        return;
      case 'function_call_output':
      case 'custom_tool_call_output':
        if (this.structured) return;
        this.callOutput(item, at);
        return;
      case 'local_shell_call': {
        if (this.structured) return;
        const action = (item.action ?? {}) as Json;
        const id = str(item.call_id) || str(item.id);
        const command = commandText(action.command);
        this.pending.set(id, { name: 'shell', arguments: '', command });
        this.events.push({ at, event: { type: 'command', status: 'started', id, command } });
        return;
      }
      default:
        return;
    }
  }

  private message(item: Json, at: string | null): void {
    const role = item.role;
    if (role !== 'user' && role !== 'assistant') return;
    const text = contentText(item.content);
    const trimmed = text.trim();
    if (!trimmed) return;
    if (role === 'user' && INJECTED.test(trimmed)) return;
    this.turns.push({ role, text, at });
  }

  private call(item: Json, at: string | null): void {
    const name = str(item.name) || 'tool';
    const id = str(item.call_id) || str(item.id);
    const args = str(item.arguments) || str(item.input);
    if (name === 'apply_patch') {
      for (const file of patchPaths(args)) this.events.push({ at, event: { type: 'file_edit', path: file } });
      return;
    }
    if (QUIET_TOOLS.has(name)) return;
    if (SHELL_TOOLS.has(name)) {
      let parsed: Json = {};
      try {
        parsed = JSON.parse(args) as Json;
      } catch {
        // A command that isn't JSON is shown as written.
      }
      const command = commandText(parsed.command ?? parsed.cmd ?? args);
      this.pending.set(id, { name, arguments: args, command });
      this.events.push({ at, event: { type: 'command', status: 'started', id, command } });
      return;
    }
    this.pending.set(id, { name, arguments: args });
  }

  private callOutput(item: Json, at: string | null): void {
    const id = str(item.call_id);
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    const raw = typeof item.output === 'string' ? item.output : contentText(item.output);
    if (call.command !== undefined) {
      const { output, exitCode } = shellOutput(raw, false);
      this.events.push({ at, event: { type: 'command', status: 'finished', id, command: call.command, exitCode, output: excerpt(output) } });
      return;
    }
    const mcp = /^(?:mcp__)?(.+?)__(.+)$/.exec(call.name);
    if (mcp) {
      this.events.push({ at, event: { type: 'mcp_call', status: 'used', server: mcp[1], tool: `mcp__${mcp[1]}__${mcp[2]}`, arguments: excerpt(call.arguments), ...(raw && { text: excerpt(raw) }) } });
      return;
    }
    this.events.push({ at, event: { type: 'tool', status: 'used', tool: call.name, ...(call.arguments && { text: excerpt(call.arguments) }) } });
  }

  private eventMsg(payload: Json, at: string | null): void {
    if (payload.type !== 'item_started' && payload.type !== 'item_completed') return;
    const item = payload.item;
    if (!item || typeof item !== 'object') return;
    this.structured = true;
    const completed = payload.type === 'item_completed';
    const typed = item as Json;
    const id = str(typed.id);
    switch (typed.type) {
      case 'CommandExecution': {
        const command = commandText(typed.command);
        if (!this.startedCommands.has(id)) {
          this.startedCommands.add(id);
          this.events.push({ at, event: { type: 'command', status: 'started', id, command } });
        }
        if (!completed) return;
        const output = excerpt(str(typed.aggregated_output));
        if (typed.status === 'declined') {
          this.events.push({ at, event: { type: 'command', status: 'refused', id, command, text: output || 'Codex declined to run it.' } });
          return;
        }
        const exitCode = typeof typed.exit_code === 'number' ? typed.exit_code : typed.status === 'completed' ? 0 : 1;
        this.events.push({ at, event: { type: 'command', status: 'finished', id, command, exitCode, output } });
        return;
      }
      case 'FileChange': {
        if (!completed) return;
        const changes = typed.changes;
        const paths = Array.isArray(changes) ? changes.map((c) => str((c as Json).path)) : changes && typeof changes === 'object' ? Object.keys(changes) : [];
        if (typed.status !== 'completed') {
          this.events.push({ at, event: { type: 'tool', status: typed.status === 'declined' ? 'refused' : 'failed', tool: 'apply_patch', text: excerpt(paths.join(', ')) } });
          return;
        }
        for (const file of paths) this.events.push({ at, event: { type: 'file_edit', path: file } });
        return;
      }
      case 'McpToolCall': {
        if (!completed) return;
        const server = str(typed.server);
        const tool = str(typed.tool);
        const error = typed.error as Json | undefined;
        const result = ((typed.result as Json | undefined)?.content as Json[] | undefined) ?? [];
        const text = error && typeof error === 'object' ? str(error.message) : result.map((block) => str(block.text)).join('');
        const failed = typed.status !== 'completed';
        this.events.push({ at, event: { type: 'mcp_call', status: failed ? 'failed' : 'used', server, tool: `mcp__${server}__${tool}`, arguments: excerpt(JSON.stringify(typed.arguments ?? {})), ...(text && { text: excerpt(text) }) } });
        return;
      }
      case 'WebSearch':
        if (!completed) return;
        this.events.push({ at, event: { type: 'tool', status: 'used', tool: 'web_search', ...(str(typed.query) && { text: excerpt(str(typed.query)) }) } });
        return;
      default:
        return;
    }
  }

  get folder(): string | null {
    return this.cwd;
  }

  /** The thread id the rollout names itself, when its first line is there. */
  get id(): string | null {
    return this.threadId;
  }

  /** Whether anything was said: a rollout with no turns is bookkeeping only. */
  get empty(): boolean {
    return this.turns.length === 0 && this.events.length === 0;
  }

  toRecord(id: string, vendorId: string, folderId: string, rawPath: string | null, known: { title?: string | null; startedAt?: string | null; endedAt?: string | null; model?: string | null } = {}): ConversationRecord {
    const firstPrompt = this.turns.find((t) => t.role === 'user')?.text ?? '';
    return {
      conversation: {
        id,
        vendor: 'codex',
        vendorId,
        folderId,
        title: known.title?.trim() || titleFrom(firstPrompt, 'Untitled conversation'),
        startedAt: known.startedAt ?? this.startedAt,
        endedAt: known.endedAt ?? this.endedAt,
        model: known.model ?? this.model,
        rawPath,
      },
      turns: this.turns,
      events: this.events,
    };
  }
}
