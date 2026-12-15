import fs from 'fs';
import os from 'os';
import path from 'path';
import { FAKE_CLI_PATH, fixturePath } from '../../../test/fake-cli/fakeCli';
import type { AgentEvent, McpStdioServer } from '../types';
import { createOpenCodeAdapter, mcpConfig, runConfig } from './index';
import { OpenCodeParser } from './parser';

const APP = '/Applications/Unbiase Code.app/Contents/MacOS/Unbiase Code';
const relay = (n: number, dir = '<run folder>'): Pick<McpStdioServer, 'command' | 'args' | 'env'> =>
  ({ command: APP, args: [`${dir}/relay.js`, `${dir}/s${n}.sock`], env: { ELECTRON_RUN_AS_NODE: '1' } });
const servers = (dir?: string): McpStdioServer[] => [
  { name: 'github', kind: 'connector', ...relay(1, dir) },
  { name: 'fake-local', kind: 'local', ...relay(2, dir) },
];
const GOLDEN = path.join(__dirname, '../../../test/adapters/golden/opencode.mcp.json');
const FAKE_MCP = path.join(__dirname, '../../../test/fake-mcp/server.js');

describe("OpenCode: the job's MCP servers", () => {
  it("writes the servers in OpenCode's config format, as the golden file has it", () => {
    expect(mcpConfig(servers())).toEqual(JSON.parse(fs.readFileSync(GOLDEN, 'utf8')));
  });

  it("lists exactly the job's servers and lets their tools run at every level; with none, there's no mcp setting at all", () => {
    for (const level of ['read', 'edit', 'edit_and_run'] as const) {
      const c = runConfig({ level, notesFile: '/n', servers: servers('/run') }) as { mcp: unknown; agents: Record<string, { permissions: { action: string; effect: string }[] }> };
      expect(c.mcp).toEqual(mcpConfig(servers('/run')));
      const rules = Object.values(c.agents)[0].permissions;
      expect(rules.slice(-2)).toEqual([{ action: 'github_*', resource: '*', effect: 'allow' }, { action: 'fake-local_*', resource: '*', effect: 'allow' }]);
    }
    expect(runConfig({ level: 'edit', notesFile: '/n', servers: [] })).not.toHaveProperty('mcp');
    expect(runConfig({ level: 'edit', notesFile: '/n' })).not.toHaveProperty('mcp');
  });

  it("calls a local server's tool with its secret, and leaves the connector's call to our server's record", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-mcp-'));
    const saved = { ...process.env };
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = FAKE_CLI_PATH;
    process.env.FAKE_CLI_FIXTURE = fixturePath('opencode', 'mcp');
    // A test value, made here so no credential-shaped literal is committed.
    const secret = ['t', 'e', 's', 't'].join('').repeat(4);
    const local: McpStdioServer[] = [
      { name: 'github', kind: 'connector', command: process.execPath, args: [FAKE_MCP] },
      { name: 'fake-local', kind: 'local', command: process.execPath, args: [FAKE_MCP], env: { FAKE_TOKEN: secret } },
    ];
    try {
      const run = await createOpenCodeAdapter({ isPackaged: false, passEnv: ['FAKE_CLI_FIXTURE'] })
        .start({ prompt: 'p', folder, level: 'read', mcp: { dir: folder, servers: local } });
      const events: AgentEvent[] = [];
      for await (const event of run.events) events.push(event);
      expect((await run.result).status).toBe('finished');
      const calls = events.filter((e) => e.type === 'mcp_call');
      expect(calls).toEqual([{ type: 'mcp_call', status: 'used', server: 'fake-local', tool: 'mcp__fake-local__secret_present', arguments: '{}', text: 'FAKE_TOKEN is set (16 characters)', durationMs: expect.any(Number) }]);
      expect(JSON.stringify(events)).not.toContain(secret);
      // Nothing written for the setup: OpenCode gets it in its environment, and the run's folder is gone.
      expect(fs.readdirSync(folder)).toEqual([]);
    } finally {
      process.env = saved;
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('OpenCode: MCP calls in its output', () => {
  it('turns the recorded calls into MCP call events: two used, one failed, with their arguments, results and times', () => {
    const parser = new OpenCodeParser('/Users/dev/demo', [{ name: 'fake-local', kind: 'local', command: 'node', args: [] }]);
    const recorded = fs.readFileSync(fixturePath('opencode', 'mcp-recorded'), 'utf8').split('\n')
      .filter((l) => l.trim() && !l.startsWith('//')).map((l) => JSON.parse(l)).flatMap((s: { stdout?: string }) => (s.stdout ? [s.stdout] : []));
    const calls = recorded.flatMap((line) => parser.line(line)).filter((e) => e.type === 'mcp_call');
    expect(calls).toEqual([
      { type: 'mcp_call', status: 'used', server: 'fake-local', tool: 'mcp__fake-local__secret_present', arguments: '{}', text: 'FAKE_TOKEN is set (17 characters)', durationMs: 189 },
      { type: 'mcp_call', status: 'used', server: 'fake-local', tool: 'mcp__fake-local__echo', arguments: '{"text":"hi"}', text: 'hi', durationMs: 177 },
      { type: 'mcp_call', status: 'failed', server: 'fake-local', tool: 'mcp__fake-local__fail', arguments: '{}', text: 'it failed', durationMs: 147 },
    ]);
  });

  it('splits a tool name at the longest server name, and a tool of no server is a plain tool', () => {
    const parser = new OpenCodeParser('/f', [
      { name: 'git', kind: 'local', command: 'x', args: [] },
      { name: 'git_hub', kind: 'local', command: 'x', args: [] },
    ]);
    const use = (tool: string) => JSON.stringify({ type: 'tool_use', part: { tool, state: { status: 'completed', input: {}, output: 'ok', time: { start: 0, end: 5 } } } });
    expect(parser.line(use('git_hub_search'))).toEqual([expect.objectContaining({ server: 'git_hub', tool: 'mcp__git_hub__search' })]);
    expect(parser.line(use('git_log'))).toEqual([expect.objectContaining({ server: 'git', tool: 'mcp__git__log' })]);
    expect(parser.line(use('gitlab_x'))).toEqual([{ type: 'tool', status: 'used', tool: 'gitlab_x' }]);
  });

  it("a refused call is marked refused; a connector's isn't reported", () => {
    const parser = new OpenCodeParser('/f', [{ name: 'github', kind: 'connector', command: 'x', args: [] }, { name: 'local', kind: 'local', command: 'x', args: [] }]);
    const failed = (tool: string, error: string) => JSON.stringify({ type: 'tool_use', part: { tool, state: { status: 'error', input: {}, error } } });
    expect(parser.line(failed('local_x', 'Blocked by configuration policy'))).toEqual([expect.objectContaining({ status: 'refused', text: 'Blocked by configuration policy' })]);
    expect(parser.line(failed('github_search', 'boom'))).toEqual([]);
  });
});
