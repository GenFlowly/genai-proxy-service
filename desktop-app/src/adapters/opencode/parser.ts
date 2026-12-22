import { answersGiven, isAskCall, questionsAsked } from '../askEvents';
import path from 'path';
import { AdapterErrorCode, AgentEvent, McpStdioServer, Usage } from '../types';

/** Output this adapter doesn't know: a newer OpenCode. The job fails rather than guess. */
export class UnsupportedOutput extends Error {}

/** Keeps a command's output to a size the run's record can hold; the audit record has the rest. */
export const OUTPUT_EXCERPT_CHARS = 2_000;

/** OpenCode's tools that run a command. */
const SHELL_TOOLS = new Set(['shell', 'bash']);
/** Its tools that write files. */
const EDIT_TOOLS = new Set(['edit', 'write', 'patch', 'apply_patch', 'multiedit']);
/** Line types that carry nothing for the run: a retry after a provider error, background job waits. */
const IGNORED_TYPES = new Set(['step_start', 'reasoning', 'retry', 'background_wait']);
/** OpenCode's error types we name (the rest are CODING_AGENT_FAILED). */
const ERRORS: Record<string, AdapterErrorCode> = {
  'provider.no-route': 'CODING_AGENT_MODEL_UNKNOWN',
};
/** How OpenCode words a tool its permissions or policies refused. */
const REFUSAL = /blocked by .*policy|permission .*(denied|needs approval)|not allowed|user declined|rejected/i;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

function excerpt(value: string): string {
  return value.length > OUTPUT_EXCERPT_CHARS ? `${value.slice(0, OUTPUT_EXCERPT_CHARS)}…` : value;
}

/**
 * Turns OpenCode's JSON output (opencode run --format json) into our events, a line at a time.
 * Recorded on 2.5.1 (UA-116). Each line is one of step_start, text, tool_use, step_finish, error,
 * retry, reasoning or background_wait; anything else, or a line that isn't JSON, throws
 * UnsupportedOutput. A tool is printed once, when it has finished, so a command's start and end
 * come together. OpenCode prints no closing line: the answer is the last step's text, and usage is
 * every step's, added up (finish()).
 */
