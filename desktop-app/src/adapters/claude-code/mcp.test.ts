import fs from 'fs';
import os from 'os';
import path from 'path';
import { FAKE_CLI_PATH, fixturePath } from '../../../test/fake-cli/fakeCli';
import type { AgentEvent, McpStdioServer } from '../types';
import { createClaudeCodeAdapter, LEVEL_FLAGS, MCP_CONFIG_FILE, mcpConfig } from './index';
import { ClaudeCodeParser } from './parser';

const APP = '/Applications/Unbiase Code.app/Contents/MacOS/Unbiase Code';
const relay = (n: number, dir = '<run folder>'): Pick<McpStdioServer, 'command' | 'args' | 'env'> =>
  ({ command: APP, args: [`${dir}/relay.js`, `${dir}/s${n}.sock`], env: { ELECTRON_RUN_AS_NODE: '1' } });
const servers = (dir?: string): McpStdioServer[] => [
  { name: 'github', kind: 'connector', ...relay(1, dir) },
  { name: 'fake-local', kind: 'local', ...relay(2, dir) },
];
const GOLDEN = path.join(__dirname, '../../../test/adapters/golden/claude-code.mcp.json');

describe('Claude Code: the job\'s MCP servers', () => {
  const adapter = createClaudeCodeAdapter({ isPackaged: true });

  it('writes the MCP setup in Claude Code\'s --mcp-config format, as the golden file has it', () => {
    expect(mcpConfig(servers())).toEqual(JSON.parse(fs.readFileSync(GOLDEN, 'utf8')));
  });

  it('points Claude Code at the setup, keeps its own MCP list off, and lets the servers\' tools run without asking', () => {
    const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit_and_run', mcp: { dir: '/run', servers: servers('/run') } });
    expect(args).toContain('--strict-mcp-config');
    expect(args.slice(args.indexOf('--mcp-config'), args.indexOf('--mcp-config') + 2)).toEqual(['--mcp-config', `/run/${MCP_CONFIG_FILE}`]);
    expect(args.slice(args.indexOf('--allowedTools'), args.indexOf('--allowedTools') + 2)).toEqual(['--allowedTools', 'Bash,mcp__github,mcp__fake-local']);
    const read = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', mcp: { dir: '/run', servers: servers('/run') } });
    expect(read.slice(read.indexOf('--allowedTools'), read.indexOf('--allowedTools') + 2)).toEqual(['--allowedTools', 'mcp__github,mcp__fake-local']);
    expect(read).toEqual(expect.arrayContaining(LEVEL_FLAGS.read));
  });

  it('with no servers, adds no setup and no MCP tools, and its own list stays off', () => {
    const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit', mcp: { dir: '/run', servers: [] } });
    expect(args).not.toContain('--mcp-config');
    expect(args).not.toContain('--allowedTools');
    expect(args).toContain('--strict-mcp-config');
  });

  // It replays 6 s of recorded output: the 30 s the conformance tests give their replays, for a busy Mac.
  it('writes the setup into the run\'s folder when it starts, and nothing else', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-run-'));
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-'));
    const saved = { ...process.env };
    process.env.GENFLOWLY_CLI_PATH_CLAUDE_CODE = FAKE_CLI_PATH;
    process.env.FAKE_CLI_FIXTURE = fixturePath('claude-code', 'happy-path');
    try {
      const run = await createClaudeCodeAdapter({ isPackaged: false, passEnv: ['FAKE_CLI_FIXTURE'] })
        .start({ prompt: 'p', folder, level: 'read', mcp: { dir, servers: servers(dir) } });
      expect(JSON.parse(fs.readFileSync(path.join(dir, MCP_CONFIG_FILE), 'utf8'))).toEqual(mcpConfig(servers(dir)));
      expect((fs.statSync(path.join(dir, MCP_CONFIG_FILE)).mode & 0o777).toString(8)).toBe('600');
      for await (const event of run.events) void event;
      await run.result;
      expect(fs.readdirSync(dir)).toEqual([MCP_CONFIG_FILE]);
    } finally {
      process.env = saved;
    }
  }, 30_000);
});

describe('Claude Code: MCP calls in its output', () => {
  const use = (id: string, name: string, input: object) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id: string, content: unknown, isError = false) =>
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError && { is_error: true }) }] } });

  it("turns a local server's call into an MCP call event, with its arguments, result and time", () => {
    let now = 1_000;
    const parser = new ClaudeCodeParser(servers(), () => now);
    expect(parser.line(use('t1', 'mcp__fake-local__echo', { text: 'hi' }))).toEqual([]);
    now = 1_250;
    const events: AgentEvent[] = parser.line(result('t1', [{ type: 'text', text: 'hi' }]));
    expect(events).toEqual([{ type: 'mcp_call', status: 'used', server: 'fake-local', tool: 'mcp__fake-local__echo', arguments: '{"text":"hi"}', text: 'hi', durationMs: 250 }]);
  });

  it('a failed call says why; a refused one is marked refused', () => {
    const parser = new ClaudeCodeParser(servers(), () => 0);
    parser.line(use('t1', 'mcp__fake-local__fail', {}));
    parser.line(use('t2', 'mcp__fake-local__echo', {}));
    expect(parser.line(result('t1', 'it failed', true))).toEqual([expect.objectContaining({ type: 'mcp_call', status: 'failed', text: 'it failed' })]);
    expect(parser.line(result('t2', '<tool_use_error>Permission to use mcp__fake-local__echo has been denied.</tool_use_error>', true)))
      .toEqual([expect.objectContaining({ status: 'refused', text: 'Permission to use mcp__fake-local__echo has been denied.' })]);
  });

  it("leaves a connector's calls out: our server records them through the bridge", () => {
    const parser = new ClaudeCodeParser(servers());
    parser.line(use('t1', 'mcp__github__search_code', { q: 'x' }));
    expect(parser.line(result('t1', [{ type: 'text', text: '3 results' }]))).toEqual([]);
  });

  it("our server's recall calls (UA-477) are MCP call events on the unbiase server, their result excerpted", () => {
    const parser = new ClaudeCodeParser([...servers(), { name: 'unbiase', kind: 'app', ...relay(0) }], () => 0);
    parser.line(use('t1', 'mcp__unbiase__search_memory', { query: 'draft' }));
    const [event] = parser.line(result('t1', `3 hits in past work in this folder for "draft". ${'x'.repeat(5_000)}`)) as Extract<AgentEvent, { type: 'mcp_call' }>[];
    expect(event).toMatchObject({ type: 'mcp_call', status: 'used', server: 'unbiase', tool: 'mcp__unbiase__search_memory', arguments: '{"query":"draft"}' });
    expect(event.text?.length).toBe(2_001);
    expect(event.text?.startsWith('3 hits in past work')).toBe(true);
  });

  it('cuts a long result and long arguments to the excerpt size', () => {
    const parser = new ClaudeCodeParser(servers(), () => 0);
    parser.line(use('t1', 'mcp__fake-local__echo', { text: 'a'.repeat(5_000) }));
    const [event] = parser.line(result('t1', 'b'.repeat(5_000))) as Extract<AgentEvent, { type: 'mcp_call' }>[];
    expect(event.text?.length).toBe(2_001);
    expect(event.arguments.length).toBe(2_001);
  });
});
