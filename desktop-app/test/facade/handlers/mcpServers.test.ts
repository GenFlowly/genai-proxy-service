import fs from 'fs';
import { mcpServerHandlers } from '../../../src/facade/handlers/mcpServers';
import type { Handler } from '../../../src/facade/types';
import { call, expectShape, fakeRequest, proxyShape, tempStore } from './fakeRequest';

describe('the local MCP server handlers', () => {
  let t: ReturnType<typeof tempStore>;
  let h: Record<string, Handler>;
  const local = 'local';

  beforeEach(() => {
    t = tempStore();
    h = mcpServerHandlers(t.store);
  });
  afterEach(() => t.cleanup());

  it('creates, reads, changes and deletes a server in the proxy\'s shapes, with its name taken once', async () => {
    const created = await call(h['mcp.create'], { body: { name: ' GitHub ', command: ' npx ', args: ['-y', '@modelcontextprotocol/server-github'], secretNames: [' GITHUB_TOKEN ', 'GITHUB_TOKEN'] } });
    expect(created.status).toBe(201);
    expectShape(created.body, proxyShape('mcpServer'));
    const server = created.body as { id: string; name: string; command: string; secretNames: string[]; tools: unknown[]; toolsReportedAt: string | null };
    expect(server).toMatchObject({ name: 'GitHub', command: 'npx', secretNames: ['GITHUB_TOKEN'], tools: [], toolsReportedAt: null });
    expect(server.id).toMatch(/^lms_[0-9a-f]{32}$/);
    const taken = await call(h['mcp.create'], { body: { name: 'github', command: 'uvx', args: [], secretNames: [] } });
    expect(taken.status).toBe(409);
    expectShape(taken.body, proxyShape('error'));
    expect(taken.body).toMatchObject({ code: 'LOCAL_MCP_SERVER_NAME_TAKEN', params: { name: 'github' } });
    const list = await call(h['mcp.list']);
    expectShape(list.body, proxyShape('mcpServers'));
    expect((list.body as { servers: { id: string }[] }).servers.map((s) => s.id)).toEqual([server.id]);
    expect((await call(h['mcp.get'], {}, { serverId: server.id })).body).toEqual(server);
    expect(await call(h['mcp.get'], {}, { serverId: 'lms_nope' })).toMatchObject({ status: 404, body: { code: 'LOCAL_MCP_SERVER_NOT_FOUND', params: { id: 'lms_nope' } } });

    const tools = await call(h['mcp.setTools'], { method: 'PUT', body: { tools: [{ name: ' search ', description: 'd' }, { name: 'read' }] } }, { serverId: server.id });
    expectShape(tools.body, proxyShape('mcpServer'));
    expect(tools.body).toMatchObject({ tools: [{ name: 'search', description: 'd' }, { name: 'read', description: null }] });
    expect((tools.body as { toolsReportedAt: string | null }).toolsReportedAt).not.toBeNull();
    expect(await call(h['mcp.setTools'], { method: 'PUT', body: { tools: [{ name: '' }] } }, { serverId: server.id })).toMatchObject({ status: 400, body: { code: 'LOCAL_MCP_SERVER_TOOLS_INVALID' } });
    expect(await call(h['mcp.setTools'], { method: 'PUT', body: { tools: [{ name: 'x' }] } }, { serverId: 'lms_nope' })).toMatchObject({ status: 404 });

    const sameProgram = await call(h['mcp.update'], { method: 'PUT', body: { name: 'GitHub 2', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], secretNames: ['GITHUB_TOKEN', 'OTHER'] } }, { serverId: server.id });
    expect(sameProgram.body).toMatchObject({ name: 'GitHub 2', secretNames: ['GITHUB_TOKEN', 'OTHER'], tools: [{ name: 'search' }, { name: 'read' }] });
    const changed = await call(h['mcp.update'], { method: 'PUT', body: { name: 'GitHub 2', command: 'uvx', args: [], secretNames: [] } }, { serverId: server.id });
    expect(changed.body).toMatchObject({ command: 'uvx', tools: [], toolsReportedAt: null });
    const other = await call(h['mcp.create'], { body: { name: 'Other', command: 'x', args: [], secretNames: [] } });
    expect(await call(h['mcp.update'], { method: 'PUT', body: { name: 'other', command: 'x', args: [], secretNames: [] } }, { serverId: server.id })).toMatchObject({ status: 409 });
    expect(await call(h['mcp.update'], { method: 'PUT', body: { name: 'x', command: 'x', args: [], secretNames: [] } }, { serverId: 'lms_nope' })).toMatchObject({ status: 404 });

    t.store.savePreference(local, { scope: 'chat', id: 'c', level: 'edit', mcpServers: [{ kind: 'local', id: server.id }] });
    const deleted = await h['mcp.delete'](fakeRequest({ method: 'DELETE' }), { serverId: server.id });
    expect(deleted.status).toBe(204);
    expect(t.store.preference(local, 'chat', 'c')!.mcpServers).toEqual([]);
    expect(await call(h['mcp.delete'], { method: 'DELETE' }, { serverId: server.id })).toMatchObject({ status: 404 });
    expect((await call(h['mcp.list'])).body).toMatchObject({ servers: [{ id: (other.body as { id: string }).id }] });
    expect((await call(h['mcp.list'], { partition: 'cust_1' })).body).toEqual({ servers: [] });
  });

  it('refuses what the proxy refuses, and never repeats a secret name typed wrong', async () => {
    const bad = async (body: unknown) => call(h['mcp.create'], { body });
    expect(await bad({ name: '', command: 'x' })).toMatchObject({ status: 400, body: { code: 'LOCAL_MCP_SERVER_NAME_INVALID' } });
    expect(await bad({ name: 'x'.repeat(65), command: 'x' })).toMatchObject({ status: 400, body: { code: 'LOCAL_MCP_SERVER_NAME_INVALID' } });
    expect(await bad({ name: 'ok', command: ' ' })).toMatchObject({ status: 400, body: { code: 'LOCAL_MCP_SERVER_COMMAND_INVALID' } });
    expect(await bad({ name: 'ok', command: 'x', args: new Array(65).fill('a') })).toMatchObject({ status: 400, body: { code: 'LOCAL_MCP_SERVER_ARGS_INVALID' } });
    expect(await bad({ name: 'ok', command: 'x', args: [1] })).toMatchObject({ status: 400, body: { code: 'LOCAL_MCP_SERVER_ARGS_INVALID' } });
    const typedValue = await bad({ name: 'ok', command: 'x', secretNames: ['ghp_abcdef'] });
    expect(typedValue).toMatchObject({ status: 400, body: { code: 'LOCAL_MCP_SERVER_SECRET_NAME_INVALID', params: null } });
    expect(JSON.stringify(typedValue.body)).not.toContain('ghp_abcdef');
    expect(await bad({ name: 'ok', command: 'x', secretNames: new Array(33).fill(0).map((_, i) => `S${i}`) })).toMatchObject({ status: 400 });
    expect(await bad('nope')).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST_FORMAT' } });
    expect(t.store.localServers(local)).toEqual([]);
  });

  it('keeps no secret value: a decoy sent beside the names is nowhere in the database', async () => {
    const decoy = `decoy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const created = await call(h['mcp.create'], { body: { name: 'Planted', command: 'npx', args: ['server'], secretNames: ['GITHUB_TOKEN'], secretValues: { GITHUB_TOKEN: decoy }, GITHUB_TOKEN: decoy, env: { GITHUB_TOKEN: decoy } } });
    expect(created.status).toBe(201);
    expect(JSON.stringify(created.body)).not.toContain(decoy);
    await call(h['mcp.update'], { method: 'PUT', body: { name: 'Planted', command: 'npx', args: ['server'], secretNames: ['GITHUB_TOKEN'], values: [decoy] } }, { serverId: (created.body as { id: string }).id });
    t.store.raw('pragma wal_checkpoint(truncate)');
    const bytes = ['', '-wal'].filter((s) => fs.existsSync(`${t.file}${s}`)).map((s) => fs.readFileSync(`${t.file}${s}`, 'latin1')).join('');
    expect(bytes).toContain('GITHUB_TOKEN');
    expect(bytes).not.toContain(decoy);
  });
});
