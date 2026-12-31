import fs from 'fs';
import path from 'path';
import { PLANTED_SECRET, TestHome } from '../../test/helpers/agentHome';
import { ACCOUNT_PREFIX, claudeCodeReader, parseClaudeMcpList } from './claudeCode';
import { harnessHomes } from './homes';
import type { AgentConnection, StatusOutcome } from './types';

/** What Claude Code 2.1.352 prints for `claude mcp list`, one line per kind of status (recorded on a Mac, names changed). */
const RECORDED_LIST = [
  'Checking MCP server health…',
  '',
  'claude.ai Claude Docs: https://api.anthropic.com/v1/pages/mcp - ✔ Connected',
  'plugin:figma:figma: https://mcp.figma.com/mcp (HTTP) - ✔ Connected',
  'grafana: docker run --rm -i -e GRAFANA_URL -e GRAFANA_SERVICE_ACCOUNT_TOKEN mcp/grafana -t stdio - ✔ Connected',
  'bad-stdio: /usr/bin/false - ✘ Failed to connect — CONNECTION_CLOSED: Connection closed',
  'ok-stdio: /bin/cat - ⊘ Disabled for this project (re-enable via /mcp)',
  'needauth: https://mcp.linear.app/mcp (HTTP) - ! Needs authentication',
  'pending-one: https://example.invalid/mcp (HTTP) - ⏸ Pending approval (run `claude` here and approve when asked)',
  'untrusted: /bin/cat - - Not checked (folder not trusted; run `claude` here)',
  'dash - in - target: npx -y some - thing - ✔ Connected',
  '',
  'MCP config diagnostics ⚠',
  '├ Server "grafana" is defined in multiple scopes with different endpoints: user (docker run …), local (docker run …).',
].join('\n');

describe("Claude Code's status list", () => {
  it('reads each kind of status by its mark, and nothing else of the output', () => {
    const listed = parseClaudeMcpList(RECORDED_LIST);
    expect(Object.fromEntries(listed)).toEqual({
      'claude.ai Claude Docs': 'connected',
      'plugin:figma:figma': 'connected',
      grafana: 'connected',
      'bad-stdio': 'failed',
      'ok-stdio': 'off_in_agent',
      needauth: 'needs_sign_in',
      'pending-one': 'pending_approval',
      untrusted: 'not_checked',
      'dash - in - target': 'connected',
    });
  });

  it('gives nothing for output it does not know', () => {
    expect(parseClaudeMcpList('No MCP servers configured. Use `claude mcp add` to add a server.').size).toBe(0);
    expect(parseClaudeMcpList('').size).toBe(0);
  });
});

