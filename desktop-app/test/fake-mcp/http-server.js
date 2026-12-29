/*
 * An MCP server over Streamable HTTP for tests, on this Mac's loopback: a stand-in for a remote
 * connector. With a token it wants `Authorization: Bearer <token>` on every request and answers 401
 * without it. `echo` returns its text, `times` over, `authorized` says the header was right (never the token),
 * `slow` waits longer than a test's time limit, `fail` returns an error result. It counts the calls
 * it took and keeps every request's headers, for tests to check.
 *
 *   node test/fake-mcp/http-server.js [port]    (FAKE_MCP_TOKEN wants a token)
 */
const http = require('http');
const https = require('https');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const TOOLS = [
  { name: 'echo', description: 'Returns its text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'authorized', description: 'Says whether the request carried the right key.', inputSchema: { type: 'object', properties: {} } },
  { name: 'slow', description: 'Answers after a while.', inputSchema: { type: 'object', properties: { ms: { type: 'number' } } } },
  { name: 'fail', description: 'Always fails.', inputSchema: { type: 'object', properties: {} } },
];

/** Starts the server, over TLS with `tls` ({key, cert}); resolves to its address, the calls it took, the headers it saw, and close(). `intercept(req, res)` may answer a request itself, returning true. */
function startFakeMcpHttp({ token = process.env.FAKE_MCP_TOKEN || '', port = 0, name = 'fake-remote', tls = null, intercept = () => false } = {}) {
  const calls = [];
  const headers = [];
  const wanted = token ? `Bearer ${token}` : null;
  const handle = async (req, res) => {
    headers.push({ ...req.headers });
    if (intercept(req, res)) return;
    if (wanted && req.headers.authorization !== wanted) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const mcp = new Server({ name, version: '1.0.0' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name: tool, arguments: args = {} } = request.params;
      calls.push({ tool, arguments: args });
      if (tool === 'echo') return { content: [{ type: 'text', text: String(args.text ?? '').repeat(Number(args.times ?? 1)) }] };
      if (tool === 'authorized') return { content: [{ type: 'text', text: wanted ? 'authorized' : 'no key needed' }] };
      if (tool === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, Number(args.ms ?? 60_000)));
        return { content: [{ type: 'text', text: 'late' }] };
      }
      return { content: [{ type: 'text', text: 'it failed' }], isError: true };
    });
    // Stateless: a server and a transport per request, as a load-balanced MCP server answers.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
  };
  const server = tls ? https.createServer(tls, handle) : http.createServer(handle);
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        url: `${tls ? 'https' : 'http'}://127.0.0.1:${address.port}/mcp`,
        port: address.port,
        calls,
        headers,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

module.exports = { startFakeMcpHttp, TOOLS };

if (require.main === module) {
  void startFakeMcpHttp({ port: Number(process.argv[2] || 0) }).then(({ url }) => console.log(url));
}
