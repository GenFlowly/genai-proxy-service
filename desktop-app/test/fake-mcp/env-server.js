/*
 * A local MCP server for tests, over stdio: `env_names` answers the names of the variables it was
 * started with (never their values), one per line, sorted.
 *
 *   node test/fake-mcp/env-server.js
 */
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const server = new Server({ name: 'fake-env', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: 'env_names', description: 'Names the variables it was started with.', inputSchema: { type: 'object', properties: {} } }],
}));
server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: 'text', text: Object.keys(process.env).sort().join('\n') }],
}));
void server.connect(new StdioServerTransport());
