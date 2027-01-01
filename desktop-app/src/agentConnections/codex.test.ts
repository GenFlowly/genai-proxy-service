import { PLANTED_SECRET, TestHome } from '../../test/helpers/agentHome';
import { codexReader, parseCodexMcpList } from './codex';
import { agentHomes } from '../agentHomes';

/** `codex mcp list --json` as Codex 0.177.4 prints it (recorded, names changed): note the env values in `transport`. */
const RECORDED_JSON = JSON.stringify([
  { name: 'local1', enabled: true, disabled_reason: null, transport: { type: 'stdio', command: '/bin/cat', args: ['-u'], env: { SECRET_Y: PLANTED_SECRET }, env_vars: [], cwd: null }, auth_status: 'unsupported' },
  { name: 'off1', enabled: false, disabled_reason: null, transport: { type: 'stdio', command: '/bin/echo', args: [], env: null }, auth_status: 'unsupported' },
  { name: 'remote1', enabled: true, disabled_reason: null, transport: { type: 'streamable_http', url: 'https://mcp.linear.app/mcp' }, auth_status: 'not_logged_in' },
  { name: 'remote2', enabled: true, disabled_reason: null, transport: { type: 'streamable_http', url: 'https://mcp.sentry.dev/mcp', bearer_token_env_var: 'SENTRY_TOK' }, auth_status: 'bearer_token' },
  { name: 'oauth1', enabled: true, disabled_reason: null, transport: { type: 'streamable_http', url: 'https://mcp.notion.com/mcp' }, auth_status: 'o_auth' },
  { name: 'policy1', enabled: false, disabled_reason: 'requirements', transport: { type: 'stdio', command: 'x' }, auth_status: 'unsupported' },
], null, 2);

const CONFIG = `
model = "gpt-5.4"

[mcp_servers.local1]
command = "/bin/cat"
args = ["-u", "--token", "${PLANTED_SECRET}"]
env = { SECRET_Y = "${PLANTED_SECRET}" }
env_vars = ["PASSED_THROUGH"]

[mcp_servers.remote1]
url = "https://mcp.linear.app/mcp"

[mcp_servers.remote2]
url = "https://mcp.sentry.dev/mcp"
bearer_token_env_var = "SENTRY_TOK"
http_headers = { "X-Team" = "${PLANTED_SECRET}" }

[mcp_servers.off1]
command = "/bin/echo"
enabled = false
`;

describe("Codex's connections (UA-954)", () => {
  let home: TestHome;
  beforeEach(() => {
    home = new TestHome();
  });
  afterEach(() => home.cleanup());

  const reader = () => codexReader(agentHomes({}, home.root));

  it('reads its config.toml: command lines, addresses and the names of variables and headers, never a value', () => {
    home.file('.codex/config.toml', CONFIG);
    home.file('.codex/auth.json', { tokens: { access_token: PLANTED_SECRET } });
    const files = reader().readFiles([]);
    expect(files.error).toBeUndefined();
    expect(files.connections).toEqual([
      expect.objectContaining({ id: 'codex:user:local1', kind: 'mac', command: { program: '/bin/cat', args: ['-u', '--token', '<hidden>'] }, envNames: ['SECRET_Y', 'PASSED_THROUGH'], status: 'not_checked' }),
      expect.objectContaining({ id: 'codex:user:remote1', kind: 'remote', address: 'https://mcp.linear.app/mcp', envNames: [], headerNames: [] }),
      expect.objectContaining({ id: 'codex:user:remote2', envNames: ['SENTRY_TOK'], headerNames: ['X-Team'] }),
      expect.objectContaining({ id: 'codex:user:off1', status: 'off_in_agent' }),
    ]);
    expect(JSON.stringify(files)).not.toContain(PLANTED_SECRET);
  });

  it('honours CODEX_HOME', () => {
    const moved = home.dir('elsewhere');
    home.file('elsewhere/config.toml', '[mcp_servers.moved]\nurl = "https://moved.example"\n');
    expect(codexReader(agentHomes({ CODEX_HOME: moved }, home.root)).readFiles([]).connections.map((c) => c.name)).toEqual(['moved']);
  });

  it('has nothing and no error without a config, and reports a malformed or huge one', () => {
    expect(reader().readFiles([])).toEqual({ connections: [] });
    home.file('.codex/config.toml', '[mcp_servers.half\nurl = "https://x"\n[mcp_servers.ok]\nurl = "https://ok.example"\n');
    const malformed = reader().readFiles([]);
    expect(malformed.error).toBe('AGENT_CONNECTIONS_FILE_UNREADABLE');
    home.file('.codex/config.toml', `# ${'x'.repeat(17 * 1024 * 1024)}\n`);
    expect(reader().readFiles([]).error).toBe('AGENT_CONNECTIONS_FILE_TOO_LARGE');
  });

  it("takes each server's status from `codex mcp list --json`, and only its name, switch and sign-in", async () => {
    const listed = parseCodexMcpList(`Some banner\n${RECORDED_JSON}`)!;
    expect(Object.fromEntries(listed)).toEqual({ local1: 'not_checked', off1: 'off_in_agent', remote1: 'needs_sign_in', remote2: 'not_checked', oauth1: 'connected', policy1: 'blocked_by_policy' });
    expect(JSON.stringify([...listed])).not.toContain(PLANTED_SECRET);
    expect(parseCodexMcpList('not json')).toBeNull();
    expect(parseCodexMcpList('[{"broken"')).toBeNull();
    expect(parseCodexMcpList('{"a": 1} [1')).toBeNull();
  });

  it('asks its status command once, in the home folder, and only when it has servers', async () => {
    const asked: string[] = [];
    const run = async (args: string[], cwd: string) => {
      asked.push(`${cwd} ${args.join(' ')}`);
      return { ok: true as const, output: RECORDED_JSON, code: 0 };
    };
    expect((await reader().status({ connections: [] }, run)).statuses.size).toBe(0);
    expect(asked).toEqual([]);
    home.file('.codex/config.toml', CONFIG);
    const files = reader().readFiles([]);
    const status = await reader().status(files, run);
    expect(asked).toEqual([`${home.root} mcp list --json`]);
    expect(status.statuses.get('codex:user:remote1')).toBe('needs_sign_in');
    expect((await reader().status(files, async () => ({ ok: true, output: 'garbage', code: 1 }))).error).toBe('AGENT_CONNECTIONS_STATUS_FAILED');
    expect((await reader().status(files, async () => ({ ok: false, reason: 'timed_out' }))).error).toBe('AGENT_CONNECTIONS_STATUS_TIMED_OUT');
    expect((await reader().status(files, async () => ({ ok: false, reason: 'failed' }))).error).toBe('AGENT_CONNECTIONS_STATUS_FAILED');
  });
});
