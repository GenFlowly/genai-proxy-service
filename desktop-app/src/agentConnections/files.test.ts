import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { PLANTED_SECRET, TestHome } from '../../test/helpers/agentHome';
import { mayOpen, NeverOpened, readConfig, readJsonObject } from './files';
import { harnessHomes } from './homes';
import { commandLine, folderKey, HIDDEN, redactedAddress } from './redact';

describe('what a reader may open', () => {
  let home: TestHome;
  beforeEach(() => {
    home = new TestHome();
  });
  afterEach(() => home.cleanup());

  it("refuses every agent's credential store, before touching the file", () => {
    for (const file of [
      '.claude/.credentials.json', '.codex/auth.json', '.local/share/opencode/auth.json', '.local/share/opencode/mcp-auth.json', '.config/opencode/service.json',
      'Library/Keychains/login.keychain-db', 'certs/client.pem',
    ]) {
      const target = home.file(file, { token: PLANTED_SECRET });
      expect(mayOpen(target)).toBe(false);
      expect(() => readConfig(target)).toThrow(NeverOpened);
    }
    expect(mayOpen(path.join(home.root, '.claude.json'))).toBe(true);
    expect(mayOpen(path.join(home.root, '.codex', 'config.toml'))).toBe(true);
  });

  it('reads only a regular file, up to the limit', () => {
    expect(readConfig(path.join(home.root, 'none.json'))).toEqual({ kind: 'missing' });
    expect(readConfig(home.dir('a-folder'))).toEqual({ kind: 'error', code: 'AGENT_CONNECTIONS_FILE_UNREADABLE' });
    const fifo = path.join(home.root, '.mcp.json');
    execFileSync('mkfifo', [fifo]);
    expect(readConfig(fifo)).toEqual({ kind: 'error', code: 'AGENT_CONNECTIONS_FILE_UNREADABLE' });
    const file = home.file('big.json', '{"a": "0123456789"}');
    expect(readConfig(file, 5)).toEqual({ kind: 'error', code: 'AGENT_CONNECTIONS_FILE_TOO_LARGE' });
    expect(readConfig(file)).toEqual({ kind: 'text', text: '{"a": "0123456789"}' });
  });

  it('takes a JSON object only', () => {
    expect(readJsonObject(home.file('list.json', '[1, 2]'))).toEqual({ kind: 'error', code: 'AGENT_CONNECTIONS_FILE_UNREADABLE' });
    expect(readJsonObject(home.file('null.json', 'null'))).toEqual({ kind: 'error', code: 'AGENT_CONNECTIONS_FILE_UNREADABLE' });
    expect(readJsonObject(home.file('ok.json', '{"a": 1}'))).toEqual({ kind: 'object', value: { a: 1 } });
  });

  it('reads an unreadable file as unreadable', () => {
    const file = home.file('locked.json', '{}');
    fs.chmodSync(file, 0o000);
    try {
      expect(readConfig(file)).toEqual({ kind: 'error', code: 'AGENT_CONNECTIONS_FILE_UNREADABLE' });
    } finally {
      fs.chmodSync(file, 0o600);
    }
  });
});

describe('hiding values', () => {
  it("hides secret-looking arguments' values and keeps everything else", () => {
    expect(commandLine('npx', ['-y', 'mcp-remote', 'https://x', '--header', `Authorization: Bearer ${PLANTED_SECRET}`, '--api-key', PLANTED_SECRET, `--token=${PLANTED_SECRET}`, `GITHUB_TOKEN=${PLANTED_SECRET}`, '--port', '8080', 'TEAM=a']))
      .toEqual({ program: 'npx', args: ['-y', 'mcp-remote', 'https://x', '--header', `Authorization: ${HIDDEN}`, '--api-key', HIDDEN, `--token=${HIDDEN}`, `GITHUB_TOKEN=${HIDDEN}`, '--port', '8080', 'TEAM=a'] });
  });

  it("hides an address's user info and secret-looking query values", () => {
    expect(redactedAddress(`https://me:${PLANTED_SECRET}@mcp.example.com/mcp?api_key=${PLANTED_SECRET}&project_ref=abc`)).toBe(`https://mcp.example.com/mcp?api_key=${HIDDEN}&project_ref=abc`);
    expect(redactedAddress('https://mcp.linear.app/mcp')).toBe('https://mcp.linear.app/mcp');
    expect(redactedAddress('not a url')).toBe('not a url');
    expect(redactedAddress(`me:${PLANTED_SECRET}@host`)).toBe(HIDDEN);
  });

  it("keys a folder by a hash, never its path", () => {
    expect(folderKey('/Users/someone/code')).toMatch(/^[0-9a-f]{12}$/);
    expect(folderKey('/Users/someone/code')).toBe(folderKey('/Users/someone/code'));
    expect(folderKey('/Users/someone/code')).not.toBe(folderKey('/Users/someone/other'));
  });
});

describe("the agents' folders", () => {
  it('are the defaults under the home folder, moved only by absolute values of the variables the agents honour', () => {
    expect(harnessHomes({}, '/h')).toEqual({
      home: '/h', claudeConfigDir: '/h/.claude', claudeJson: '/h/.claude.json', codexHome: '/h/.codex',
      opencodeConfigDir: '/h/.config/opencode', opencodeDataDir: '/h/.local/share/opencode', opencodeConfigFile: null,
    });
    expect(harnessHomes({ CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/x', XDG_CONFIG_HOME: '/cfg', XDG_DATA_HOME: '/data', OPENCODE_CONFIG: '/o.json' }, '/h')).toEqual({
      home: '/h', claudeConfigDir: '/c', claudeJson: '/c/.claude.json', codexHome: '/x',
      opencodeConfigDir: '/cfg/opencode', opencodeDataDir: '/data/opencode', opencodeConfigFile: '/o.json',
    });
    expect(harnessHomes({ CLAUDE_CONFIG_DIR: 'relative' }, '/h').claudeJson).toBe('/h/.claude.json');
    expect(harnessHomes({ CLAUDE_CONFIG_DIR: '/c' }, '/h', true).claudeJson).toBe('/h/.claude.json');
  });
});
