import { thisDevice } from '../../src/connectors/device';
import { callRemoteTool, checkServerUrl, connectRemote, ConnectorCallError, discoverTools, flattenContent, renderHeaders } from '../../src/connectors/mcpRemote';
import { availableId, connectorNameFrom, labelFor, specSlugFor } from '../../src/connectors/names';
import { plant } from '../helpers/secretScan';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startFakeMcpHttp } = require('../fake-mcp/http-server.js') as { startFakeMcpHttp(options?: { token?: string }): Promise<{ url: string; calls: { tool: string }[]; headers: Record<string, string>[]; close(): Promise<void> }> };

const codeOf = (work: () => unknown): string | null => {
  try {
    work();
    return null;
  } catch (error) {
    return error instanceof ConnectorCallError ? `${error.code} ${JSON.stringify(error.params)}` : String(error);
  }
};

describe("an MCP server's address", () => {
  it('is https only, as the cloud refuses anything else; a test may use http on the loopback', () => {
    expect(checkServerUrl(' https://mcp.deepwiki.com/mcp ').href).toBe('https://mcp.deepwiki.com/mcp');
    expect(codeOf(() => checkServerUrl('http://mcp.example.com/mcp'))).toBe('UNSAFE_REQUEST_NOT_HTTPS {"scheme":"http"}');
    expect(codeOf(() => checkServerUrl('mcp.example.com/mcp'))).toBe('UNSAFE_REQUEST_NO_SCHEME {}');
    expect(codeOf(() => checkServerUrl('https://'))).toBe('UNSAFE_REQUEST_URL_NO_HOST {}');
    expect(codeOf(() => checkServerUrl('http://127.0.0.1:9/mcp'))).toBe('UNSAFE_REQUEST_NOT_HTTPS {"scheme":"http"}');
    expect(checkServerUrl('http://127.0.0.1:9/mcp', true).port).toBe('9');
    expect(codeOf(() => checkServerUrl('http://example.com/mcp', true))).toBe('UNSAFE_REQUEST_NOT_HTTPS {"scheme":"http"}');
  });

  it("fills a header's {{credential.x}} from the key at hand, and refuses arguments, missing keys and injection", () => {
    expect(renderHeaders({ Authorization: 'Bearer {{credential.token}}', Accept: 'application/json', Host: 'x' }, { token: 'abc' })).toEqual({ Authorization: 'Bearer abc', Accept: 'application/json' });
    expect(codeOf(() => renderHeaders({ Authorization: 'Bearer {{credential.token}}' }, {}))).toBe('TEMPLATE_CREDENTIAL_MISSING {"name":"credential.token"}');
    expect(codeOf(() => renderHeaders({ 'X-Q': '{{args.q}}' }, {}))).toBe('TEMPLATE_ARGUMENT_MISSING {"name":"args.q"}');
    expect(codeOf(() => renderHeaders({ 'X-Q': '{{nope.q}}' }, {}))).toBe('TEMPLATE_UNRESOLVED_PLACEHOLDER {"example":"{{...}}","opener":"{{"}');
    expect(codeOf(() => renderHeaders({ '{{credential.x}}': 'v' }, { x: '1' }))).toBe('TEMPLATE_NAME_TEMPLATED {"name":"{{credential.x}}"}');
    expect(codeOf(() => renderHeaders({ 'X-K': '{{credential.k}}' }, { k: 'a\r\nEvil: 1' }))).toBe('UNSAFE_REQUEST_HEADER_NEWLINE {"header":"X-K"}');
  });

  it('flattens a result as the retrieval server does: text kept, anything else named', () => {
    expect(flattenContent([{ type: 'text', text: 'a' }, { type: 'image', data: 'x' }, { type: 'text', text: 'b' }])).toBe('a\n[image content omitted]\nb');
    expect(flattenContent(null)).toBe('');
    expect(flattenContent('plain')).toBe('plain');
  });
});

