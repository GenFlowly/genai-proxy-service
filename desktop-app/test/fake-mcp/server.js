/*
 * A local MCP server for tests, over stdio. `secret_present` says whether FAKE_TOKEN reached its
 * environment (never the value), `echo` returns its text, and `fail` returns an error result.
 *
 *   node test/fake-mcp/server.js
 */
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const server = new Server({ name: 'fake-local', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'secret_present', description: 'Says whether FAKE_TOKEN is set.', inputSchema: { type: 'object', properties: {} } },
    { name: 'echo', description: 'Returns its text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
    { name: 'fail', description: 'Always fails.', inputSchema: { type: 'object', properties: {} } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  if (name === 'secret_present') {
    const token = process.env.FAKE_TOKEN;
    return { content: [{ type: 'text', text: token ? `FAKE_TOKEN is set (${token.length} characters)` : 'FAKE_TOKEN is not set' }] };
  }
  if (name === 'echo') return { content: [{ type: 'text', text: String(args.text ?? '') }] };
  return { content: [{ type: 'text', text: 'it failed' }], isError: true };
});
void server.connect(new StdioServerTransport());
