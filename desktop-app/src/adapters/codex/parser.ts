import { answersGiven, isAskCall, questionsAsked } from '../askEvents';
import { AdapterErrorCode, AgentEvent, McpStdioServer, Usage } from '../types';

/** Output this adapter doesn't know: a newer Codex. The job fails rather than guess. */
export class UnsupportedOutput extends Error {}

/** Keeps a command's output to a size the run's record can hold; the audit record has the rest. */
export const OUTPUT_EXCERPT_CHARS = 2_000;

type Json = { [key: string]: unknown };

/** Item types that carry nothing for the run: the model's reasoning and its plan. */
const QUIET_ITEMS = new Set(['reasoning', 'todo_list']);

function excerpt(value: string): string {
  return value.length > OUTPUT_EXCERPT_CHARS ? `${value.slice(0, OUTPUT_EXCERPT_CHARS)}…` : value;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number => (typeof value === 'number' ? value : 0);

/**
 * The command as the person would type it: Codex reports each one wrapped in the login shell
 * (`/bin/zsh -lc 'git status'`, or in double quotes when the command has single quotes), which
 * only repeats itself in the thinking panel. Anything that isn't one quoted string stays as it is.
 */
export function unwrapCommand(command: string): string {
  const shell = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/.exec(command);
  if (!shell) return command;
  const [, quote, inner] = shell;
  if (quote === "'") {
    // Inside single quotes, a quote is only ever written '\'' .
    return inner.replace(/'\\''/g, '').includes("'") ? command : inner.replace(/'\\''/g, "'");
  }
  // Inside double quotes, only \" \\ \$ and \` are escapes; a bare " would end the string.
  if (/(^|[^\\])(\\\\)*"/.test(inner)) return command;
  return inner.replace(/\\(["\\$`])/g, '$1');
}

/** The text of an MCP tool's result or error. */
function resultText(item: Json): string {
  const error = item.error as Json | null | undefined;
  if (error && typeof error === 'object') return str(error.message);
  const content = ((item.result as Json | null | undefined)?.content as Json[] | undefined) ?? [];
  return content.map((block) => str(block.text)).join('');
}

/** What a failed turn's message means for the person. */
export function errorCode(message: string): AdapterErrorCode {
  if (/model .*(does not exist|not found|not supported)|model_not_found/i.test(message)) return 'CODING_AGENT_MODEL_UNKNOWN';
  if (/401 Unauthorized|invalid_api_key|not logged in|Incorrect API key/i.test(message)) return 'CODING_AGENT_CLI_SIGNED_OUT';
  return 'CODING_AGENT_FAILED';
}

/**
 * Turns Codex's JSON Lines output (`codex exec --json`) into our events, a line at a time.
 * Recorded on codex-cli 0.177.4 (UA-116): thread and turn events around items (agent messages,
 * commands, file changes, MCP tool calls), then the turn's usage or its failure. A line it doesn't
 * know throws UnsupportedOutput.
 */
export class CodexParser {
  /** Connectors' calls are recorded by our server (the MCP bridge), so they aren't reported again. */
  private readonly connectors: Set<string>;
  /** The job's other servers, the local ones and our own (its recall tools, UA-477): their calls are reported here. */
  private readonly locals: Set<string>;
  private readonly started = new Map<string, number>();

  constructor(servers: McpStdioServer[] = [], private readonly now: () => number = Date.now) {
    this.connectors = new Set(servers.filter((s) => s.kind === 'connector').map((s) => s.name));
    this.locals = new Set(servers.filter((s) => s.kind !== 'connector').map((s) => s.name));
  }

  finalAnswer?: string;
  usage?: Usage;
  /** A turn.completed or turn.failed was seen: Codex ended the turn itself. */
  sawResult = false;
  isError = false;
  error?: { code: AdapterErrorCode; text: string };

  line(raw: string): AgentEvent[] {
    if (!raw.trim()) return [];
    let event: Json;
    try {
      event = JSON.parse(raw);
    } catch {
      throw new UnsupportedOutput(`a line that isn't JSON: ${raw.slice(0, 80)}`);
    }
    switch (event.type) {
      case 'thread.started':
      case 'turn.started':
        return [];
      // Codex retries a dropped connection itself ("Reconnecting... 2/5"); a lasting failure ends the turn.
      case 'error':
        return [];
      case 'item.started':
        return this.itemStarted(event.item as Json);
      case 'item.updated':
        return [];
      case 'item.completed':
        return this.itemCompleted(event.item as Json);
      case 'turn.completed':
        return this.turnCompleted(event);
      case 'turn.failed':
        return this.turnFailed(event);
      default:
        throw new UnsupportedOutput(`an event of type ${JSON.stringify(event.type)}`);
    }
  }

  private itemStarted(item: Json | undefined): AgentEvent[] {
    if (!item || typeof item !== 'object') throw new UnsupportedOutput('an item.started without an item');
    this.started.set(str(item.id), this.now());
    if (item.type === 'command_execution') return [{ type: 'command', status: 'started', id: str(item.id), command: unwrapCommand(str(item.command)) }];
    if (item.type === 'mcp_tool_call' && isAskCall(str(item.server), str(item.tool))) {
      return [{ type: 'question', status: 'asked', text: questionsAsked(item.arguments as Json | undefined) }];
    }
    return [];
  }

  private itemCompleted(item: Json | undefined): AgentEvent[] {
    if (!item || typeof item !== 'object') throw new UnsupportedOutput('an item.completed without an item');
    const id = str(item.id);
    switch (item.type) {
      case 'agent_message': {
        const text = str(item.text);
        if (item.phase === 'final_answer' || item.phase === undefined) this.finalAnswer = text;
        return text.trim() ? [{ type: 'message', text }] : [];
      }
      case 'command_execution': {
        const command = unwrapCommand(str(item.command));
        const output = excerpt(str(item.aggregated_output));
        if (item.status === 'declined') return [{ type: 'command', status: 'refused', id, command, text: output || 'Codex declined to run it.' }];
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : item.status === 'completed' ? 0 : 1;
        return [{ type: 'command', status: 'finished', id, command, exitCode, output }];
      }
      case 'file_change': {
        const changes = (item.changes as Json[] | undefined) ?? [];
        if (item.status !== 'completed') {
          return [{ type: 'tool', status: item.status === 'declined' ? 'refused' : 'failed', tool: 'apply_patch', text: excerpt(changes.map((c) => str(c.path)).join(', ')) }];
        }
        return changes.map((change) => ({ type: 'file_edit', path: str(change.path) }));
      }
      case 'mcp_tool_call':
        return this.mcpCall(item);
      case 'web_search':
        return [{ type: 'tool', status: 'used', tool: 'web_search', ...(str(item.query) && { text: excerpt(str(item.query)) }) }];
      case 'error':
        // A notice that doesn't end the run, such as a model without local metadata.
        return [];
      default:
        if (typeof item.type === 'string' && QUIET_ITEMS.has(item.type)) return [];
        throw new UnsupportedOutput(`an item of type ${JSON.stringify(item.type)}`);
    }
  }

  private mcpCall(item: Json): AgentEvent[] {
    const server = str(item.server);
    const tool = str(item.tool);
    if (isAskCall(server, tool)) {
      return [{ type: 'question', status: 'answered', text: questionsAsked(item.arguments as Json | undefined), answer: excerpt(answersGiven(resultText(item))) }];
    }
    if (this.connectors.has(server)) return [];
    const failed = item.status !== 'completed';
    const text = resultText(item);
    if (!this.locals.has(server)) {
      // Codex's own tools that it offers as an MCP server (listing resources), not one of the job's.
      return [{ type: 'tool', status: failed ? 'failed' : 'used', tool: `${server}.${tool}`, ...(text && { text: excerpt(text) }) }];
    }
    const startedAt = this.started.get(str(item.id)) ?? this.now();
    return [{
      type: 'mcp_call', status: failed ? 'failed' : 'used', server, tool: `mcp__${server}__${tool}`,
      arguments: excerpt(JSON.stringify(item.arguments ?? {})), ...(text && { text: excerpt(text) }),
      durationMs: Math.max(0, this.now() - startedAt),
    }];
  }

  private turnCompleted(event: Json): AgentEvent[] {
    this.sawResult = true;
    const usage = (event.usage ?? {}) as Json;
    const cached = num(usage.cached_input_tokens);
    const written = num(usage.cache_write_input_tokens);
    // Codex counts cached and cache-written tokens inside input_tokens; ours are kept apart, as Claude Code reports them.
    this.usage = {
      inputTokens: Math.max(0, num(usage.input_tokens) - cached - written),
      outputTokens: num(usage.output_tokens),
      cacheReadTokens: cached,
      cacheWriteTokens: written,
    };
    const final = this.finalAnswer ?? '';
    this.finalAnswer = final;
    return [{ type: 'usage', ...this.usage }, { type: 'final', text: final, isError: false }];
  }

  private turnFailed(event: Json): AgentEvent[] {
    this.sawResult = true;
    this.isError = true;
    const message = str((event.error as Json | undefined)?.message) || 'Codex stopped with an error.';
    this.error = { code: errorCode(message), text: message };
    return [{ type: 'error', code: this.error.code, text: message }];
  }
}
