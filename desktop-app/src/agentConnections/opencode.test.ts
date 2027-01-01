import path from 'path';
import { PLANTED_SECRET, TestHome } from '../../test/helpers/agentHome';
import { agentHomes } from '../agentHomes';
import { openCodeReader, parseOpenCodeMcpList } from './opencode';

describe("OpenCode's connections (UA-954)", () => {
  let home: TestHome;
  beforeEach(() => {
    home = new TestHome();
  });
  afterEach(() => home.cleanup());

  const reader = (env: NodeJS.ProcessEnv = {}) => openCodeReader(agentHomes(env, home.root));

  it('reads its global config (OpenCode 2 and 1 shapes), OPENCODE_CONFIG and each folder\'s opencode.json, never a value', () => {
    home.file('.config/opencode/opencode.jsonc', `{
      // comments and trailing commas, as OpenCode allows
      "mcp": { "servers": {
        "grafana": { "type": "local", "command": ["npx", "-y", "grafana-mcp", "--api-key=${PLANTED_SECRET}"], "environment": { "GRAFANA_TOKEN": "${PLANTED_SECRET}" } },
        "docs": { "type": "remote", "url": "https://mcp.example.com/docs", "headers": { "Authorization": "Bearer ${PLANTED_SECRET}" } },
        "off": { "type": "remote", "url": "https://off.example", "enabled": false },
      } },
    }`);
    const extra = home.file('extra.json', { mcp: { extra: { type: 'remote', url: 'https://extra.example' } } });
    const repo = home.dir('repo');
    home.file('repo/opencode.json', { mcp: { servers: { local: { type: 'local', command: ['./tool'] } } } });
    home.file('.local/share/opencode/auth.json', { anthropic: { key: PLANTED_SECRET } });
    home.file('.local/share/opencode/mcp-auth.json', { docs: { tokens: { access: PLANTED_SECRET } } });
    home.file('.config/opencode/service.json', { password: PLANTED_SECRET });
    const files = reader({ OPENCODE_CONFIG: extra }).readFiles([repo, path.join(home.root, 'gone')]);
    expect(files.error).toBeUndefined();
    expect(files.connections).toEqual([
      expect.objectContaining({ id: 'opencode:user:grafana', kind: 'mac', command: { program: 'npx', args: ['-y', 'grafana-mcp', '--api-key=<hidden>'] }, envNames: ['GRAFANA_TOKEN'] }),
      expect.objectContaining({ id: 'opencode:user:docs', kind: 'remote', address: 'https://mcp.example.com/docs', headerNames: ['Authorization'] }),
      expect.objectContaining({ id: 'opencode:user:off', status: 'off_in_agent' }),
      expect.objectContaining({ id: 'opencode:user:extra' }),
      expect.objectContaining({ name: 'local', scope: 'project', folder: repo }),
    ]);
    expect(JSON.stringify(files)).not.toContain(PLANTED_SECRET);
  });

  it('honours XDG_CONFIG_HOME', () => {
    const xdg = home.dir('xdg');
    home.file('xdg/opencode/opencode.json', { mcp: { moved: { type: 'remote', url: 'https://moved.example' } } });
    expect(reader({ XDG_CONFIG_HOME: xdg }).readFiles([]).connections.map((c) => c.name)).toEqual(['moved']);
  });

  it('has nothing and no error without a config, and reports a malformed one while reading the rest', () => {
    expect(reader().readFiles([])).toEqual({ connections: [] });
    home.file('.config/opencode/opencode.json', '{ "mcp": ');
    const repo = home.dir('repo');
    home.file('repo/opencode.json', { mcp: { servers: { local: { type: 'local', command: ['./tool'] } } } });
    const files = reader().readFiles([repo]);
    expect(files.error).toBe('AGENT_CONNECTIONS_FILE_UNREADABLE');
    expect(files.connections.map((c) => c.name)).toEqual(['local']);
  });

  it('reads the status words of the lines that name its servers', () => {
    const output = [
      '\u001b[32m●\u001b[0m  ✓ docs \u001b[2mconnected\u001b[0m',
      '●  ✗ grafana failed',
      '   Error: spawn npx ENOENT',
      '●  ○ off disabled',
      '●  ⚠ notion needs authentication',
      'documentation connected',
    ].join('\n');
    expect(Object.fromEntries(parseOpenCodeMcpList(output, ['docs', 'grafana', 'off', 'notion', 'missing']))).toEqual({ docs: 'connected', grafana: 'failed', off: 'off_in_agent', notion: 'needs_sign_in' });
    expect(parseOpenCodeMcpList('No MCP servers configured', ['docs']).size).toBe(0);
  });

  it("asks its own private server for the global servers' status, and only when there are some", async () => {
    const asked: string[] = [];
    const run = async (args: string[], cwd: string) => {
      asked.push(`${cwd} ${args.join(' ')}`);
      return { ok: true as const, output: '✓ docs connected', code: 0 };
    };
    expect((await reader().status({ connections: [] }, run)).statuses.size).toBe(0);
    home.file('.config/opencode/opencode.json', { mcp: { servers: { docs: { type: 'remote', url: 'https://docs.example' } } } });
    const files = reader().readFiles([]);
    expect((await reader().status(files, run)).statuses.get('opencode:user:docs')).toBe('connected');
    expect(asked).toEqual([`${home.root} mcp list --standalone`]);
    expect((await reader().status(files, async () => ({ ok: false, reason: 'timed_out' }))).error).toBe('AGENT_CONNECTIONS_STATUS_TIMED_OUT');
    expect((await reader().status(files, async () => ({ ok: false, reason: 'failed' }))).error).toBe('AGENT_CONNECTIONS_STATUS_FAILED');
  });
});
