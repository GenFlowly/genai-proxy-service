import { holdsPlainSecret, redactForLog } from '../../src/connectors/credentialHeaders';
import { plant } from '../helpers/secretScan';

/** The proxy's rules (CredentialHeaders.holdsPlainSecret, SecretRedaction.redactLog), as its own tests hold them. */
describe('text that spells a key out', () => {
  const decoys = plant();

  it('a credential header must name a {{credential.…}}; any other header may hold anything but a key', () => {
    expect(holdsPlainSecret('Authorization', 'Bearer {{credential.token}}')).toBe(false);
    expect(holdsPlainSecret('authorization', 'Basic abc')).toBe(true);
    expect(holdsPlainSecret(' X-API-Key ', 'abc')).toBe(true);
    expect(holdsPlainSecret('Cookie', 'session=1')).toBe(true);
    expect(holdsPlainSecret('Accept', 'application/json')).toBe(false);
    expect(holdsPlainSecret('X-Custom', `Bearer ${decoys.token}`)).toBe(true);
    expect(holdsPlainSecret('Authorization', `Bearer {{credential.token}} ${decoys.key}`)).toBe(true);
  });

  it("refuses a local server's argument that holds a key, and lets ordinary ones through", () => {
    for (const arg of [decoys.key, decoys.token, `--api-key=${decoys.password}`, `token=${decoys.password}`, `https://api.example.com/x?api_key=${decoys.password}`, 'Bearer abc.def.ghi',
      ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'), ['eyJhbGciOiJIUzI1', 'eyJzdWIiOiIxMjM0', 'dozjgNryP4J3jVmNHl0w5N'].join('.'), 'sk-ab***yz9']) {
      expect([arg.slice(0, 12), holdsPlainSecret('', arg)]).toEqual([arg.slice(0, 12), true]);
    }
    for (const arg of ['-y', '@modelcontextprotocol/server-github', '--port=8080', '/Users/someone/servers/notes/index.js', 'run', '--stdio',
      '3fa85f64-5717-4562-b3fc-2c963f66afa6', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', 'invalid_request_error', '**bold**', '{{credential.token}}']) {
      expect([arg, holdsPlainSecret('', arg)]).toEqual([arg, false]);
    }
  });

  it('judges a file path one segment at a time, so a digit in a folder name is no key but a key in a segment still is (UA-649)', () => {
    for (const arg of ['/Users/john2/Projects/mcp/server.js', '/Users/nk/workplace/gps-i9-int/desktop-app/test/fake-mcp/server.js', '~/Code/Agent2/servers/Notes/index.js', './build-2024/Server/index.js']) {
      expect([arg, holdsPlainSecret('', arg)]).toEqual([arg, false]);
    }
    expect(holdsPlainSecret('', `/Users/john2/.keys/${decoys.key}`)).toBe(true);
    expect(holdsPlainSecret('', `/tmp/${decoys.token}/server.js`)).toBe(true);
  });

  it('masks for a log line only what looks like a key, and says nothing changed otherwise', () => {
    expect(redactForLog('plain words here')).toBeNull();
    expect(redactForLog('')).toBeNull();
    expect(redactForLog(`key ${decoys.key} rejected`)).toBe('key [redacted] rejected');
    expect(redactForLog('Authorization: Bearer abc')).toBe('Authorization: [redacted]');
    expect(redactForLog('a run_0123456789abcdef0123456789abcdef id')).toBeNull();
    expect(redactForLog('A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8')).toBe('[redacted]');
  });
});