export class OpenCodeParser {
  /** Connectors' calls are recorded by our server (the MCP bridge), so they aren't reported again. */
  private readonly connectors: Set<string>;
  /** The job's MCP servers' names, longest first, to split `<server>_<tool>`. */
  private readonly servers: string[];
  private stepText: string[] = [];
  private lastText = '';
  private tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, steps: 0 };

  /** The run's last step ended with "stop": OpenCode was done, not cut off. */
  sawStop = false;
  error?: { code: AdapterErrorCode; type: string; text: string };

  constructor(private readonly folder: string, servers: McpStdioServer[] = []) {
    this.connectors = new Set(servers.filter((s) => s.kind === 'connector').map((s) => s.name));
    this.servers = servers.map((s) => s.name).sort((a, b) => b.length - a.length);
  }

  line(raw: string): AgentEvent[] {
    if (!raw.trim()) return [];
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      throw new UnsupportedOutput(`a line that isn't JSON: ${raw.slice(0, 80)}`);
    }
    if (!isObject(event)) throw new UnsupportedOutput(`a line that isn't an event: ${raw.slice(0, 80)}`);
    switch (event.type) {
      case 'text':
        return this.text(event);
      case 'tool_use':
        return this.tool(event);
      case 'step_finish':
        return this.stepFinish(event);
      case 'error':
        return this.failure(event);
      default:
        if (typeof event.type === 'string' && IGNORED_TYPES.has(event.type)) {
          if (event.type === 'step_start') this.stepText = [];
          return [];
        }
        throw new UnsupportedOutput(`an event of type ${JSON.stringify(event.type)}`);
    }
  }

  /** The final answer: what OpenCode said in its last step that said something. */
  get finalAnswer(): string {
    return this.lastText;
  }

  /** Every step's tokens, added up; undefined before the first step ended. */
  get usage(): Usage | undefined {
    if (!this.tokens.steps) return undefined;
    return {
      inputTokens: this.tokens.input,
      outputTokens: this.tokens.output,
      cacheReadTokens: this.tokens.cacheRead,
      cacheWriteTokens: this.tokens.cacheWrite,
      costUsd: this.tokens.cost,
    };
  }

  /** What OpenCode's run came to, once it has ended by itself: usage, then the answer. */
  finish(isError: boolean): AgentEvent[] {
    const usage = this.usage;
    return [...(usage ? [{ type: 'usage' as const, ...usage }] : []), { type: 'final', text: this.lastText, isError }];
  }

  private part(event: Json): Json {
    if (!isObject(event.part)) throw new UnsupportedOutput(`a ${String(event.type)} line without its part`);
    return event.part;
  }

  private text(event: Json): AgentEvent[] {
    const text = str(this.part(event).text);
    if (!text.trim()) return [];
    this.stepText.push(text);
    this.lastText = this.stepText.join('\n\n');
    return [{ type: 'message', text }];
  }

  private stepFinish(event: Json): AgentEvent[] {
    const part = this.part(event);
    const tokens = isObject(part.tokens) ? part.tokens : {};
    const cache = isObject(tokens.cache) ? tokens.cache : {};
    this.tokens.input += num(tokens.input);
    // Reasoning is billed as output.
    this.tokens.output += num(tokens.output) + num(tokens.reasoning);
    this.tokens.cacheRead += num(cache.read);
    this.tokens.cacheWrite += num(cache.write);
    this.tokens.cost += num(part.cost);
    this.tokens.steps++;
    this.sawStop = part.reason === 'stop';
    return [];
  }

  private failure(event: Json): AgentEvent[] {
    const error = isObject(event.error) ? event.error : {};
    const type = str(error.type) || 'unknown';
    const code = ERRORS[type] ?? 'CODING_AGENT_FAILED';
    this.error = { code, type, text: str(error.message) || type };
    return [{ type: 'error', code, text: this.error.text }];
  }

  private filePath(value: unknown): string {
    const file = str(value);
    return file && !path.isAbsolute(file) ? path.join(this.folder, file) : file;
  }

  private mcpServer(tool: string): string | undefined {
    return this.servers.find((server) => tool.startsWith(`${server}_`));
  }

  private tool(event: Json): AgentEvent[] {
    const part = this.part(event);
    const name = str(part.tool);
    const state = isObject(part.state) ? part.state : undefined;
    if (!name || !state) throw new UnsupportedOutput('a tool line without its tool or state');
    if (state.status !== 'completed' && state.status !== 'error') throw new UnsupportedOutput(`a tool state ${JSON.stringify(state.status)}`);
    const id = str(part.id) || str(part.partID);
    const input = isObject(state.input) ? state.input : {};
    const failed = state.status === 'error';
    const reason = str(state.error);
    const refused = failed && REFUSAL.test(reason);
    const output = str(state.output);
    const details = isObject(state.metadata) && isObject(state.metadata.metadata) ? state.metadata.metadata : {};
    const time = isObject(state.time) ? state.time : {};

    const server = this.mcpServer(name);
    if (server && isAskCall(server, name.slice(server.length + 1))) {
      const questions = questionsAsked(input);
      return [
        { type: 'question', status: 'asked', text: questions },
        { type: 'question', status: 'answered', text: questions, answer: excerpt(failed ? reason : answersGiven(output)) },
      ];
    }
    if (server) {
      if (this.connectors.has(server)) return [];
      const status = refused ? 'refused' : failed ? 'failed' : 'used';
      const text = failed ? reason : output;
      return [{
        type: 'mcp_call', status, server, tool: `mcp__${server}__${name.slice(server.length + 1)}`, arguments: excerpt(JSON.stringify(input)),
        ...(text && { text: excerpt(text) }), durationMs: Math.max(0, num(time.end) - num(time.start)),
      }];
    }
    if (SHELL_TOOLS.has(name)) {
      const command = str(input.command);
      if (refused) return [{ type: 'command', status: 'refused', id, command, text: excerpt(reason) }];
      const exitCode = typeof details.exit === 'number' ? details.exit : failed ? 1 : 0;
      return [
        { type: 'command', status: 'started', id, command },
        { type: 'command', status: 'finished', id, command, exitCode, output: excerpt(failed ? reason || output : output) },
      ];
    }
    if (failed) return [{ type: 'tool', status: refused ? 'refused' : 'failed', tool: name, ...(reason && { text: excerpt(reason) }) }];
    if (name === 'read') return [{ type: 'file_read', path: this.filePath(input.path ?? input.filePath ?? input.file_path) }];
    if (EDIT_TOOLS.has(name)) {
      const files = Array.isArray(details.files) ? details.files.filter(isObject).map((f) => str(f.file)).filter(Boolean) : [];
      const own = str(input.path ?? input.filePath ?? input.file_path);
      const paths = own ? [own] : files;
      return paths.map((file) => ({ type: 'file_edit' as const, path: this.filePath(file) }));
    }
    const about = str(input.pattern) || str(input.url) || str(input.query) || str(input.description) || str(input.path);
    return [{ type: 'tool', status: 'used', tool: name, ...(about && { text: excerpt(about) }) }];
  }
}
