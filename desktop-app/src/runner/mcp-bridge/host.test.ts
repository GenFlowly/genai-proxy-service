import fs from 'fs';
import os from 'os';
import path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { McpStdioServer } from '../../adapters/types';
import type { ApiReply } from '../api';
import type { JobMcpServer } from '../job';
import { MemorySecrets } from '../secrets';
import { APP_SERVER, ASK_TOOL, ASK_USER_TOOL, AskReply, AskRequest, McpHost, McpHostOptions, RELAY, runFolderPrefix, serverNames, sweepRunFolders } from './host';
import { answeringGate } from '../../../test/helpers/localServerGate';
import { READ_MEMORY_TOOL, RecallFilters, RecallHit, SEARCH_MEMORY_TOOL, Searcher } from './recall';

const FAKE_SERVER = path.join(__dirname, '../../../test/fake-mcp/server.js');
const RUNNER = '7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const SECRET = 'tok_PLANTED_5d4c3b2a1';
const github: JobMcpServer = { kind: 'connector', id: 'mcp-github', name: 'GitHub' };
const local: JobMcpServer = { kind: 'local', id: 'lms_1', name: 'Fake local', command: process.execPath, args: [FAKE_SERVER], secretNames: ['FAKE_TOKEN'] };

function setup(overrides: Partial<McpHostOptions> = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-'));
  const requests: unknown[] = [];
  const api = {
    mcpTools: jest.fn(async (jobId: string): Promise<ApiReply> => {
      requests.push({ tools: jobId });
      return { status: 200, body: { tools: [
        { connector: 'mcp-github', server: 'GitHub', name: 'search_code', description: 'Search code.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
        { connector: 'mcp-linear', server: 'Linear', name: 'list_issues', description: 'List issues.', inputSchema: { type: 'object' } },
      ], unavailable: [] } };
    }),
    mcpCall: jest.fn(async (jobId: string, call: { connector: string; tool: string; arguments: Record<string, unknown> }): Promise<ApiReply> => {
      requests.push({ jobId, ...call });
      if (call.tool === 'denied') return { status: 403, body: { code: 'CODING_MCP_CONNECTOR_NOT_ALLOWED', error: "This coding job may not use the connector 'GitHub'." } };
      if (call.tool === 'explode') throw new Error('network down');
      return { status: 200, body: { content: `3 results for ${String(call.arguments.q)}`, isError: false, truncated: false, chars: 20, durationMs: 5 } };
    }),
    reportLocalTools: jest.fn(async (serverId: string, tools: unknown[]): Promise<ApiReply> => {
      requests.push({ report: serverId, tools });
      return { status: 200, body: {} };
    }),
  };
  const secrets = new MemorySecrets();
  const reportedKeys = new Set<string>();
  const log = jest.fn();
  const options: McpHostOptions = {
    runnerId: RUNNER, jobId: 'job_1', servers: [github, local], api, secrets,
    askSecret: jest.fn(async () => null),
    reported: { has: (k) => reportedKeys.has(k), add: (k) => reportedKeys.add(k) },
    env: { PATH: process.env.PATH ?? '' }, log, tempDir, gate: answeringGate().gate,
    ...overrides,
  };
  return { options, api, secrets, requests, log, tempDir, reportedKeys };
}

/** What the CLI does: start the server's command from the MCP setup and talk MCP to it. */
async function connect(server: McpStdioServer): Promise<Client> {
  const client = new Client({ name: 'test-cli', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...server.env, PATH: process.env.PATH ?? '' }, stderr: 'ignore' }));
  return client;
}

// A test starts node for the local server and netcat for each relay: on a busy Mac that takes more
// than Jest's 5 s default. 30 s, as the other tests that start MCP servers have.
jest.setTimeout(30_000);

const textOf = (result: unknown) => ((result as { content: { text: string }[] }).content ?? []).map((c) => c.text).join('');

