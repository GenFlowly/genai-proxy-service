import { AdapterErrorCode, AgentEvent, McpStdioServer, Usage } from '../types';

/** Output this adapter doesn't know: a newer Claude Code. The job fails rather than guess. */
export class UnsupportedOutput extends Error {}

/** Keeps a command's output to a size the run's record can hold; the audit record has the rest. */
export const OUTPUT_EXCERPT_CHARS = 2_000;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** The CLI's question to the person (UA-480): its answer comes through the prompt tool. */
const ASK_TOOL = 'AskUserQuestion';
/** Top-level event types that carry nothing for the run: rate limits and progress ticks. */
const IGNORED_TYPES = new Set(['rate_limit_event', 'tool_progress']);
const ERRORS: Record<string, AdapterErrorCode> = {
  authentication_failed: 'CODING_AGENT_CLI_SIGNED_OUT',
  model_not_found: 'CODING_AGENT_MODEL_UNKNOWN',
};

interface ToolUse {
  name: string;
  input: Record<string, unknown>;
  startedAt: number;
}

/** An MCP tool's name, mcp__<server>__<tool>, in parts. */
function mcpParts(name: string): { server: string; tool: string } | null {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match ? { server: match[1], tool: match[2] } : null;
}

type Block = { type?: string; [key: string]: unknown };

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((b) => (b && typeof b === 'object' && 'text' in b ? String((b as Block).text) : '')).join('');
  return '';
}

function excerpt(value: string): string {
  return value.length > OUTPUT_EXCERPT_CHARS ? `${value.slice(0, OUTPUT_EXCERPT_CHARS)}…` : value;
}

