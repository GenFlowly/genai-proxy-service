import { localServers, parseServerKey, serverKey, serverOptions } from './mcpServers';

const ok = (body: unknown) => ({ status: 200, body });

describe('the MCP servers a coding agent may be allowed', () => {
  it("lists the account's MCP connectors and local servers by name, leaving out OpenAPI connectors", () => {
    const options = serverOptions(
      ok({ connectors: [{ id: 'deepwiki', kind: 'mcp', label: 'mcp.deepwiki.com' }, { id: 'stripe', kind: 'openapi', label: 'Stripe' }, { id: 'lms_1', kind: 'local', label: 'Browser' }] }),
      ok({ servers: [{ id: 'lms_1', name: 'Browser', command: 'npx', args: ['pw'], secretNames: ['TOKEN'] }] }),
    );
    expect(options).toEqual([
      { kind: 'local', id: 'lms_1', name: 'Browser', hasSecrets: true },
      { kind: 'connector', id: 'deepwiki', name: 'mcp.deepwiki.com' },
    ]);
  });

  it('leaves out a list that could not be read, and anything malformed', () => {
    expect(serverOptions({ status: 503, body: null }, ok({ servers: [{ id: 'x' }, { id: 'lms_2', name: 'DB', command: 'db-mcp' }] })))
      .toEqual([{ kind: 'local', id: 'lms_2', name: 'DB' }]);
    expect(localServers(ok({ servers: [{ id: 'lms_2', name: 'DB', command: 'db-mcp' }] })))
      .toEqual([{ kind: 'local', id: 'lms_2', name: 'DB', command: 'db-mcp', args: [], secretNames: [] }]);
  });

  it('reads and writes a server key', () => {
    expect(parseServerKey('connector:deepwiki')).toEqual({ kind: 'connector', id: 'deepwiki' });
    expect(parseServerKey('local:lms:1')).toEqual({ kind: 'local', id: 'lms:1' });
    expect(parseServerKey('remote:x')).toBeNull();
    expect(parseServerKey('local:')).toBeNull();
    expect(serverKey({ kind: 'local', id: 'lms_1' })).toBe('local:lms_1');
  });
});