describe("Claude Code's connections from its files (UA-953)", () => {
  let home: TestHome;
  let repo: string;
  let other: string;

  beforeEach(() => {
    home = new TestHome();
    repo = home.dir('code/repo');
    other = home.dir('code/other');
  });
  afterEach(() => home.cleanup());

  function seed() {
    home.file('.claude.json', {
      numStartups: 3,
      oauthAccount: { emailAddress: 'person@example.com', accountUuid: 'acct-uuid' },
      mcpServers: {
        grafana: { type: 'stdio', command: 'docker', args: ['run', '--rm', '-i', '-e', 'GRAFANA_URL', '-e', 'GRAFANA_TOKEN', 'mcp/grafana', '--api-key', PLANTED_SECRET], env: { GRAFANA_URL: 'https://grafana.example', GRAFANA_TOKEN: PLANTED_SECRET } },
        docs: { type: 'http', url: `https://user:${PLANTED_SECRET}@mcp.example.com/mcp?token=${PLANTED_SECRET}&team=a`, headers: { Authorization: `Bearer ${PLANTED_SECRET}` } },
        stream: { type: 'sse', url: 'https://sse.example.com/sse' },
        nothing: { type: 'stdio' },
      },
      projects: {
        [repo]: { mcpServers: { 'linear-server': { type: 'http', url: 'https://mcp.linear.app/mcp' }, grafana: { type: 'stdio', command: 'docker', args: ['run', 'mcp/grafana'] } } },
        [path.join(home.root, 'gone')]: { mcpServers: { lost: { type: 'http', url: 'https://lost.example' } } },
      },
      claudeAiMcpEverConnected: ['claude.ai Gmail', 'not an account one'],
      cachedChromeExtensionInstalled: true,
    });
    home.file('code/repo/.mcp.json', { mcpServers: { supabase: { type: 'http', url: 'https://mcp.supabase.com/mcp?project_ref=abc' } } });
    home.file('.claude/settings.json', { enabledPlugins: { 'figma@official': true, 'off@official': false } });
    const figma = home.dir('.claude/plugins/cache/official/figma/1.0.0');
    home.file('.claude/plugins/cache/official/figma/1.0.0/.mcp.json', { mcpServers: { figma: { type: 'http', url: 'https://mcp.figma.com/mcp', headers: { 'X-Figma-Plugin-Bundle': 'figma_prod' } } } });
    const slack = home.dir('.claude/plugins/cache/official/slack/2.0.0');
    home.file('.claude/plugins/cache/official/slack/2.0.0/.claude-plugin/plugin.json', { name: 'slack', mcpServers: { slack: { command: '${CLAUDE_PLUGIN_ROOT}/server', args: [] } } });
    const off = home.dir('.claude/plugins/cache/official/off/1.0.0');
    home.file('.claude/plugins/cache/official/off/1.0.0/.mcp.json', { mcpServers: { off: { type: 'http', url: 'https://off.example' } } });
    home.file('.claude/plugins/installed_plugins.json', {
      version: 2,
      plugins: {
        'figma@official': [{ scope: 'user', installPath: figma }],
        'slack@official': [{ scope: 'user', installPath: slack }],
        'off@official': [{ scope: 'user', installPath: off }],
      },
    });
    home.file('.claude/.credentials.json', { claudeAiOauth: { accessToken: PLANTED_SECRET } });
  }

  const read = (folders: string[] = []) => claudeCodeReader(harnessHomes({}, home.root), path.join(home.root, 'managed')).readFiles(folders);
  const byName = (connections: AgentConnection[], name: string, scope?: string) => connections.find((c) => c.name === name && (!scope || c.scope === scope));

  it('lists the user-level, per-folder and checked-in entries, the plugins, the account connectors and Claude in Chrome', () => {
    seed();
    const { connections, error } = read([other]);
    expect(error).toBeUndefined();
    expect(connections.map((c) => `${c.scope}:${c.name}`).sort()).toEqual([
      'account:claude.ai Gmail', 'app:Claude in Chrome', 'folder:grafana', 'folder:linear-server', 'plugin:plugin:figma:figma', 'plugin:plugin:slack:slack',
      'project:supabase', 'user:docs', 'user:grafana', 'user:stream',
    ]);
    expect(byName(connections, 'grafana', 'user')).toMatchObject({
      kind: 'mac', transport: 'stdio', envNames: ['GRAFANA_URL', 'GRAFANA_TOKEN'], status: 'not_checked',
      command: { program: 'docker', args: ['run', '--rm', '-i', '-e', 'GRAFANA_URL', '-e', 'GRAFANA_TOKEN', 'mcp/grafana', '--api-key', '<hidden>'] },
    });
    expect(byName(connections, 'docs')).toMatchObject({ kind: 'remote', transport: 'http', headerNames: ['Authorization'], address: 'https://mcp.example.com/mcp?token=<hidden>&team=a' });
    expect(byName(connections, 'stream')).toMatchObject({ transport: 'sse' });
    expect(byName(connections, 'linear-server')).toMatchObject({ kind: 'remote', scope: 'folder', folder: repo });
    expect(byName(connections, 'supabase')).toMatchObject({ scope: 'project', folder: repo });
    expect(byName(connections, 'plugin:figma:figma')).toMatchObject({ kind: 'plugin', plugin: 'figma', headerNames: ['X-Figma-Plugin-Bundle'] });
    expect(byName(connections, 'plugin:slack:slack')).toMatchObject({ kind: 'plugin', plugin: 'slack', command: { program: '${CLAUDE_PLUGIN_ROOT}/server', args: [] } });
    expect(byName(connections, 'Claude in Chrome')).toMatchObject({ kind: 'chrome', status: 'connected' });
    expect(byName(connections, 'claude.ai Gmail')).toMatchObject({ kind: 'account', status: 'not_checked' });
  });

  it('gives every connection its own stable id, a folder by its hash and never its path', () => {
    seed();
    const first = read().connections.map((c) => c.id);
    expect(new Set(first).size).toBe(first.length);
    expect(read().connections.map((c) => c.id)).toEqual(first);
    expect(first.some((id) => id.includes(repo))).toBe(false);
    expect(byName(read().connections, 'grafana', 'user')!.id).not.toBe(byName(read().connections, 'grafana', 'folder')!.id);
  });

  it("never gives back a variable's value, a header's value, user info, a secret query value, the account or the sign-in", () => {
    seed();
    const text = JSON.stringify(read());
    expect(text).not.toContain(PLANTED_SECRET);
    expect(text).not.toContain('https://grafana.example');
    expect(text).not.toContain('person@example.com');
    expect(text).not.toContain('acct-uuid');
  });

  it("never opens Claude Code's sign-in file", () => {
    seed();
    const opened: string[] = [];
    const real = fs.readFileSync;
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
      opened.push(String(file));
      return (real as (f: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(file, options);
    }) as typeof fs.readFileSync);
    try {
      read([repo]);
    } finally {
      spy.mockRestore();
    }
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.filter((file) => file.endsWith('.credentials.json'))).toEqual([]);
  });

  it("reads .claude.json inside CLAUDE_CONFIG_DIR when that is set, as Claude Code does", () => {
    const moved = home.dir('moved');
    home.file('moved/.claude.json', { mcpServers: { moved: { type: 'http', url: 'https://moved.example' } } });
    home.file('.claude.json', { mcpServers: { stale: { type: 'http', url: 'https://stale.example' } } });
    const reader = claudeCodeReader(harnessHomes({ CLAUDE_CONFIG_DIR: moved }, home.root), path.join(home.root, 'managed'));
    expect(reader.readFiles([]).connections.map((c) => c.name)).toEqual(['moved']);
  });

  it('marks what deniedMcpServers names, and what an allowedMcpServers list leaves out, as blocked by policy', () => {
    seed();
    home.file('managed/managed-settings.json', { deniedMcpServers: [{ serverName: 'docs' }, { serverUrl: 'https://mcp.linear.app/*' }], allowedMcpServers: [{ serverName: 'docs' }, { serverName: 'linear-server' }, { serverCommand: ['docker', 'run', 'mcp/grafana'] }, { serverUrl: 'https://mcp.supabase.com/*' }] });
    const { connections } = read();
    expect(byName(connections, 'docs')!.status).toBe('blocked_by_policy');
    expect(byName(connections, 'linear-server')!.status).toBe('blocked_by_policy');
    expect(byName(connections, 'grafana', 'folder')!.status).toBe('not_checked');
    expect(byName(connections, 'supabase')!.status).toBe('not_checked');
    expect(byName(connections, 'grafana', 'user')!.status).toBe('blocked_by_policy');
    expect(byName(connections, 'stream')!.status).toBe('blocked_by_policy');
  });

  it("lists an administrator's managed servers", () => {
    home.file('managed/managed-mcp.json', { mcpServers: { company: { type: 'http', url: 'https://mcp.company.example' } } });
    expect(read().connections).toEqual([expect.objectContaining({ name: 'company', scope: 'managed', kind: 'remote' })]);
  });

  it('turns Claude in Chrome into an off entry when the agent has it off by default, and leaves it out when not installed', () => {
    home.file('.claude.json', { cachedChromeExtensionInstalled: true, claudeInChromeDefaultEnabled: false });
    expect(read().connections).toEqual([expect.objectContaining({ kind: 'chrome', status: 'off_in_agent' })]);
    home.file('.claude.json', { cachedChromeExtensionInstalled: false });
    expect(read().connections).toEqual([]);
  });

  it('has nothing and no error without any of the files', () => {
    expect(read()).toEqual({ connections: [] });
  });

  it('reports a malformed .claude.json, and still reads the plugins and the folders it was told', () => {
    seed();
    home.file('.claude.json', '{ "mcpServers": { "half":');
    const { connections, error } = read([repo]);
    expect(error).toBe('AGENT_CONNECTIONS_FILE_UNREADABLE');
    expect(connections.map((c) => c.name).sort()).toEqual(['plugin:figma:figma', 'plugin:slack:slack', 'supabase']);
  });

  it('reports a huge .claude.json without reading it', () => {
    seed();
    const big = Buffer.alloc(17 * 1024 * 1024, ' ');
    fs.writeFileSync(path.join(home.root, '.claude.json'), big);
    const { error } = read();
    expect(error).toBe('AGENT_CONNECTIONS_FILE_TOO_LARGE');
  });

  it("doesn't follow a plugin's mcpServers file out of its own folder", () => {
    const plugin = home.dir('.claude/plugins/cache/x/evil/1.0.0');
    home.file('.claude/plugins/cache/x/evil/1.0.0/.claude-plugin/plugin.json', { mcpServers: '../../../../../../outside.json' });
    home.file('outside.json', { mcpServers: { outside: { type: 'http', url: 'https://outside.example' } } });
    home.file('.claude/plugins/installed_plugins.json', { plugins: { 'evil@x': [{ scope: 'user', installPath: plugin }] } });
    expect(read().connections).toEqual([]);
  });
});

