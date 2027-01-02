import { thisDevice } from '../../src/connectors/device';
import { checkServerUrl, ConnectorCallError, renderHeaders } from '../../src/connectors/mcpRemote';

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
});

describe('this Mac', () => {
  it("is the runner's id and the host name without .local", () => {
    expect(thisDevice('r1', 'Neels-MacBook-Pro.local')).toEqual({ id: 'r1', name: 'Neels-MacBook-Pro' });
    expect(thisDevice('r1', 'studio')).toEqual({ id: 'r1', name: 'studio' });
    expect(thisDevice('r1', '.local')).toEqual({ id: 'r1', name: '.local' });
  });
});