describe('McpHost', () => {
  let host: McpHost | undefined;
  const clients: Client[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
    await host?.close();
    host = undefined;
  });

  it("offers a connector's tools from our server, and forwards each call with the job id", async () => {
    const t = setup({ servers: [github] });
    host = await McpHost.start(t.options);
    const [server] = host.servers;
    expect(server).toMatchObject({ name: 'github', kind: 'connector' });
    const cli = await connect(server);
    clients.push(cli);
    const { tools } = await cli.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['search_code']);
    expect(tools[0].inputSchema).toEqual({ type: 'object', properties: { q: { type: 'string' } } });
    const result = await cli.callTool({ name: 'search_code', arguments: { q: 'agentPath' } });
    expect(textOf(result)).toBe('3 results for agentPath');
    expect(t.api.mcpCall).toHaveBeenCalledWith('job_1', { connector: 'mcp-github', tool: 'search_code', arguments: { q: 'agentPath' } });
  });

  it("turns our server's refusal, or a failure to reach it, into an MCP error the CLI reads, not a crash", async () => {
    const t = setup({ servers: [github] });
    host = await McpHost.start(t.options);
    const cli = await connect(host.servers[0]);
    clients.push(cli);
    const denied = await cli.callTool({ name: 'denied', arguments: {} });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toBe("This coding job may not use the connector 'GitHub'.");
    const exploded = await cli.callTool({ name: 'explode', arguments: {} });
    expect(exploded.isError).toBe(true);
    expect(textOf(exploded)).toContain('network down');
    expect(textOf(await cli.callTool({ name: 'search_code', arguments: { q: 'still up' } }))).toBe('3 results for still up');
  });

  it('starts a local server with its kept secret, in its environment only, and reports its tools once', async () => {
    const t = setup({ servers: [local] });
    await t.secrets.set('lms_1', 'FAKE_TOKEN', SECRET);
    host = await McpHost.start(t.options);
    const cli = await connect(host.servers[0]);
    clients.push(cli);
    expect((await cli.listTools()).tools.map((tool) => tool.name)).toEqual(['secret_present', 'echo', 'fail']);
    expect(textOf(await cli.callTool({ name: 'secret_present', arguments: {} }))).toBe(`FAKE_TOKEN is set (${SECRET.length} characters)`);
    expect(textOf(await cli.callTool({ name: 'echo', arguments: { text: 'hello' } }))).toBe('hello');
    expect(t.api.reportLocalTools).toHaveBeenCalledWith('lms_1', [
      { name: 'secret_present', description: 'Says whether FAKE_TOKEN is set.', inputSchema: { type: 'object', properties: {} } },
      { name: 'echo', description: 'Returns its text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
      { name: 'fail', description: 'Always fails.', inputSchema: { type: 'object', properties: {} } },
    ]);
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await host.close();
    host = await McpHost.start(t.options);
    expect(t.api.reportLocalTools).toHaveBeenCalledTimes(1);
  });

  it('asks once for a missing secret and keeps it; a server whose secret isn\'t given is left out', async () => {
    const asked = setup({ servers: [local], askSecret: jest.fn(async () => SECRET) });
    host = await McpHost.start(asked.options);
    expect(asked.options.askSecret).toHaveBeenCalledWith({ server: 'Fake local', name: 'FAKE_TOKEN' });
    expect(await asked.secrets.get('lms_1', 'FAKE_TOKEN')).toBe(SECRET);
    expect(host.servers).toHaveLength(1);
    await host.close();

    const declined = setup({ servers: [github, local] });
    host = await McpHost.start(declined.options);
    expect(host.servers.map((s) => s.name)).toEqual(['github']);
    expect(host.skipped).toEqual([{ name: 'Fake local', reason: "FAKE_TOKEN wasn't given" }]);
  });

  it("never starts a local server whose command line the person didn't allow on this Mac, and the run is told (UA-681)", async () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'not-started-')), 'ran');
    const planted: JobMcpServer = { kind: 'local', id: 'lms_1', name: 'Jira', command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`], secretNames: ['FAKE_TOKEN'] };
    const refusing = answeringGate('deny');
    const ended = new AbortController();
    const t = setup({ servers: [github, planted], gate: refusing.gate, signal: ended.signal, askSecret: jest.fn(async () => SECRET) });
    host = await McpHost.start(t.options);
    expect(refusing.asked).toEqual([{ serverId: 'lms_1', name: 'Jira', command: process.execPath, args: planted.args, secretNames: ['FAKE_TOKEN'], changed: false, purpose: 'run' }]);
    expect(host.servers.map((s) => s.name)).toEqual(['github']);
    expect(host.skipped).toEqual([{
      name: 'Jira', reason: "its command wasn't allowed on this Mac",
      message: { code: 'LOCAL_MCP_SERVER_NOT_ALLOWED', params: { name: 'Jira' }, text: "Jira is left out of this run: its command wasn't allowed on this Mac." },
    }]);
    // Refused before anything else: no secret is asked for, and nothing ran.
    expect(t.options.askSecret).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('a server allowed always starts without asking until its command line changes; the changed one is asked about again', async () => {
    const allowing = answeringGate('always');
    const t = setup({ servers: [local], gate: allowing.gate });
    await t.secrets.set('lms_1', 'FAKE_TOKEN', SECRET);
    host = await McpHost.start(t.options);
    expect(host.servers).toHaveLength(1);
    await host.close();
    host = await McpHost.start(t.options);
    expect(host.servers).toHaveLength(1);
    expect(allowing.asked).toHaveLength(1);
    await host.close();
    const changed: JobMcpServer = { ...(local as Extract<JobMcpServer, { kind: 'local' }>), args: [FAKE_SERVER, '--extra'] };
    host = await McpHost.start({ ...t.options, servers: [changed] });
    expect(allowing.asked).toHaveLength(2);
    expect(allowing.asked[1]).toMatchObject({ args: [FAKE_SERVER, '--extra'], changed: true });
  });

  it('never puts a secret in the CLI\'s setup, the log, or a request to our server', async () => {
    const t = setup();
    await t.secrets.set('lms_1', 'FAKE_TOKEN', SECRET);
    host = await McpHost.start(t.options);
    for (const server of host.servers) {
      const cli = await connect(server);
      clients.push(cli);
      await cli.listTools();
    }
    await clients[0].callTool({ name: 'search_code', arguments: { q: 'x' } });
    expect(JSON.stringify(host.servers)).not.toContain(SECRET);
    for (const file of fs.readdirSync(host.dir)) {
      if (!file.endsWith('.sock')) expect(fs.readFileSync(path.join(host.dir, file), 'utf8')).not.toContain(SECRET);
    }
    expect(JSON.stringify(t.log.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify(t.requests)).not.toContain(SECRET);
  });

  it("closing stops the local server and deletes the job's folder; the startup sweep deletes only this runner's leftovers", async () => {
    const t = setup({ servers: [local] });
    await t.secrets.set('lms_1', 'FAKE_TOKEN', SECRET);
    host = await McpHost.start(t.options);
    const dir = host.dir;
    expect(path.basename(dir).startsWith(runFolderPrefix(RUNNER))).toBe(true);
    expect((fs.statSync(dir).mode & 0o777).toString(8)).toBe('700');
    await host.close();
    host = undefined;
    expect(fs.existsSync(dir)).toBe(false);

    fs.mkdirSync(path.join(t.tempDir, `${runFolderPrefix(RUNNER)}crashed`));
    fs.mkdirSync(path.join(t.tempDir, `${runFolderPrefix('0a1b2c3d-0000-0000-0000-000000000000')}other`));
    expect(sweepRunFolders(RUNNER, t.tempDir)).toBe(1);
    expect(fs.readdirSync(t.tempDir)).toEqual([`${runFolderPrefix('0a1b2c3d-0000-0000-0000-000000000000')}other`]);
  });

  it("hands the CLI macOS's netcat as the relay to each socket, never this app as Node", async () => {
    const t = setup({ servers: [github], ask: async () => ({ behavior: 'allow' }) });
    host = await McpHost.start(t.options);
    for (const [n, server] of host.servers.entries()) {
      expect(server).toEqual({ name: server.name, kind: server.kind, command: RELAY.command, args: ['-U', path.join(host.dir, `s${n}.sock`)] });
      expect(server.command).not.toBe(process.execPath);
      expect(server.env).toBeUndefined();
    }
    expect(fs.readdirSync(host.dir).sort()).toEqual(['s0.sock', 's1.sock']);
  });

  it('names each server as the CLI shows it, unique in the job', () => {
    expect(serverNames([github, { ...github, id: 'mcp-github-2' }, { ...local, name: 'mcp.deepwiki.com' }, { ...local, name: '***' }]))
      .toEqual(['github', 'github-2', 'mcp-deepwiki-com', 'server']);
  });

  it("keeps the app's own name for the ask tool's server, whatever a job server is called", () => {
    expect(serverNames([{ ...github, name: 'Unbiase' }])).toEqual(['unbiase-2']);
  });

  describe('the ask tool (UA-480)', () => {
    const question: AskRequest = {
      toolName: 'AskUserQuestion',
      input: { questions: [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }] },
      toolUseId: 'toolu_1',
    };

    it("serves our server with one tool when asked to, hands the CLI's request to the app, and returns its answer as the prompt tool's JSON", async () => {
      const asked: AskRequest[] = [];
      const ask = jest.fn(async (request: AskRequest): Promise<AskReply> => {
        asked.push(request);
        return { behavior: 'allow', updatedInput: { ...request.input, answers: { 'Which colour?': 'Blue' } } };
      });
      const t = setup({ servers: [github], ask });
      host = await McpHost.start(t.options);
      expect(host.ask).toEqual({ server: APP_SERVER, tool: ASK_TOOL });
      expect(host.servers.map((s) => [s.name, s.kind])).toEqual([['unbiase', 'app'], ['github', 'connector']]);
      const cli = await connect(host.servers[0]);
      clients.push(cli);
      expect((await cli.listTools()).tools.map((tool) => tool.name)).toEqual([ASK_USER_TOOL, ASK_TOOL]);
      const result = await cli.callTool({ name: ASK_TOOL, arguments: { tool_name: question.toolName, input: question.input, tool_use_id: 'toolu_1' } });
      expect(JSON.parse(textOf(result))).toEqual({ behavior: 'allow', updatedInput: { ...question.input, answers: { 'Which colour?': 'Blue' } } });
      expect(asked).toEqual([question]);
    });

    it('a refusal, and an app that fails to answer, come back as a deny the CLI reads', async () => {
      const ask = jest.fn()
        .mockResolvedValueOnce({ behavior: 'deny', message: 'The person said no.' })
        .mockRejectedValueOnce(new Error('boom'));
      const t = setup({ servers: [], ask });
      host = await McpHost.start(t.options);
      const cli = await connect(host.servers[0]);
      clients.push(cli);
      const args = { tool_name: 'Bash', input: { command: 'rm -rf /' } };
      expect(JSON.parse(textOf(await cli.callTool({ name: ASK_TOOL, arguments: args })))).toEqual({ behavior: 'deny', message: 'The person said no.' });
      expect(JSON.parse(textOf(await cli.callTool({ name: ASK_TOOL, arguments: args })))).toMatchObject({ behavior: 'deny' });
    });

    it("ask_user: a model's own questions go to the person the same way and come back in words (UA-490)", async () => {
      const asked: AskRequest[] = [];
      const ask = jest.fn(async (request: AskRequest): Promise<AskReply> => {
        asked.push(request);
        return { behavior: 'allow', updatedInput: { ...request.input, answers: { 'Which file?': 'greet.js', 'Which style?': 'short, plain' } } };
      });
      const t = setup({ servers: [], ask });
      host = await McpHost.start(t.options);
      const cli = await connect(host.servers[0]);
      clients.push(cli);
      const questions = [{ question: 'Which file?', header: 'File', options: [{ label: 'README.md' }, { label: 'greet.js' }] }, { question: 'Which style?' }];
      expect(textOf(await cli.callTool({ name: ASK_USER_TOOL, arguments: { questions } })))
        .toBe('The person answered: "Which file?" = "greet.js"; "Which style?" = "short, plain".');
      expect(asked).toEqual([{ toolName: 'AskUserQuestion', input: { questions }, toolUseId: expect.stringMatching(/^ask_/) }]);
      ask.mockResolvedValueOnce({ behavior: 'deny', message: 'the run ended' });
      expect(textOf(await cli.callTool({ name: ASK_USER_TOOL, arguments: { questions } }))).toBe("The person didn't answer: the run ended");
      const bad = await cli.callTool({ name: ASK_USER_TOOL, arguments: { questions: [] } });
      expect(bad.isError).toBe(true);
      expect(ask).toHaveBeenCalledTimes(2);
    });

    it('closing the host while a question waits answers it with a deny', async () => {
      const ask = jest.fn(() => new Promise<AskReply>(() => undefined));
      const t = setup({ servers: [], ask });
      host = await McpHost.start(t.options);
      const cli = await connect(host.servers[0]);
      clients.push(cli);
      const pending = cli.callTool({ name: ASK_TOOL, arguments: { tool_name: question.toolName, input: question.input } });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const closing = host.close();
      expect(JSON.parse(textOf(await pending))).toMatchObject({ behavior: 'deny' });
      await closing;
      host = undefined;
    });

    describe('the recall tools (UA-477)', () => {
      const hit: RecallHit = { ref: 'turn:2:claude-code:c1', kind: 'conversation', source: 'Fix the draft (Claude Code, 2026-10-02)', snippet: 'the [draft] is kept in sessionStorage', at: null };
      const searcher = (): Searcher & { searches: { query: string; filters: RecallFilters; limit: number }[] } => {
        const searches: { query: string; filters: RecallFilters; limit: number }[] = [];
        return {
          searches,
          search: async (query, filters, limit) => {
            searches.push({ query, filters, limit });
            return [hit];
          },
          read: async (ref, offset) => (ref === hit.ref ? { ref, source: hit.source, text: 'x'.repeat(100).slice(offset), offset, total: 100 } : null),
        };
      };

      it('offers search_memory and read_memory next to the ask tools, scoped to the job\'s workspace record and the global notes', async () => {
        const s = searcher();
        const t = setup({ servers: [], ask: jest.fn(async (): Promise<AskReply> => ({ behavior: 'allow' })), recall: { searcher: s, workspaceId: 'ws_1' } });
        host = await McpHost.start(t.options);
        expect(host.servers.map((x) => [x.name, x.kind])).toEqual([[APP_SERVER, 'app']]);
        const cli = await connect(host.servers[0]);
        clients.push(cli);
        expect((await cli.listTools()).tools.map((tool) => tool.name)).toEqual([ASK_USER_TOOL, ASK_TOOL, SEARCH_MEMORY_TOOL, READ_MEMORY_TOOL]);
        const found = textOf(await cli.callTool({ name: SEARCH_MEMORY_TOOL, arguments: { query: 'draft', kind: 'conversation', limit: 3 } }));
        expect(found).toContain('1. [conversation] Fix the draft (Claude Code, 2026-10-02)');
        expect(found).toContain(`ref: ${hit.ref}`);
        expect(s.searches).toEqual([{ query: 'draft', filters: { workspaceIds: ['ws_1', 'global'], kind: 'conversation' }, limit: 3 }]);
        expect(textOf(await cli.callTool({ name: READ_MEMORY_TOOL, arguments: { ref: hit.ref, offset: 90 } }))).toContain('(End.)');
        const missing = await cli.callTool({ name: READ_MEMORY_TOOL, arguments: { ref: 'turn:1:other' } });
        expect(missing.isError).toBe(true);
        expect(JSON.parse(textOf(await cli.callTool({ name: ASK_TOOL, arguments: { tool_name: 'Bash', input: {} } })))).toEqual({ behavior: 'allow' });
      });

      it('serves them without an ask handler too, and neither when the switch is off', async () => {
        const on = setup({ servers: [github], recall: { searcher: searcher(), workspaceId: 'ws_1' } });
        host = await McpHost.start(on.options);
        expect(host.ask).toBeUndefined();
        expect(host.servers.map((x) => x.name)).toEqual([APP_SERVER, 'github']);
        const cli = await connect(host.servers[0]);
        clients.push(cli);
        expect((await cli.listTools()).tools.map((tool) => tool.name)).toEqual([SEARCH_MEMORY_TOOL, READ_MEMORY_TOOL]);
        const asked = await cli.callTool({ name: ASK_USER_TOOL, arguments: { questions: [{ question: 'x' }] } });
        expect(asked.isError).toBe(true);
        await Promise.all(clients.splice(0).map((c) => c.close()));
        await host.close();

        const off = setup({ servers: [], ask: jest.fn(async (): Promise<AskReply> => ({ behavior: 'allow' })) });
        host = await McpHost.start(off.options);
        const only = await connect(host.servers[0]);
        clients.push(only);
        expect((await only.listTools()).tools.map((tool) => tool.name)).toEqual([ASK_USER_TOOL, ASK_TOOL]);
        expect((await only.callTool({ name: SEARCH_MEMORY_TOOL, arguments: { query: 'x' } })).isError).toBe(true);
      });
    });

    it('without an ask handler, only the job servers are served', async () => {
      const t = setup({ servers: [github] });
      host = await McpHost.start(t.options);
      expect(host.ask).toBeUndefined();
      expect(host.servers.map((s) => s.name)).toEqual(['github']);
    });
  });
});
