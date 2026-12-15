import fs from 'fs';
import path from 'path';
import { fixturePath } from '../../../test/fake-cli/fakeCli';
import type { AgentEvent, McpStdioServer } from '../types';
import { codexArgs, mcpOverride } from './index';
import { CodexParser } from './parser';

const APP = '/Applications/Unbiase Code.app/Contents/MacOS/Unbiase Code';
const relay = (n: number, dir = '<run folder>'): Pick<McpStdioServer, 'command' | 'args' | 'env'> =>
  ({ command: APP, args: [`${dir}/relay.js`, `${dir}/s${n}.sock`], env: { ELECTRON_RUN_AS_NODE: '1' } });
const servers = (dir?: string): McpStdioServer[] => [
  { name: 'github', kind: 'connector', ...relay(1, dir) },
  { name: 'fake-local', kind: 'local', ...relay(2, dir) },
];
const GOLDEN = path.join(__dirname, '../../../test/adapters/golden/codex.mcp.toml');

describe("Codex: the job's MCP servers", () => {
  it("gives Codex the job's servers as one -c mcp_servers override, as the golden file has it", () => {
    const [flag, value] = mcpOverride(servers());
    expect(flag).toBe('-c');
    expect(`${value}\n`).toBe(fs.readFileSync(GOLDEN, 'utf8'));
  });

  it("lists only the job's servers, each with its tools allowed without asking, and no secret", () => {
    const args = codexArgs({ prompt: 'p', folder: '/tmp', level: 'read', mcp: { dir: '/run', servers: servers('/run') } });
    const overrides = args.filter((a) => a.startsWith('mcp_servers'));
    expect(overrides).toHaveLength(1);
    expect(overrides[0]).toContain('"github"={"command"=');
    expect(overrides[0]).toContain('"fake-local"={"command"=');
    expect(overrides[0].match(/"default_tools_approval_mode"="approve"/g)).toHaveLength(2);
    // The relays carry no secret: the host keeps the keys and the local servers' secrets.
    expect(overrides[0]).not.toMatch(/TOKEN|KEY|SECRET/i);
    // Codex's own list is never read: no user config at all.
    expect(args).toContain('--ignore-user-config');
  });

  it('with no servers, adds no MCP setup, and Codex still reads none of its own', () => {
    const args = codexArgs({ prompt: 'p', folder: '/tmp', level: 'edit', mcp: { dir: '/run', servers: [] } });
    expect(args.some((a) => a.startsWith('mcp_servers'))).toBe(false);
    expect(args).toContain('--ignore-user-config');
  });
});

describe('Codex: MCP calls in its output', () => {
  const item = (type: 'item.started' | 'item.completed', id: string, server: string, tool: string, rest: object = {}) =>
    JSON.stringify({ type, item: { id, type: 'mcp_tool_call', server, tool, arguments: { text: 'hi' }, result: null, error: null, status: 'in_progress', ...rest } });

  it("turns the recorded calls into events: the local server's as MCP calls, the connector's left to the bridge", () => {
    const parser = new CodexParser(servers());
    const events = fs.readFileSync(fixturePath('codex', 'mcp'), 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('//'))
      .map((l) => JSON.parse(l)).filter((s) => s.stdout !== undefined).flatMap((s) => parser.line(s.stdout));
    const calls = events.filter((e) => e.type === 'mcp_call') as Extract<AgentEvent, { type: 'mcp_call' }>[];
    expect(calls.map(({ durationMs, ...rest }) => (expect(durationMs).toBeGreaterThanOrEqual(0), rest))).toEqual([
      { type: 'mcp_call', status: 'used', server: 'fake-local', tool: 'mcp__fake-local__echo', arguments: '{"text":"hi from codex"}', text: 'hi from codex' },
      { type: 'mcp_call', status: 'failed', server: 'fake-local', tool: 'mcp__fake-local__fail', arguments: '{}', text: 'it failed' },
    ]);
    expect(events.some((e) => (e.type === 'mcp_call' || e.type === 'tool') && /search_code/.test(e.tool))).toBe(false);
  });

  it('times a call from its start to its end', () => {
    let now = 1_000;
    const parser = new CodexParser(servers(), () => now);
    expect(parser.line(item('item.started', 'i1', 'fake-local', 'echo'))).toEqual([]);
    now = 1_250;
    expect(parser.line(item('item.completed', 'i1', 'fake-local', 'echo', { status: 'completed', result: { content: [{ type: 'text', text: 'hi' }] } })))
      .toEqual([{ type: 'mcp_call', status: 'used', server: 'fake-local', tool: 'mcp__fake-local__echo', arguments: '{"text":"hi"}', text: 'hi', durationMs: 250 }]);
  });

  it("a call that errors says why; Codex's own resource tools are plain tool events", () => {
    const parser = new CodexParser(servers(), () => 0);
    expect(parser.line(item('item.completed', 'i2', 'fake-local', 'echo', { status: 'failed', error: { message: 'tool call timed out' } })))
      .toEqual([expect.objectContaining({ type: 'mcp_call', status: 'failed', text: 'tool call timed out' })]);
    expect(parser.line(item('item.completed', 'i3', 'codex', 'list_mcp_resources', { status: 'completed', result: { content: [{ type: 'text', text: '{"resources":[]}' }] } })))
      .toEqual([{ type: 'tool', status: 'used', tool: 'codex.list_mcp_resources', text: '{"resources":[]}' }]);
  });

  it('cuts a long result and long arguments to the excerpt size', () => {
    const parser = new CodexParser(servers(), () => 0);
    const [event] = parser.line(item('item.completed', 'i4', 'fake-local', 'echo', {
      arguments: { text: 'a'.repeat(5_000) }, status: 'completed', result: { content: [{ type: 'text', text: 'b'.repeat(5_000) }] },
    })) as Extract<AgentEvent, { type: 'mcp_call' }>[];
    expect(event.text?.length).toBe(2_001);
    expect(event.arguments.length).toBe(2_001);
  });
});