/** The questions of an AskUserQuestion call, in one line. */
/** The answers alone, out of 'Your questions have been answered: "Q"="A", "Q2"="B". …'; the whole text when it reads differently. */
function answersOf(content: string): string {
  const answers = [...content.matchAll(/"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g)].map((m) => m[2]);
  return answers.length ? answers.join(', ') : content;
}

function questionsOf(input: Record<string, unknown>): string {
  const questions = Array.isArray(input.questions) ? (input.questions as Block[]) : [];
  return questions.map((q) => (typeof q?.question === 'string' ? q.question : '')).filter(Boolean).join(' · ');
}

function str(input: Record<string, unknown>, key: string): string {
  return typeof input[key] === 'string' ? (input[key] as string) : '';
}

/**
 * Turns Claude Code's stream-json output (claude -p --output-format stream-json --verbose) into
 * our events, a line at a time. Recorded on 2.1.309 (UA-116). A line it doesn't know throws
 * UnsupportedOutput; system notices of any kind are allowed, since they carry no work.
 */
export class ClaudeCodeParser {
  private readonly tools = new Map<string, ToolUse>();
  /** Connectors' calls are recorded by our server (the MCP bridge), so they aren't reported again. */
  private readonly connectors: Set<string>;

  constructor(servers: McpStdioServer[] = [], private readonly now: () => number = Date.now) {
    this.connectors = new Set(servers.filter((s) => s.kind === 'connector').map((s) => s.name));
  }

  version?: string;
  model?: string;
  /** The MCP servers Claude Code lists when it starts, with their status (connected, pending, failed…); set once the init event is in. */
  mcpServers?: { name: string; status: string }[];
  /** The MCP tools Claude Code loaded, by its names (`mcp__<server>__<tool>`); set once the init event is in. */
  mcpTools?: string[];
  finalAnswer?: string;
  isError = false;
  usage?: Usage;
  sawResult = false;
  /** How the run ended, as Claude Code says it: success, error_max_turns, error_max_budget_usd… */
  resultSubtype?: string;
  error?: { code: AdapterErrorCode; text: string };

  line(raw: string): AgentEvent[] {
    if (!raw.trim()) return [];
    let event: Block;
    try {
      event = JSON.parse(raw);
    } catch {
      throw new UnsupportedOutput(`a line that isn't JSON: ${raw.slice(0, 80)}`);
    }
    switch (event.type) {
      case 'system':
        if (event.subtype === 'init') {
          this.version = typeof event.claude_code_version === 'string' ? event.claude_code_version : undefined;
          this.model = typeof event.model === 'string' ? event.model : undefined;
          this.mcpServers = Array.isArray(event.mcp_servers)
            ? (event.mcp_servers as Block[]).filter((s) => typeof s?.name === 'string').map((s) => ({ name: String(s.name), status: typeof s.status === 'string' ? s.status : '' }))
            : [];
          this.mcpTools = Array.isArray(event.tools)
            ? (event.tools as unknown[]).filter((t): t is string => typeof t === 'string' && t.startsWith('mcp__') && t.length <= 200).slice(0, 2_000)
            : [];
        }
        return [];
      case 'assistant':
        return this.assistant(event);
      case 'user':
        return this.user(event);
      case 'result':
        return this.result(event);
      default:
        if (typeof event.type === 'string' && IGNORED_TYPES.has(event.type)) return [];
        throw new UnsupportedOutput(`an event of type ${JSON.stringify(event.type)}`);
    }
  }

  private assistant(event: Block): AgentEvent[] {
    const out: AgentEvent[] = [];
    if (typeof event.error === 'string') {
      const code = ERRORS[event.error] ?? 'CODING_AGENT_FAILED';
      const message = text((event.message as Block | undefined)?.content);
      this.error = { code, text: message || event.error };
      return [{ type: 'error', code, text: this.error.text }];
    }
    for (const block of ((event.message as Block | undefined)?.content as Block[] | undefined) ?? []) {
      if (block.type === 'text') {
        if (String(block.text ?? '').trim()) out.push({ type: 'message', text: String(block.text) });
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        continue;
      } else if (block.type === 'tool_use') {
        const use = { name: String(block.name), input: (block.input as Record<string, unknown>) ?? {}, startedAt: this.now() };
        this.tools.set(String(block.id), use);
        if (use.name === 'Bash') out.push({ type: 'command', status: 'started', id: String(block.id), command: str(use.input, 'command') });
        if (use.name === ASK_TOOL) out.push({ type: 'question', status: 'asked', text: questionsOf(use.input) });
      } else {
        throw new UnsupportedOutput(`a message part of type ${JSON.stringify(block.type)}`);
      }
    }
    return out;
  }

  private user(event: Block): AgentEvent[] {
    const out: AgentEvent[] = [];
    const details = (event.tool_use_result ?? {}) as Record<string, unknown>;
    for (const block of ((event.message as Block | undefined)?.content as Block[] | undefined) ?? []) {
      if (block.type === 'text') continue;
      if (block.type !== 'tool_result') throw new UnsupportedOutput(`a tool result part of type ${JSON.stringify(block.type)}`);
      const id = String(block.tool_use_id);
      const use = this.tools.get(id) ?? { name: 'unknown', input: {}, startedAt: this.now() };
      const content = text(block.content);
      const refused = block.is_error === true && /<tool_use_error>/.test(content);
      const reason = content.replace(/<\/?tool_use_error>/g, '').trim();
      const mcp = mcpParts(use.name);
      if (mcp) {
        if (this.connectors.has(mcp.server)) continue;
        const status = refused ? 'refused' : block.is_error === true ? 'failed' : 'used';
        const result = status === 'used' ? content : reason;
        out.push({
          type: 'mcp_call', status, server: mcp.server, tool: use.name, arguments: excerpt(JSON.stringify(use.input)),
          ...(result && { text: excerpt(result) }), durationMs: Math.max(0, this.now() - use.startedAt),
        });
      } else if (use.name === 'Bash') {
        const command = str(use.input, 'command');
        if (refused) {
          out.push({ type: 'command', status: 'refused', id, command, text: excerpt(reason) });
        } else {
          const exit = block.is_error === true ? /^Exit code (\d+)/.exec(content) : null;
          const output = block.is_error === true
            ? content.replace(/^Exit code \d+\n?/, '')
            : [details.stdout, details.stderr].filter((v) => typeof v === 'string' && v).join('\n') || content;
          out.push({ type: 'command', status: 'finished', id, command, exitCode: exit ? Number(exit[1]) : block.is_error === true ? 1 : 0, output: excerpt(output) });
        }
      } else if (refused || block.is_error === true) {
        out.push({ type: 'tool', status: refused ? 'refused' : 'failed', tool: use.name, text: excerpt(reason) });
      } else if (use.name === ASK_TOOL) {
        out.push({ type: 'question', status: 'answered', text: questionsOf(use.input), answer: excerpt(answersOf(content)) });
      } else if (use.name === 'Read') {
        out.push({ type: 'file_read', path: str(use.input, 'file_path') });
      } else if (EDIT_TOOLS.has(use.name)) {
        out.push({ type: 'file_edit', path: str(use.input, 'file_path') || str(use.input, 'notebook_path') });
      } else {
        const about = str(use.input, 'pattern') || str(use.input, 'url') || str(use.input, 'query') || str(use.input, 'description');
        out.push({ type: 'tool', status: 'used', tool: use.name, ...(about && { text: excerpt(about) }) });
      }
    }
    return out;
  }

  private result(event: Block): AgentEvent[] {
    this.sawResult = true;
    this.resultSubtype = typeof event.subtype === 'string' ? event.subtype : undefined;
    const usage = (event.usage ?? {}) as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === 'number' ? v : 0);
    this.usage = {
      inputTokens: num(usage.input_tokens),
      outputTokens: num(usage.output_tokens),
      cacheReadTokens: num(usage.cache_read_input_tokens),
      cacheWriteTokens: num(usage.cache_creation_input_tokens),
      ...(typeof event.total_cost_usd === 'number' && { costUsd: event.total_cost_usd }),
    };
    this.isError = event.is_error === true;
    this.finalAnswer = typeof event.result === 'string' ? event.result : '';
    return [{ type: 'usage', ...this.usage }, { type: 'final', text: this.finalAnswer, isError: this.isError }];
  }
}
