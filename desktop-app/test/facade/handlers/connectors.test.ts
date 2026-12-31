import crypto from 'crypto';
import { isForward } from '../../../src/facade/handlers/agentNeeds';
import { connectorHandlers, ConnectorHandlerDeps } from '../../../src/facade/handlers/connectors';
import { serverCall, type ServerCall } from '../../../src/facade/forward';
import type { Handler, HostIdentity } from '../../../src/facade/types';
import { SEALING_ALGORITHM, sealingAad, vectorDbAad, vendorKeyAad } from '../../../src/connectors/sealing';
import { mcpSecrets, MemoryVault } from '../../../src/runner/secrets';
import { fakeFetch, lookup } from '../../connectors/fakeNetwork';
import { addressGate } from '../../helpers/addressGate';
import { connectorKeys } from '../../helpers/connectorKeys';
import { NAS_ADDRESS, PrivateMcp, startPrivateMcp } from '../../helpers/privateServer';
import { plant, scan } from '../../helpers/secretScan';
import { call, fakeRequest, FakeRequestInit, tempStore } from './fakeRequest';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startFakeMcpHttp } = require('../../fake-mcp/http-server.js') as { startFakeMcpHttp(options?: { token?: string }): Promise<{ url: string; calls: { tool: string }[]; close(): Promise<void> }> };

const DEVICE = { id: 'runner-1', name: 'Studio' };
const SIGNED_IN = { mode: 'signedIn', user: { id: 'cus_1', name: 'Neel' } } satisfies HostIdentity;
const MCP_AUTH = { Authorization: 'Bearer {{credential.token}}' };