describe("Claude Code's status, from its own command", () => {
  let home: TestHome;
  afterEach(() => home.cleanup());

  it('asks in the home folder and in each folder with entries of its own, and takes a user-level status where nothing shadows it', async () => {
    home = new TestHome();
    const repo = home.dir('repo');
    home.file('.claude.json', {
      mcpServers: { grafana: { type: 'stdio', command: 'docker', args: ['run'] } },
      projects: { [home.root]: { mcpServers: { grafana: { type: 'stdio', command: 'docker', args: ['run', 'old'] } } }, [repo]: { mcpServers: { linear: { type: 'http', url: 'https://mcp.linear.app/mcp' } } } },
    });
    const reader = claudeCodeReader(harnessHomes({}, home.root), path.join(home.root, 'managed'));
    const files = reader.readFiles([]);
    const asked: string[] = [];
    const answers: Record<string, string> = {
      [home.root]: `${ACCOUNT_PREFIX}Gmail: https://gmail.example - ! Needs authentication\ngrafana: docker run old - ✘ Failed to connect`,
      [repo]: `${ACCOUNT_PREFIX}Gmail: https://gmail.example - ! Needs authentication\ngrafana: docker run - ✔ Connected\nlinear: https://mcp.linear.app/mcp (HTTP) - ✔ Connected`,
    };
    const status = await reader.status(files, async (args, cwd): Promise<StatusOutcome> => {
      asked.push(`${cwd} ${args.join(' ')}`);
      return { ok: true, output: answers[cwd], code: 0 };
    });
    expect(asked.sort()).toEqual([`${home.root} mcp list`, `${repo} mcp list`].sort());
    const of = (name: string, scope: string) => status.statuses.get(files.connections.find((c) => c.name === name && c.scope === scope)!.id);
    expect(of('grafana', 'user')).toBe('connected');
    expect(of('grafana', 'folder')).toBe('failed');
    expect(of('linear', 'folder')).toBe('connected');
    expect(status.found).toEqual([expect.objectContaining({ name: 'claude.ai Gmail', kind: 'account', status: 'needs_sign_in' })]);
    expect(status.error).toBeUndefined();
  });

  it('says why when its command fails or runs out of time', async () => {
    home = new TestHome();
    home.file('.claude.json', { mcpServers: { a: { type: 'http', url: 'https://a.example' } } });
    const reader = claudeCodeReader(harnessHomes({}, home.root), path.join(home.root, 'managed'));
    const files = reader.readFiles([]);
    expect((await reader.status(files, async () => ({ ok: false, reason: 'timed_out' }))).error).toBe('AGENT_CONNECTIONS_STATUS_TIMED_OUT');
    expect((await reader.status(files, async () => ({ ok: false, reason: 'failed' }))).error).toBe('AGENT_CONNECTIONS_STATUS_FAILED');
  });
});