describe('a server reached by its address (Streamable HTTP)', () => {
  const decoys = plant('remote');
  let server: Awaited<ReturnType<typeof startFakeMcpHttp>>;
  beforeEach(async () => {
    server = await startFakeMcpHttp({ token: decoys.token });
  });
  afterEach(async () => server.close());

  it("lists its tools with the key in the header, keeps each one's schema and cuts nothing else", async () => {
    const url = checkServerUrl(server.url, true);
    const found = await discoverTools(url, { Authorization: `Bearer ${decoys.token}` }, { allowLoopbackHttp: true });
    expect(found.serverName).toBe('fake-remote');
    expect(found.tools.map((t) => t.name)).toEqual(['echo', 'authorized', 'slow', 'fail']);
    expect(found.tools[0]).toEqual({ name: 'echo', description: 'Returns its text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } });
    expect(server.headers.every((h) => h.authorization === `Bearer ${decoys.token}`)).toBe(true);
  });

  it('is refused without the key, and calls a tool on one connection, an error result said as one', async () => {
    const url = checkServerUrl(server.url, true);
    await expect(discoverTools(url, {}, { allowLoopbackHttp: true })).rejects.toThrow();
    const client = await connectRemote(url, { Authorization: `Bearer ${decoys.token}` });
    try {
      expect(await callRemoteTool(client, 'echo', { text: 'hello' })).toEqual({ text: 'hello', isError: false });
      expect(await callRemoteTool(client, 'authorized', {})).toEqual({ text: 'authorized', isError: false });
      expect(await callRemoteTool(client, 'fail', {})).toEqual({ text: 'it failed', isError: true });
      await expect(callRemoteTool(client, 'slow', { ms: 2_000 }, 200)).rejects.toThrow(/timed out/i);
    } finally {
      await client.close();
    }
    expect(server.calls.map((c) => c.tool)).toEqual(['echo', 'authorized', 'fail', 'slow']);
  });
});

describe("a connector's name, label and id, as the cloud derives them", () => {
  it('labels by host and names by label, else host, inside the tool name regex', () => {
    expect(labelFor('https://www.example.com:8443/mcp')).toBe('example.com');
    expect(labelFor('https://user@mcp.deepwiki.com/mcp')).toBe('mcp.deepwiki.com');
    expect(connectorNameFrom('DeepWiki', 'https://mcp.deepwiki.com/mcp')).toBe('deepwiki');
    expect(connectorNameFrom('My GitHub (work)', 'https://x.com')).toBe('my_github_work');
    expect(connectorNameFrom('42', 'https://mcp.deepwiki.com/mcp')).toBe('mcp_42');
    expect(connectorNameFrom(labelFor('https://mcp.deepwiki.com/mcp'), 'https://mcp.deepwiki.com/mcp')).toBe('mcp_deepwiki_com');
    expect(connectorNameFrom('', 'https://mcp.deepwiki.com/mcp')).toBe('mcp');
    expect(connectorNameFrom('!', '')).toBe('mcp');
  });

  it("slugs a spec's address with a digest, the same every time", () => {
    const slug = specSlugFor('https://api.example.com/openapi.json');
    expect(slug).toMatch(/^api-example-com-openapi-json-[0-9a-f]{8}$/);
    expect(specSlugFor(' https://api.example.com/openapi.json ')).toBe(slug);
    expect(specSlugFor('https://api.example.com/other.json')).not.toBe(slug);
    expect(specSlugFor('https://')).toMatch(/^spec-[0-9a-f]{8}$/);
  });

  it('keeps an id for the same address and gives another address the first free variant', () => {
    const taken: Record<string, string> = { deepwiki: 'https://mcp.deepwiki.com/mcp', deepwiki_2: 'https://other.example/mcp' };
    const refOf = (id: string) => taken[id] ?? null;
    expect(availableId('deepwiki', 'https://mcp.deepwiki.com/mcp', refOf, '_')).toBe('deepwiki');
    expect(availableId('deepwiki', 'https://third.example/mcp', refOf, '_')).toBe('deepwiki_3');
    expect(availableId('fresh', 'https://x', refOf, '_')).toBe('fresh');
    expect(availableId('a-b', 'https://x', () => 'https://y', '-')).toBeNull();
  });
});

describe('this Mac', () => {
  it("is the runner's id and the host name without .local", () => {
    expect(thisDevice('r1', 'Neels-MacBook-Pro.local')).toEqual({ id: 'r1', name: 'Neels-MacBook-Pro' });
    expect(thisDevice('r1', 'studio')).toEqual({ id: 'r1', name: 'studio' });
    expect(thisDevice('r1', '.local')).toEqual({ id: 'r1', name: '.local' });
  });
});