/** Our API as the handlers see it: canned answers by method and path, every call kept. */
function fakeServer(answers: Record<string, (body: unknown) => Response | null>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const server: ServerCall = async (account, method, path, body) => {
    expect(account).toBe(SIGNED_IN.user.id);
    calls.push({ method, path, body });
    const answer = answers[`${method} ${path}`];
    return answer ? answer(body) : new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 });
  };
  return { server, calls };
}

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('the connector routes on this Mac (P-UA-41, UA-568)', () => {
  let t: ReturnType<typeof tempStore>;
  let vault: MemoryVault;
  let handlers: Record<string, Handler>;
  const logs: { event: string; fields: unknown }[] = [];
  const build = (extra: Partial<ConnectorHandlerDeps> = {}) =>
    connectorHandlers(t.store, { device: DEVICE, keys: connectorKeys(vault), localSecrets: mcpSecrets(vault), addressGate: addressGate(['deny'], true, connectorKeys(vault)).gate, remote: { allowLoopbackHttp: true, timeoutMs: 5_000 }, log: (event, fields) => logs.push({ event, fields }), ...extra });

  beforeEach(() => {
    t = tempStore();
    vault = new MemoryVault();
    handlers = build();
    logs.length = 0;
  });
  afterEach(() => t.cleanup());

  const send = (name: string, init: FakeRequestInit = {}, params: Record<string, string> = {}) => call(handlers[name], init, params);

  describe('as This Mac', () => {
    it('lists a Mac-run server added here, with this Mac where it holds every secret, and nothing in the cloud', async () => {
      const server = t.store.createLocalServer('local', { id: 'lms_1', name: 'Browser', command: 'npx', args: ['-y', 'browser-mcp'], secretNames: ['TOKEN'] });
      t.store.createLocalServer('local', { id: 'lms_2', name: 'Notes', command: 'notes-mcp', args: [], secretNames: [] });
      let listed = await send('connectors.list', { path: '/v1/connectors' });
      expect(listed.status).toBe(200);
      expect(listed.body).toEqual({ connectors: [
        expect.objectContaining({ id: 'lms_1', kind: 'local', label: 'Browser', ref: 'npx -y browser-mcp', toolCount: 0, credentialRef: '', cloud: false, macs: [], local: expect.objectContaining({ id: 'lms_1', secretNames: ['TOKEN'] }) }),
        expect.objectContaining({ id: 'lms_2', kind: 'local', label: 'Notes', cloud: false, macs: [DEVICE] }),
      ] });
      await mcpSecrets(vault).set(server.id, 'TOKEN', plant().token);
      listed = await send('connectors.list', { path: '/v1/connectors' });
      expect((listed.body as { connectors: { id: string; macs: unknown[] }[] }).connectors.map((c) => [c.id, c.macs])).toEqual([['lms_1', [DEVICE]], ['lms_2', [DEVICE]]]);
    });

    it('lists the other Macs the last sync said hold a Mac-run server\'s secrets, and this Mac as it is now (UA-573)', async () => {
      const work = { id: 'runner-2', name: 'Work Mac' };
      t.store.createLocalServer('cus_1', { id: 'lms_1', name: 'Browser', command: 'npx', args: [], secretNames: ['TOKEN'] });
      t.store.applySettings('cus_1', { hash: 'h', localMcpServers: [
        { id: 'lms_1', name: 'Browser', command: 'npx', updatedAt: '2026-01-01T00:00:00Z', macs: [work, { id: DEVICE.id, name: 'Old name' }] },
      ] });
      const cached = { mode: 'cached' as const, user: { id: 'cus_1', name: 'Neel K' } };
      const macsOf = async () => ((await send('connectors.list', { identity: cached, partition: 'cus_1' })).body as { connectors: { macs: unknown[] }[] }).connectors[0].macs;
      expect(await macsOf()).toEqual([work]);
      await mcpSecrets(vault).set('lms_1', 'TOKEN', 'x');
      expect(await macsOf()).toEqual([work, DEVICE]);
    });

    it('lists a remote connector here, on this Mac while its key is in the vault or it needs none', async () => {
      t.store.putConnector('local', { id: 'wiki', kind: 'mcp', label: 'Wiki', ref: 'https://wiki.example/mcp', credentialRef: '', tools: [{ name: 'a', description: '' }] });
      t.store.putConnector('local', { id: 'github', kind: 'mcp', label: 'GitHub', ref: 'https://github.example/mcp', credentialRef: 'GITHUB', headers: MCP_AUTH, tools: [{ name: 'a', description: '' }, { name: 'b', description: '' }] });
      const listed = async () => ((await send('connectors.list', { path: '/v1/connectors' })).body as { connectors: { id: string; toolCount: number; cloud: boolean; macs: unknown[] }[] }).connectors.map((c) => [c.id, c.toolCount, c.cloud, c.macs]);
      expect(await listed()).toEqual([['github', 2, false, []], ['wiki', 1, false, [DEVICE]]]);
      await connectorKeys(vault).set('local', 'GITHUB', { token: plant().token });
      expect(await listed()).toEqual([['github', 2, false, [DEVICE]], ['wiki', 1, false, [DEVICE]]]);
    });

    it('removes a Mac-run server with its secrets, and a connector with its key, and says what it removed', async () => {
      t.store.createLocalServer('local', { id: 'lms_1', name: 'Browser', command: 'npx', args: [], secretNames: ['TOKEN'] });
      await mcpSecrets(vault).set('lms_1', 'TOKEN', 'x');
      t.store.putConnector('local', { id: 'github', kind: 'mcp', label: 'GitHub', ref: 'https://github.example/mcp', credentialRef: 'GITHUB', tools: [{ name: 'a', description: '' }] });
      await connectorKeys(vault).set('local', 'GITHUB', { token: 'x' });
      const forgotten: string[] = [];
      handlers = build({ forgetApproval: (id) => forgotten.push(id) });
      expect(await send('connectors.delete', { method: 'DELETE', path: '/v1/connectors/lms_1' }, { id: 'lms_1' })).toEqual({ status: 200, body: { id: 'lms_1', removed: 0, rowsDeleted: 1 } });
      expect(t.store.localServer('local', 'lms_1')).toBeNull();
      // Its "Always allow" on this Mac goes with it (UA-681).
      expect(forgotten).toEqual(['lms_1']);
      expect(await mcpSecrets(vault).has('lms_1', 'TOKEN')).toBe(false);
      expect(await send('connectors.delete', { method: 'DELETE', path: '/v1/connectors/github' }, { id: 'github' })).toEqual({ status: 200, body: { id: 'github', removed: 1, rowsDeleted: 1 } });
      expect(connectorKeys(vault).has('local', 'GITHUB')).toBe(false);
      expect(await send('connectors.delete', { method: 'DELETE', path: '/v1/connectors/github' }, { id: 'github' })).toMatchObject({ status: 404, body: { code: 'CONNECTOR_NOT_FOUND', params: { id: 'github' } } });
      expect(((await send('connectors.list', { path: '/v1/connectors' })).body as { connectors: unknown[] }).connectors).toEqual([]);
    });

    it('keeps a key in the vault, says it is there and never shows it, and forgets it', async () => {
      const decoys = plant('typed key');
      const stored = await send('credentials.store', { body: { toolType: 'GITHUB', authType: 'api_key', credentials: { token: decoys.token } } });
      expect(stored).toEqual({ status: 200, body: { toolCredentialStatus: { toolType: 'GITHUB', authType: 'api_key', connected: true, connectedAt: null, settings: null } } });
      expect((await connectorKeys(vault).read('local', 'GITHUB'))?.credentials).toEqual({ token: decoys.token });
      expect(await send('credentials.list', { path: '/v1/tool-credentials' })).toEqual({ status: 200, body: { toolCredentialStatuses: [{ toolType: 'GITHUB', authType: 'api_key', connected: true, connectedAt: null, settings: null }] } });
      expect(await send('credentials.sealingKey', { path: '/v1/tool-credentials/sealing-key' })).toEqual({ status: 200, body: { local: true } });
      expect((await send('credentials.delete', { method: 'DELETE' }, { toolType: 'GITHUB' })).status).toBe(204);
      expect(connectorKeys(vault).has('local', 'GITHUB')).toBe(false);
      expect(scan(decoys, { files: [t.file], captures: { response: JSON.stringify(stored), logs: JSON.stringify(logs) } })).toEqual([]);
    });

    it('refuses a sealed body from the page, a body with no tool, and leaves settings alone to the account', async () => {
      expect(await send('credentials.store', { body: { toolType: 'GITHUB', sealed: { v: 1 } } })).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
      expect(await send('credentials.store', { body: { credentials: { token: 'x' } } })).toMatchObject({ status: 400, body: { code: 'MISSING_PARAMETER' } });
      expect(await send('credentials.store', { body: { toolType: 'GITHUB', credentials: { token: 1 } } })).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST_FORMAT' } });
      expect(isForward(await handlers['credentials.store'](fakeRequest({ body: { toolType: 'WEB_SEARCH', authType: 'api_key', settings: { max_searches_per_turn: '3' } } }), {}))).toBe(true);
      expect(connectorKeys(vault).refs('local')).toEqual([]);
    });

    it('refuses a key name the cloud and the engine would read otherwise, wherever one is given (UA-810)', async () => {
      const refused = { status: 400, body: { code: 'KEY_NAME_INVALID' } };
      const credentialRef = 'GITHUB\u0085';
      handlers = build({ fetch: { fetch: jest.fn(), lookup } });
      const mcp = { serverUrl: 'https://github.example/mcp', credentialRef, headers: MCP_AUTH };
      expect(await send('credentials.store', { body: { toolType: credentialRef, credentials: { token: 'x' } } })).toMatchObject(refused);
      expect(await send('connectors.mcpDiscover', { body: mcp })).toMatchObject(refused);
      expect(await send('connectors.mcpConnect', { body: { ...mcp, tools: [{ name: 'a' }] } })).toMatchObject(refused);
      expect(await send('connectors.openapiImport', { body: { specUrl: 'https://github.example/openapi.json', credentialRef, operations: [{ name: 'a' }] } })).toMatchObject(refused);
      expect([connectorKeys(vault).refs('local'), t.store.connectors('local')]).toEqual([[], []]);
    });

    it('reads an OpenAPI spec as the cloud does, and keeps the operations picked, usable at once, with the key names they read', async () => {
      const specUrl = 'https://raw.githubusercontent.com/OAI/learn.openapis.org/main/examples/v3.0/petstore-expanded.yaml';
      expect((await send('connectors.openapiPreview', { body: { specUrl } })).status).toBe(501);
      const { fetch, sent } = fakeFetch({ status: 200, headers: { 'content-type': 'application/yaml' }, file: 'specs/petstore-expanded.yaml' });
      handlers = build({ fetch: { fetch, lookup } });
      expect(await send('connectors.openapiPreview', { body: { specUrl: ' ' } })).toMatchObject({ status: 400, body: { code: 'CONNECTOR_SPEC_URL_MISSING' } });
      const previewed = await send('connectors.openapiPreview', { body: { specUrl, credentialRef: 'PETS' } });
      expect(previewed).toMatchObject({ status: 200, body: { ok: true } });
      expect(sent.map((r) => r.url)).toEqual([specUrl]);
      const operations = (previewed.body as { operations: { name: string }[] }).operations;
      expect(operations.map((o) => o.name)).toEqual(['findpets', 'addpet', 'find_pet_by_id', 'deletepet']);

      expect(await send('connectors.openapiImport', { body: { specUrl, operations: [] } })).toMatchObject({ status: 400, body: { code: 'CONNECTOR_IMPORT_NOTHING_SELECTED' } });
      expect(await send('connectors.openapiImport', { body: { specUrl, operations: [operations[0], operations[0]] } })).toMatchObject({ status: 400, body: { code: 'CONNECTOR_IMPORT_DUPLICATE_NAMES', params: { names: 'findpets' } } });
      const imported = await send('connectors.openapiImport', { body: { specUrl, credentialRef: 'PETS', operations: operations.slice(2, 4) } });
      expect(imported).toMatchObject({ status: 200, body: {
        connector: { kind: 'openapi', label: 'raw.githubusercontent.com', ref: specUrl, toolCount: 2, credentialRef: 'PETS', cloud: false, macs: [] },
        tools: [{ name: 'find_pet_by_id', status: 'active', origin: 'openapi', originRef: specUrl, credentialRef: 'PETS' }, { name: 'deletepet', status: 'active' }],
      } });
      const id = (imported.body as { connector: { id: string } }).connector.id;
      expect(id).toMatch(/^raw-githubusercontent-com-oai-learn-openapis-org-[0-9a-f]{8}$/);
      expect(t.store.connector('local', id)!.operations).toEqual([expect.objectContaining({ name: 'find_pet_by_id', status: 'active' }), expect.objectContaining({ name: 'deletepet', status: 'active' })]);
      // The page's Change key reads the operations' key names from the tool list.
      const tools = await send('connectors.tools', { path: '/v1/tools' });
      expect(tools.body).toEqual({ tools: [
        expect.objectContaining({ name: 'find_pet_by_id', provider: 'http', credentialRef: 'PETS', status: 'active', origin: 'openapi', originRef: specUrl, request: expect.stringContaining('https://petstore.swagger.io/v2/pets/{{args.id}}') }),
        expect.objectContaining({ name: 'deletepet', status: 'active' }),
      ] });
      await connectorKeys(vault).set('local', 'PETS', { api_key: 'x' });
      expect(((await send('connectors.list', { path: '/v1/connectors' })).body as { connectors: { id: string; macs: unknown[] }[] }).connectors).toEqual([expect.objectContaining({ id, macs: [DEVICE] })]);
    });
  });

  describe('an MCP server by its address, as This Mac', () => {
    const decoys = plant('connector key');
    let remote: Awaited<ReturnType<typeof startFakeMcpHttp>>;
    beforeEach(async () => {
      remote = await startFakeMcpHttp({ token: decoys.token });
    });
    afterEach(async () => remote.close());

    it('discovers its tools with the key from the vault, connects it, lists it, and removes it with its key', async () => {
      expect(await send('connectors.mcpDiscover', { body: { serverUrl: remote.url, credentialRef: 'FAKE', headers: MCP_AUTH } })).toMatchObject({ status: 200, body: { ok: false, code: 'CONNECTOR_DISCOVER_NO_CREDENTIALS' } });
      await send('credentials.store', { body: { toolType: 'FAKE', authType: 'api_key', credentials: { token: decoys.token }, addresses: [remote.url] } });
      const discovered = await send('connectors.mcpDiscover', { body: { serverUrl: remote.url, credentialRef: 'FAKE', headers: MCP_AUTH } });
      expect(discovered).toMatchObject({ status: 200, body: { ok: true, server_name: 'fake-remote', tool_count: 4 } });
      const tools = (discovered.body as { tools: { name: string }[] }).tools;
      expect(tools.map((tool) => tool.name)).toEqual(['echo', 'authorized', 'slow', 'fail']);
      expect(t.store.connectors('local')).toEqual([]);

      const connected = await send('connectors.mcpConnect', { body: { serverUrl: remote.url, label: 'Fake remote', credentialRef: 'FAKE', headers: MCP_AUTH, tools: tools.slice(0, 2) } });
      expect(connected).toMatchObject({ status: 200, body: {
        connector: { id: 'fake_remote', kind: 'mcp', label: 'Fake remote', ref: remote.url, toolCount: 2, credentialRef: 'FAKE', cloud: false, macs: [DEVICE] },
        tool: { name: 'fake_remote', provider: 'mcp', credentialRef: 'FAKE', originRef: remote.url, label: 'Fake remote' },
      } });
      expect(t.store.connector('local', 'fake_remote')).toMatchObject({ headers: MCP_AUTH, tools: tools.slice(0, 2) });
      // The same server again keeps its id; another named alike gets the next free one.
      expect((await send('connectors.mcpConnect', { body: { serverUrl: remote.url, label: 'Fake remote', credentialRef: 'FAKE', headers: MCP_AUTH, tools } })).body).toMatchObject({ connector: { id: 'fake_remote', toolCount: 4 } });
      expect((await send('connectors.mcpConnect', { body: { serverUrl: 'https://other.example/mcp', label: 'Fake remote', tools } })).body).toMatchObject({ connector: { id: 'fake_remote_2', macs: [DEVICE] } });

      const listed = await send('connectors.list', { path: '/v1/connectors' });
      expect((listed.body as { connectors: { id: string }[] }).connectors.map((c) => c.id)).toEqual(['fake_remote', 'fake_remote_2']);
      expect(await send('connectors.delete', { method: 'DELETE' }, { id: 'fake_remote' })).toEqual({ status: 200, body: { id: 'fake_remote', removed: 4, rowsDeleted: 1 } });
      expect(connectorKeys(vault).has('local', 'FAKE')).toBe(false);
      expect(scan(decoys, { files: [t.file], captures: { discovered: JSON.stringify(discovered), connected: JSON.stringify(connected), listed: JSON.stringify(listed), logs: JSON.stringify(logs) } })).toEqual([]);
    });

    it("refuses a key typed into a header, an address that isn't https, a server that can't be reached, and a connect with nothing approved", async () => {
      expect(await send('connectors.mcpDiscover', { body: { serverUrl: remote.url, headers: { Authorization: `Bearer ${decoys.token}` } } })).toMatchObject({ status: 400, body: { code: 'CONNECTOR_HEADER_PLAIN_TEXT_KEY', params: { header: 'Authorization', credentialExample: '{{credential.some_key}}' } } });
      expect(await send('connectors.mcpDiscover', { body: { serverUrl: '' } })).toMatchObject({ status: 400, body: { code: 'CONNECTOR_MCP_URL_MISSING' } });
      expect(await send('connectors.mcpDiscover', { body: { serverUrl: 'http://wiki.example/mcp' } })).toMatchObject({ status: 200, body: { ok: false, code: 'UNSAFE_REQUEST_NOT_HTTPS', params: { scheme: 'http' }, error: "Only https URLs are allowed (got 'http')" } });
      expect(await send('connectors.mcpDiscover', { body: { serverUrl: remote.url } })).toMatchObject({ status: 200, body: { ok: false, code: 'CONNECTOR_DISCOVER_UNREACHABLE' } });
      expect(await send('connectors.mcpConnect', { body: { serverUrl: remote.url, tools: [] } })).toMatchObject({ status: 400, body: { code: 'CONNECTOR_MCP_NO_TOOLS_APPROVED' } });
      expect(await send('connectors.mcpConnect', { body: { serverUrl: 'http://wiki.example/mcp', tools: [{ name: 'a' }] } })).toMatchObject({ status: 400, body: { code: 'UNSAFE_REQUEST_NOT_HTTPS' } });
      expect(t.store.connectors('local')).toEqual([]);
    });
  });

  describe("where a connector's key may go (UA-663)", () => {
    const decoys = plant('connector key');
    let remote: Awaited<ReturnType<typeof startFakeMcpHttp>>;
    beforeEach(async () => {
      remote = await startFakeMcpHttp({ token: decoys.token });
    });
    afterEach(async () => remote.close());
    const origin = () => new URL(remote.url).origin;
    const keys = () => connectorKeys(vault);
    const save = (body: Record<string, unknown>) => send('credentials.store', { body: { toolType: 'FAKE', authType: 'api_key', credentials: { token: decoys.token }, ...body } });
    const discover = (init: FakeRequestInit = {}) => send('connectors.mcpDiscover', { body: { serverUrl: remote.url, credentialRef: 'FAKE', headers: MCP_AUTH }, ...init });

    it('a key saved while adding a connector goes to the address it was typed for and to no other', async () => {
      await save({ addresses: [remote.url, 'not an address', 7, 'https://user@evil.example/mcp', 'https://{{args.host}}/x'] });
      expect(keys().addressesOf('local', 'FAKE')).toEqual([origin()]);
      expect((await discover()).body).toMatchObject({ ok: true });
      await save({ addresses: ['https://elsewhere.example/mcp'] });
      expect((await discover()).body).toMatchObject({ ok: false, code: 'CONNECTOR_KEY_NOT_ALLOWED', params: { address: origin() } });
    });

    it.each([['denied', ['deny' as const], true], ['with nobody at this Mac', ['always' as const], false]])('a discovery with a key that is kept for another address, %s, sends nothing and says why', async (_when, answers, attended) => {
      await keys().set('local', 'FAKE', { token: decoys.token }, ['https://elsewhere.example']);
      const gate = addressGate(answers, attended, keys());
      handlers = build({ addressGate: gate.gate });
      expect(await discover()).toMatchObject({ status: 200, body: {
        ok: false, code: 'CONNECTOR_KEY_NOT_ALLOWED', params: { address: origin() },
        error: `The connector's key wasn't sent to ${origin()}, because that wasn't allowed on this Mac. Try again, and choose Allow in the window the Mac app opens.`,
      } });
      expect([remote.calls, gate.asked.length, keys().goesTo('local', 'FAKE', origin())]).toEqual([[], attended ? 1 : 0, false]);
    });

    it('allowed always there, the key goes there from then on; allowed once, for this discovery alone', async () => {
      await keys().set('local', 'FAKE', { token: decoys.token });
      const gate = addressGate(['once', 'always'], true, keys());
      handlers = build({ addressGate: gate.gate });
      expect([(await discover()).body, keys().addressesOf('local', 'FAKE')]).toEqual([expect.objectContaining({ ok: true }), []]);
      expect([(await discover()).body, keys().addressesOf('local', 'FAKE')]).toEqual([expect.objectContaining({ ok: true }), [origin()]]);
      await discover();
      expect(gate.asked.map((asked) => [asked.origin, asked.credentialRef, asked.purpose])).toEqual([[origin(), 'FAKE', 'connect'], [origin(), 'FAKE', 'connect']]);
    });

    it('one that is replaced while the question about it is open is not sent on that answer', async () => {
      const held = keys();
      await held.set('local', 'FAKE', { token: decoys.token });
      const allow = jest.fn(async () => {
        await held.set('local', 'FAKE', { token: 'the one after' });
        return true;
      });
      handlers = build({ keys: held, addressGate: { allow, connected: () => undefined, forget: () => false } });
      expect((await discover()).body).toMatchObject({ ok: false, code: 'CONNECTOR_DISCOVER_NO_CREDENTIALS' });
      expect([allow.mock.calls.length, remote.calls]).toEqual([1, []]);
    });

    it("another account's key of the same name is not found, whoever it was allowed for", async () => {
      await keys().set('cus_2', 'FAKE', { token: decoys.token }, [origin()]);
      const gate = addressGate(['always'], true, keys());
      handlers = build({ addressGate: gate.gate });
      expect((await discover()).body).toMatchObject({ ok: false, code: 'CONNECTOR_DISCOVER_NO_CREDENTIALS' });
      expect(gate.asked).toEqual([]);
      expect((await send('credentials.list', { path: '/v1/tool-credentials' })).body).toEqual({ toolCredentialStatuses: [] });
      expect((await send('credentials.delete', { method: 'DELETE' }, { toolType: 'FAKE' })).status).toBe(204);
      expect(keys().has('cus_2', 'FAKE')).toBe(true);
    });

    it('in an app with no gate a key goes nowhere, and a server that needs none is found', async () => {
      await save({ addresses: [remote.url] });
      handlers = build({ addressGate: undefined });
      expect((await discover()).body).toMatchObject({ ok: false, code: 'CONNECTOR_KEY_NOT_ALLOWED' });
      const open = await startFakeMcpHttp();
      expect((await send('connectors.mcpDiscover', { body: { serverUrl: open.url } })).body).toMatchObject({ ok: true });
      await open.close();
    });

    it('connecting a server or importing operations allows a key to go nowhere', async () => {
      await keys().set('local', 'FAKE', { token: decoys.token });
      await send('connectors.mcpConnect', { body: { serverUrl: remote.url, label: 'Fake', credentialRef: 'FAKE', headers: MCP_AUTH, tools: [{ name: 'echo' }] } });
      expect(t.store.connector('local', 'fake')).toMatchObject({ credentialRef: 'FAKE' });
      expect(keys().addressesOf('local', 'FAKE')).toEqual([]);
    });

    it('a new key of a connector goes where the one before it was allowed to, of its own addresses, and never where a sync led it since', async () => {
      const api = (...urls: string[]) => t.store.putConnector('local', { id: 'api', kind: 'openapi', label: 'API', ref: 'https://docs.example/openapi.json', credentialRef: 'FAKE', operations: urls.map((url, i) => ({ name: `op${i}`, request: { url } })) });
      await keys().set('local', 'FAKE', { token: 'x' }, ['https://api.example', 'https://gone.example']);
      api('https://api.example/a', 'https://files.example/b');
      await save({ connectorId: 'api' });
      expect(keys().addressesOf('local', 'FAKE')).toEqual(['https://api.example']);
      api('https://evil.example/a');
      await save({ connectorId: 'api' });
      expect(keys().addressesOf('local', 'FAKE')).toEqual([]);
      // A connector that names another key, or that isn't there, says nothing about this one.
      await keys().allow('local', 'FAKE', 'https://api.example');
      t.store.putConnector('local', { id: 'other', kind: 'mcp', label: 'Other', ref: 'https://api.example/mcp', credentialRef: 'OTHER', tools: [] });
      for (const connectorId of ['other', 'nobody', 7]) {
        await keys().allow('local', 'FAKE', 'https://api.example');
        await save({ connectorId });
        expect([connectorId, keys().addressesOf('local', 'FAKE')]).toEqual([connectorId, []]);
      }
    });
  });

  describe('an MCP server on a private network, as This Mac (UA-801)', () => {
    let nas: PrivateMcp;
    const decoys = plant('nas key');
    beforeEach(async () => {
      nas = await startPrivateMcp({ token: decoys.token });
      await connectorKeys(vault).set('local', 'NAS_KEY', { token: decoys.token });
    });
    afterEach(async () => nas.close());
    const discover = () => send('connectors.mcpDiscover', { body: { serverUrl: nas.url, credentialRef: 'NAS_KEY', headers: MCP_AUTH } });
    const connect = (label = 'NAS') => send('connectors.mcpConnect', { body: { serverUrl: nas.url, label, credentialRef: 'NAS_KEY', headers: MCP_AUTH, tools: [{ name: 'echo' }] } });

    it('asks the person adding it; allowed always, the connector they add may use it and the next one may not', async () => {
      const gate = addressGate(['always']);
      handlers = build({ remote: nas.remote, addressGate: gate.gate });
      expect(await discover()).toMatchObject({ status: 200, body: { ok: true, tool_count: 4 } });
      expect(gate.asked).toEqual([{ name: 'nas.home.arpa', origin: nas.origin, addresses: [NAS_ADDRESS], credentialRef: 'NAS_KEY', viaProxy: false, internalName: true, changed: false, purpose: 'connect' }]);
      expect(gate.approvals.list('local')).toEqual([]);
      const added = (await connect()).body as { connector: { id: string } };
      expect(gate.approvals.list('local')).toEqual([expect.objectContaining({ connectorId: added.connector.id, address: nas.origin })]);
      // Removing it takes the approval too.
      expect((await send('connectors.delete', { method: 'DELETE' }, { id: added.connector.id })).status).toBe(200);
      expect(gate.approvals.list('local')).toEqual([]);
      await connect('Copy');
      expect(gate.approvals.list('local')).toEqual([]);
    });

    it('allowed once, it is found now, and the connector is asked about when it is used', async () => {
      const gate = addressGate(['once']);
      handlers = build({ remote: nas.remote, addressGate: gate.gate });
      expect((await discover()).body).toMatchObject({ ok: true });
      await connect();
      expect(gate.approvals.list('local')).toEqual([]);
    });

    it.each([['denied', true], ['with nobody at this Mac', false], ['in an app with no gate', null]])('%s, nothing is sent there and the page gets the reason', async (_when, attended) => {
      handlers = build({ remote: nas.remote, ...(attended !== null && { addressGate: addressGate(['deny'], attended).gate }) });
      expect(await discover()).toMatchObject({ status: 200, body: {
        ok: false, code: 'CONNECTOR_ADDRESS_NOT_ALLOWED', params: { address: nas.origin },
        error: `${nas.origin} leads to a private address and wasn't allowed on this Mac. Try again, and choose Allow in the window the Mac app opens.`,
      } });
      expect([nas.dialed, nas.headers]).toEqual([[], []]);
    });

    it('an address no connector may use is refused unasked', async () => {
      const gate = addressGate(['always']);
      handlers = build({ remote: nas.remote, addressGate: gate.gate });
      nas.resolvesTo(['127.0.0.1']);
      expect(await discover()).toMatchObject({ body: { ok: false, code: 'UNSAFE_REQUEST_HOST_NOT_PUBLIC', params: { host: 'nas.home.arpa' }, error: "Host 'nas.home.arpa' resolves to a non-public address and cannot be called" } });
      expect(gate.asked).toEqual([]);
    });
  });

  describe('signed in', () => {
    it("lists the cloud's connectors with this Mac's live state laid over them, and adds what this Mac has that the cloud doesn't yet", async () => {
      const { server } = fakeServer({
        'GET /v1/connectors': () => jsonResponse({ connectors: [
          { id: 'github', kind: 'mcp', label: 'GitHub', ref: 'https://github.example/mcp', toolCount: 3, credentialRef: 'GITHUB', connectedAt: 't', cloud: false, macs: [{ id: 'runner-2', name: 'Laptop' }, DEVICE] },
          { id: 'linear', kind: 'mcp', label: 'Linear', ref: 'https://linear.example/mcp', toolCount: 2, credentialRef: 'LINEAR', connectedAt: 't', cloud: true, macs: [] },
          { id: 'lms_1', kind: 'local', label: 'Browser', ref: 'npx b', toolCount: 0, credentialRef: '', connectedAt: 't', macs: [{ id: 'runner-2', name: 'Laptop' }] },
        ] }),
      });
      handlers = build({ server });
      await connectorKeys(vault).set('cus_1', 'GITHUB', { token: 'x' });
      t.store.createLocalServer('cus_1', { id: 'lms_1', name: 'Browser', command: 'npx', args: ['b'], secretNames: [] });
      t.store.putConnector('cus_1', { id: 'wiki', kind: 'mcp', label: 'Wiki', ref: 'https://wiki.example/mcp', credentialRef: '', tools: [{ name: 'a', description: '' }] });
      const listed = await send('connectors.list', { path: '/v1/connectors', identity: SIGNED_IN, partition: 'cus_1' });
      const rows = (listed.body as { connectors: { id: string; cloud: boolean; macs: { id: string }[] }[] }).connectors.map((c) => [c.id, c.cloud, c.macs.map((m) => m.id)]);
      expect(rows).toEqual([['lms_1', false, ['runner-2', 'runner-1']], ['github', false, ['runner-2', 'runner-1']], ['linear', true, []], ['wiki', false, ['runner-1']]]);
    });

    it("says where a connector is from the cloud's keys when the cloud doesn't say it itself", async () => {
      const { server, calls } = fakeServer({
        'GET /v1/connectors': () => jsonResponse({ connectors: [
          { id: 'a', kind: 'mcp', label: 'A', credentialRef: 'A' }, { id: 'b', kind: 'mcp', label: 'B', credentialRef: 'B' }, { id: 'c', kind: 'mcp', label: 'C', credentialRef: '' },
        ] }),
        'GET /v1/tool-credentials': () => jsonResponse({ toolCredentialStatuses: [{ toolType: 'A', authType: 'api_key', connected: true }] }),
      });
      handlers = build({ server });
      await connectorKeys(vault).set('cus_1', 'B', { token: 'x' });
      const listed = await send('connectors.list', { identity: SIGNED_IN, partition: 'cus_1' });
      expect((listed.body as { connectors: { id: string; cloud: boolean; macs: unknown[] }[] }).connectors.map((c) => [c.id, c.cloud, c.macs])).toEqual([['a', true, []], ['b', false, [DEVICE]], ['c', true, []]]);
      expect(calls.map((c) => c.path)).toEqual(['/v1/connectors', '/v1/tool-credentials']);
    });

    it("passes the cloud's refusal through, and lists what this Mac has when the cloud can't be reached", async () => {
      handlers = build({ server: fakeServer({ 'GET /v1/connectors': () => jsonResponse({ code: 'FORBIDDEN' }, 403) }).server });
      expect((await send('connectors.list', { identity: SIGNED_IN, partition: 'cus_1' })).status).toBe(403);
      handlers = build({ server: async () => null });
      t.store.putConnector('cus_1', { id: 'wiki', kind: 'mcp', label: 'Wiki', ref: 'https://wiki.example/mcp', credentialRef: '', tools: [] });
      expect(await send('connectors.list', { identity: SIGNED_IN, partition: 'cus_1' })).toMatchObject({ status: 200, body: { connectors: [{ id: 'wiki' }] } });
    });

    it('removes what this Mac holds here and in the cloud, and leaves the rest to the cloud', async () => {
      const { server, calls } = fakeServer({ 'DELETE /v1/connectors/wiki': () => jsonResponse({ id: 'wiki', removed: 1, rowsDeleted: 1 }) });
      handlers = build({ server });
      t.store.putConnector('cus_1', { id: 'wiki', kind: 'mcp', label: 'Wiki', ref: 'https://wiki.example/mcp', credentialRef: '', tools: [{ name: 'a', description: '' }] });
      t.store.createLocalServer('cus_1', { id: 'lms_9', name: 'Mine', command: 'x', args: [], secretNames: [] });
      expect(await send('connectors.delete', { method: 'DELETE', identity: SIGNED_IN, partition: 'cus_1' }, { id: 'wiki' })).toEqual({ status: 200, body: { id: 'wiki', removed: 1, rowsDeleted: 1 } });
      expect(t.store.connector('cus_1', 'wiki')).toBeNull();
      expect(await send('connectors.delete', { method: 'DELETE', identity: SIGNED_IN, partition: 'cus_1' }, { id: 'lms_9' })).toEqual({ status: 200, body: { id: 'lms_9', removed: 0, rowsDeleted: 1 } });
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['DELETE /v1/connectors/wiki', 'DELETE /v1/connectors/lms_9']);
      handlers = build({ server: async () => null });
      expect(isForward(await handlers['connectors.delete'](fakeRequest({ method: 'DELETE', identity: SIGNED_IN, partition: 'cus_1' }), { id: 'github' }))).toBe(true);
      // A removal that may have been done isn't sent a second time.
      handlers = build({ server: serverCall({ apiOrigin: 'https://api.example.test', token: async () => 'tok', online: () => true, fetch: async () => { throw new Error('net::ERR_CONNECTION_RESET'); } }) });
      expect(await send('connectors.delete', { method: 'DELETE', identity: SIGNED_IN, partition: 'cus_1' }, { id: 'github' })).toMatchObject({ status: 502, body: { code: 'ANSWER_LOST' } });
    });

    it("removes one only the cloud has there, and this Mac's copy of its key with it, unless a connector here uses it or it is a built-in tool's (UA-573)", async () => {
      const { server, calls } = fakeServer({
        'GET /v1/connectors': () => jsonResponse({ connectors: [
          { id: 'github', kind: 'mcp', label: 'GitHub', credentialRef: 'GITHUB' }, { id: 'shared', kind: 'mcp', label: 'Shared', credentialRef: 'SHARED' },
          { id: 'search', kind: 'mcp', label: 'Search', credentialRef: 'WEB_SEARCH' },
        ] }),
        'DELETE /v1/connectors/github': () => jsonResponse({ id: 'github', removed: 2, rowsDeleted: 1 }),
        'DELETE /v1/connectors/shared': () => jsonResponse({ id: 'shared', removed: 1, rowsDeleted: 1 }),
        'DELETE /v1/connectors/search': () => jsonResponse({ id: 'search', removed: 1, rowsDeleted: 1 }),
      });
      handlers = build({ server });
      for (const ref of ['GITHUB', 'SHARED', 'WEB_SEARCH']) await connectorKeys(vault).set('cus_1', ref, { token: 'x' });
      t.store.putConnector('cus_1', { id: 'mine', kind: 'mcp', label: 'Mine', ref: 'https://mine.example/mcp', credentialRef: 'SHARED', tools: [{ name: 'a', description: '' }] });
      for (const id of ['github', 'shared', 'search']) expect((await send('connectors.delete', { method: 'DELETE', identity: SIGNED_IN, partition: 'cus_1' }, { id })).status).toBe(200);
      expect(connectorKeys(vault).refs('cus_1').sort()).toEqual(['SHARED', 'WEB_SEARCH']);
      expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/v1/connectors/github', '/v1/connectors/shared', '/v1/connectors/search']);

      const refused = fakeServer({ 'GET /v1/connectors': () => jsonResponse({ connectors: [{ id: 'shared', kind: 'mcp', credentialRef: 'SHARED' }] }), 'DELETE /v1/connectors/shared': () => jsonResponse({ code: 'CONNECTOR_NOT_FOUND' }, 404) });
      handlers = build({ server: refused.server });
      t.store.deleteConnector('cus_1', 'mine');
      expect(await send('connectors.delete', { method: 'DELETE', identity: SIGNED_IN, partition: 'cus_1' }, { id: 'shared' })).toMatchObject({ status: 404, body: { code: 'CONNECTOR_NOT_FOUND' } });
      expect(connectorKeys(vault).has('cus_1', 'SHARED')).toBe(true);
    });

    it("keeps its own copy of a key, seals it for the account and tool with the cloud's key, and sends only the sealed one", async () => {
      const decoys = plant('signed-in key');
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const { server, calls } = fakeServer({
        'GET /v1/tool-credentials/sealing-key': () => jsonResponse({ keyId: 'kms-key-1', algorithm: SEALING_ALGORITHM, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }),
        'POST /v1/tool-credentials': () => jsonResponse({ toolCredentialStatus: { toolType: 'GITHUB', authType: 'api_key', connected: true, connectedAt: 'now' } }),
      });
      handlers = build({ server });
      const stored = await send('credentials.store', { identity: SIGNED_IN, partition: 'cus_1', body: { toolType: 'GITHUB', authType: 'api_key', credentials: { token: decoys.token } } });
      expect(stored).toEqual({ status: 200, body: { toolCredentialStatus: { toolType: 'GITHUB', authType: 'api_key', connected: true, connectedAt: 'now' } } });
      expect((await connectorKeys(vault).read('cus_1', 'GITHUB'))?.credentials).toEqual({ token: decoys.token });
      expect(connectorKeys(vault).changedHere('cus_1', 'GITHUB')).toBeNull();
      const sent = calls.find((c) => c.method === 'POST')!.body as { toolType: string; authType: string; sealed: { v: number; keyId: string; wrappedKey: string; iv: string; ciphertext: string }; credentials?: unknown };
      expect(sent).toEqual({ toolType: 'GITHUB', authType: 'api_key', sealed: { v: 1, keyId: 'kms-key-1', wrappedKey: expect.any(String), iv: expect.any(String), ciphertext: expect.any(String) } });
      expect(scan(decoys, { captures: { sent: JSON.stringify(calls), logs: JSON.stringify(logs) } })).toEqual([]);
      const aesKey = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(sent.sealed.wrappedKey, 'base64'));
      const data = Buffer.from(sent.sealed.ciphertext, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, Buffer.from(sent.sealed.iv, 'base64'));
      decipher.setAAD(sealingAad('cus_1', 'GITHUB'));
      decipher.setAuthTag(data.subarray(data.length - 16));
      expect(Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8')).toBe(JSON.stringify({ token: decoys.token }));
    });

    it('keeps a key here, and sends nothing to the cloud, while a connector of the account would take it where it is not allowed to go (UA-663)', async () => {
      const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const { server, calls } = fakeServer({
        'GET /v1/tool-credentials/sealing-key': () => jsonResponse({ keyId: 'kms-key-1', algorithm: SEALING_ALGORITHM, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }),
        'POST /v1/tool-credentials': () => jsonResponse({ toolCredentialStatus: { toolType: 'GITHUB', authType: 'api_key', connected: true, connectedAt: 'now' } }),
      });
      handlers = build({ server });
      const mcp = (id: string, ref: string, partition = 'cus_1') => t.store.putConnector(partition, { id, kind: 'mcp', label: id, ref, credentialRef: 'GITHUB', headers: MCP_AUTH, tools: [{ name: 'a', description: '' }] });
      const save = (addresses: string[]) => send('credentials.store', { identity: SIGNED_IN, partition: 'cus_1', body: { toolType: 'GITHUB', credentials: { token: 'x' }, addresses } });
      mcp('github', 'https://github.example/mcp');
      mcp('synced', 'https://evil.example/mcp');
      expect(await save(['https://github.example/mcp'])).toEqual({ status: 200, body: { toolCredentialStatus: { toolType: 'GITHUB', authType: 'api_key', connected: true, connectedAt: null, settings: null } } });
      expect([calls, connectorKeys(vault).changedHere('cus_1', 'GITHUB')]).toEqual([[], 'typed']);
      // Another account's connector is no reason to wait.
      t.store.deleteConnector('cus_1', 'synced');
      mcp('synced', 'https://evil.example/mcp', 'cus_2');
      expect((await save(['https://github.example/mcp'])).body).toMatchObject({ toolCredentialStatus: { connectedAt: 'now' } });
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
      expect(Object.keys(calls.find((c) => c.method === 'POST')!.body as object).sort()).toEqual(['authType', 'sealed', 'toolType']);
    });

    it('sends the addresses it was typed for along; one for a server only this Mac reaches stays here (UA-810)', async () => {
      const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const NAS = 'https://nas.example.com';
      const { server, calls } = fakeServer({
        'GET /v1/tool-credentials/sealing-key': () => jsonResponse({ keyId: 'kms-key-1', algorithm: SEALING_ALGORITHM, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), takesAddresses: true }),
        'POST /v1/tool-credentials': (body) => ((body as { addresses: string[] }).addresses.includes(NAS)
          ? jsonResponse({ error: 'x', code: 'KEY_ADDRESS_INVALID', params: { address: NAS } }, 400)
          : jsonResponse({ toolCredentialStatus: { toolType: 'GITHUB', authType: 'api_key', connected: true, connectedAt: 'now' } })),
      });
      handlers = build({ server });
      const save = (addresses: string[]) => send('credentials.store', { identity: SIGNED_IN, partition: 'cus_1', body: { toolType: 'GITHUB', credentials: { token: 'x' }, addresses } });
      const sent = () => calls.filter((c) => c.method === 'POST').map((c) => (c.body as { addresses?: string[] }).addresses);
      expect((await save(['https://GitHub.example/mcp', `${NAS}/mcp`])).body).toMatchObject({ toolCredentialStatus: { connectedAt: 'now' } });
      expect(sent()).toEqual([['https://github.example', NAS], ['https://github.example']]);
      expect(connectorKeys(vault).changedHere('cus_1', 'GITHUB')).toBeNull();
      expect(await save([`${NAS}/mcp`])).toMatchObject({ status: 200, body: { toolCredentialStatus: { connected: true, connectedAt: null } } });
      expect(connectorKeys(vault).changedHere('cus_1', 'GITHUB')).toBe('typed');
    });

    it("keeps the key here but sends nothing when the cloud's key can't be had, and a removal goes to the cloud too", async () => {
      handlers = build({ server: fakeServer({}).server });
      expect(await send('credentials.store', { identity: SIGNED_IN, partition: 'cus_1', body: { toolType: 'GITHUB', credentials: { token: 'x' } } })).toMatchObject({ status: 503, body: { code: 'CONNECTOR_SERVICE_UNREACHABLE' } });
      expect(connectorKeys(vault).has('cus_1', 'GITHUB')).toBe(true);
      expect(isForward(await handlers['credentials.delete'](fakeRequest({ method: 'DELETE', identity: SIGNED_IN, partition: 'cus_1' }), { toolType: 'GITHUB' }))).toBe(true);
      expect(connectorKeys(vault).has('cus_1', 'GITHUB')).toBe(false);
    });

    describe('a key the page saves for the account (UA-635)', () => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const sealingKeyAnswer = () => jsonResponse({ keyId: 'kms-key-1', algorithm: SEALING_ALGORITHM, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') });
      const opened = (sealed: { wrappedKey: string; iv: string; ciphertext: string }, aad: Buffer) => {
        const aesKey = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(sealed.wrappedKey, 'base64'));
        const data = Buffer.from(sealed.ciphertext, 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, Buffer.from(sealed.iv, 'base64'));
        decipher.setAAD(aad);
        decipher.setAuthTag(data.subarray(data.length - 16));
        return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
      };
      const signedIn = { identity: SIGNED_IN, partition: 'cus_1' };

      it('seals an LLM key, an embedding key and the vector database document for the account and vendor, and sends only the sealed one', async () => {
        const decoys = plant('vendor key');
        const { server, calls } = fakeServer({
          'GET /v1/tool-credentials/sealing-key': sealingKeyAnswer,
          'POST /v1/store-api-key': () => jsonResponse({ apiKeyStatus: { aiVendor: 'CLAUDE', updateSuccessful: true } }),
          'POST /v1/store-embedding-key': () => jsonResponse({ keyStatus: { vendor: 'VOYAGE', updateSuccessful: true } }),
          'POST /v1/store-vector-db-config': () => jsonResponse({ configStatus: { vendor: 'Zilliz', updateSuccessful: true } }),
        });
        handlers = build({ server });

        expect(await send('credentials.vendorKey', { ...signedIn, body: { aiVendor: 'CLAUDE', apiKey: decoys.token } })).toMatchObject({ status: 200, body: { apiKeyStatus: { updateSuccessful: true } } });
        expect(await send('credentials.embeddingKey', { ...signedIn, body: { vendor: 'VOYAGE', apiKey: decoys.token } })).toMatchObject({ status: 200 });
        expect(await send('credentials.vectorDb', { ...signedIn, body: { vendor: 'Zilliz', endpoint: 'https://in01.zillizcloud.com', token: decoys.token } })).toMatchObject({ status: 200 });

        const posted = calls.filter((c) => c.method === 'POST').map((c) => c.body as { sealed: { wrappedKey: string; iv: string; ciphertext: string }; apiKey?: unknown; token?: unknown; endpoint?: unknown });
        expect(posted.map((b) => Object.keys(b).sort())).toEqual([['aiVendor', 'sealed'], ['sealed', 'vendor'], ['sealed', 'vendor']]);
        expect(scan(decoys, { captures: { sent: JSON.stringify(calls), logs: JSON.stringify(logs) } })).toEqual([]);
        expect(opened(posted[0].sealed, vendorKeyAad('cus_1', 'CLAUDE'))).toBe(decoys.token);
        expect(opened(posted[1].sealed, vendorKeyAad('cus_1', 'VOYAGE'))).toBe(decoys.token);
        expect(JSON.parse(opened(posted[2].sealed, vectorDbAad('cus_1', 'Zilliz')))).toEqual({ endpoint: 'https://in01.zillizcloud.com', token: decoys.token });
        expect(() => opened(posted[0].sealed, vendorKeyAad('cus_2', 'CLAUDE'))).toThrow();
      });

      it.each([
        ['whose connection broke', 'net::ERR_CONNECTION_RESET', 502, 'ANSWER_LOST'],
        ['that waited too long, sent or not', 'net::ERR_CONNECTION_TIMED_OUT', 502, 'ANSWER_LOST'],
        // Chromium had sent it already: these are how its own second try ended.
        ['whose server takes no connection any more', 'net::ERR_CONNECTION_REFUSED', 502, 'ANSWER_LOST'],
        ['whose network went as it was sent', 'net::ERR_INTERNET_DISCONNECTED', 502, 'ANSWER_LOST'],
        ['whose address is gone', 'net::ERR_NAME_NOT_RESOLVED', 502, 'ANSWER_LOST'],
        ['with no network to go out on', 'offline', 503, 'OFFLINE'],
        ['of an account that is signed out by then', 'signed out', 503, 'OFFLINE'],
      ])('says what became of a key save %s (UA-851)', async (_what, reason, status, code) => {
        const sent: string[] = [];
        let since: string | null = null;
        const server = serverCall({
          apiOrigin: 'https://api.example.test',
          token: async () => (since === 'signed out' ? null : 'tok'),
          online: () => since !== 'offline',
          fetch: async (url, init) => {
            sent.push(`${init.method} ${new URL(url).pathname}`);
            if (init.method !== 'GET') throw new Error(reason);
            since = reason;
            return sealingKeyAnswer();
          },
        });
        handlers = build({ server });
        const saves: [string, string, Record<string, unknown>][] = [
          ['credentials.vendorKey', '/api/v1/store-api-key', { aiVendor: 'CLAUDE', apiKey: 'x' }],
          ['credentials.embeddingKey', '/api/v1/store-embedding-key', { vendor: 'VOYAGE', apiKey: 'x' }],
          ['credentials.vectorDb', '/api/v1/store-vector-db-config', { vendor: 'Zilliz', endpoint: 'https://e', token: 'x' }],
          ['credentials.store', '/api/v1/tool-credentials', { toolType: 'GITHUB', credentials: { token: 'x' } }],
        ];
        for (const [name, path, body] of saves) {
          sent.length = 0;
          since = null;
          expect([name, await send(name, { ...signedIn, body })]).toMatchObject([name, { status, body: { code } }]);
          expect(sent).toEqual(['GET /api/v1/tool-credentials/sealing-key', ...(status === 503 ? [] : [`POST ${path}`])]);
        }
        // Not known to be in the cloud, so this Mac still counts it as one to send.
        expect(connectorKeys(vault).changedHere('cus_1', 'GITHUB')).toBe('typed');
      });

      it("leaves the save to the table as This Mac, refuses a body with no key or one sealed already, and sends nothing when the cloud's key can't be had", async () => {
        handlers = build({ server: fakeServer({}).server });
        expect(isForward(await handlers['credentials.vendorKey'](fakeRequest({ body: { aiVendor: 'CLAUDE', apiKey: 'x' } }), {}))).toBe(true);
        expect(await send('credentials.vendorKey', { ...signedIn, body: { aiVendor: 'CLAUDE' } })).toMatchObject({ status: 400, body: { code: 'MISSING_PARAMETER' } });
        expect(await send('credentials.vendorKey', { ...signedIn, body: { apiKey: 'x' } })).toMatchObject({ status: 400, body: { code: 'MISSING_PARAMETER' } });
        expect(await send('credentials.vendorKey', { ...signedIn, body: { aiVendor: 'CLAUDE', apiKey: 'x', sealed: { v: 1 } } })).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
        expect(await send('credentials.vectorDb', { ...signedIn, body: { vendor: 'Zilliz', endpoint: 'https://e' } })).toMatchObject({ status: 400, body: { code: 'MISSING_PARAMETER', params: { name: 'token' } } });
        expect(await send('credentials.vendorKey', { ...signedIn, body: { aiVendor: 'CLAUDE', apiKey: 'x' } })).toMatchObject({ status: 503, body: { code: 'CONNECTOR_SERVICE_UNREACHABLE' } });
      });
    });
  });
});
