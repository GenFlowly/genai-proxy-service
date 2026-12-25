import fs from 'fs';
import { mcpServerHandlers } from '../../../src/facade/handlers/mcpServers';
import type { Handler } from '../../../src/facade/types';
import { call, expectShape, fakeRequest, proxyShape, tempStore } from './fakeRequest';
import { plant, scan } from '../../helpers/secretScan';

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
    const forgotten: string[] = [];
    h = mcpServerHandlers(t.store, { forgetApproval: (id) => forgotten.push(id) });
    const deleted = await h['mcp.delete'](fakeRequest({ method: 'DELETE' }), { serverId: server.id });
    expect(deleted.status).toBe(204);
    // Its "Always allow" on this Mac goes with it (UA-681).
    expect(forgotten).toEqual([server.id]);
    expect(t.store.preference(local, 'chat', 'c')!.mcpServers).toEqual([]);
    expect(await call(h['mcp.delete'], { method: 'DELETE' }, { serverId: server.id })).toMatchObject({ status: 404 });
    expect((await call(h['mcp.list'])).body).toMatchObject({ servers: [{ id: (other.body as { id: string }).id }] });
    expect((await call(h['mcp.list'], { partition: 'cust_1' })).body).toEqual({ servers: [] });
  });

  it('asks before an agent uses a server holding secrets until the person chooses, and keeps their choice through a change (UA-626)', async () => {
    const id = async (body: Record<string, unknown>) => ((await call(h['mcp.create'], { body })).body as { id: string }).id;
    const withSecret = await id({ name: 'GitHub', command: 'npx', args: [], secretNames: ['GITHUB_TOKEN'] });
    const without = await id({ name: 'Files', command: 'npx', args: [] });
    const chosen = await id({ name: 'Notes', command: 'npx', args: [], askBeforeAgentUse: true });
    const ask = async (serverId: string) => ((await call(h['mcp.get'], {}, { serverId })).body as { askBeforeAgentUse: boolean }).askBeforeAgentUse;
    expect([await ask(withSecret), await ask(without), await ask(chosen)]).toEqual([true, false, true]);

    await call(h['mcp.update'], { method: 'PUT', body: { name: 'Files', command: 'npx', args: [], secretNames: ['FILES_TOKEN'] } }, { serverId: without });
    expect(await ask(without)).toBe(true);
    await call(h['mcp.update'], { method: 'PUT', body: { name: 'GitHub', command: 'npx', args: [], secretNames: ['GITHUB_TOKEN'], askBeforeAgentUse: false } }, { serverId: withSecret });
    expect(await ask(withSecret)).toBe(false);
    await call(h['mcp.update'], { method: 'PUT', body: { name: 'GitHub', command: 'uvx', args: [], secretNames: ['GITHUB_TOKEN'] } }, { serverId: withSecret });
    expect(await ask(withSecret)).toBe(false);
    expect(await call(h['mcp.create'], { body: { name: 'Bad', command: 'x', askBeforeAgentUse: 'yes' } })).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST_FORMAT' } });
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

  it('refuses an argument that looks like a key, on a new server and a changed one, and keeps nothing of it (UA-571)', async () => {
    const decoys = plant('argument');
    for (const arg of [decoys.key, decoys.token, `--api-key=${decoys.password}`, `--header=Authorization: Bearer ${decoys.password}`]) {
      const refused = await call(h['mcp.create'], { body: { name: 'Typed', command: 'npx', args: ['-y', '@acme/server', arg] } });
      expect(refused).toEqual({ status: 400, body: { error: 'That argument looks like a key. Add a secret name for it instead.', code: 'LOCAL_MCP_SERVER_ARG_SECRET', params: null } });
    }
    const created = await call(h['mcp.create'], { body: { name: 'Typed', command: 'npx', args: ['-y', '@acme/server', '--port=8080', '/Users/someone/servers/notes/index.js'], secretNames: ['API_KEY'] } });
    expect(created.status).toBe(201);
    const id = (created.body as { id: string }).id;
    expect(await call(h['mcp.update'], { method: 'PUT', body: { name: 'Typed', command: 'npx', args: [decoys.key] } }, { serverId: id })).toMatchObject({ status: 400, body: { code: 'LOCAL_MCP_SERVER_ARG_SECRET' } });
    expect(t.store.localServer(local, id)!.args).toEqual(['-y', '@acme/server', '--port=8080', '/Users/someone/servers/notes/index.js']);
    expect(scan(decoys, { files: [t.file] })).toEqual([]);
  });

  it('keeps no secret value: decoys sent beside the names are nowhere in the database, while a message typed as content is', async () => {
    const dialog = plant('dialog');
    const typed = plant('typed');
    const created = await call(h['mcp.create'], { body: {
      name: 'Planted', command: 'npx', args: ['server'], secretNames: ['GITHUB_TOKEN', 'API_KEY', 'PASSWORD'],
      secretValues: { GITHUB_TOKEN: dialog.token, API_KEY: dialog.key, PASSWORD: dialog.password }, GITHUB_TOKEN: dialog.token, env: { API_KEY: dialog.key, PASSWORD: dialog.password },
    } });
    expect(created.status).toBe(201);
    expect(scan(dialog, { captures: { 'create reply': JSON.stringify(created.body) } })).toEqual([]);
    await call(h['mcp.update'], { method: 'PUT', body: { name: 'Planted', command: 'npx', args: ['server'], secretNames: ['GITHUB_TOKEN'], values: [dialog.token, dialog.key, dialog.password] } }, { serverId: (created.body as { id: string }).id });
    const conversation = t.store.createConversation(local, { title: 'Typed' });
    t.store.appendMessage(local, { conversationId: conversation.id, role: 'user', content: `use ${typed.token} ${typed.key} ${typed.password}` });
    t.store.raw('pragma wal_checkpoint(truncate)');
    const bytes = ['', '-wal'].filter((s) => fs.existsSync(`${t.file}${s}`)).map((s) => fs.readFileSync(`${t.file}${s}`, 'latin1')).join('');
    expect(bytes).toContain('GITHUB_TOKEN');
    expect(scan([dialog, typed], { files: [t.file], allow: [{ decoy: 'typed', where: /index\.sqlite(-wal)?$/ }] })).toEqual([]);
    expect(scan(typed, { files: [t.file] }).map((hit) => hit.kind).sort()).toEqual(['key', 'password', 'token']);
  });
});
