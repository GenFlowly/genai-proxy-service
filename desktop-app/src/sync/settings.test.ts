import { importOperations } from '../connectors/openapi';
import { afterPull } from '../main/forgetting';
import { mcpSecrets } from '../runner/secrets';
import { LOCAL_PARTITION, MAX_NAME, NewConnector, PUSHED_TABLES } from '../store/buildStore';
import { plant, scan } from '../../test/helpers/secretScan';
import { addressGate } from '../../test/helpers/addressGate';
import { connectorKeys } from '../../test/helpers/connectorKeys';
import { answeringGate } from '../../test/helpers/localServerGate';
import { DEVICE, Harness, harness, LOCAL, NOW, OTHER, settle, synced, USER } from '../../test/sync/harness';
import type { PushBody } from './syncClient';
import { BACKOFF_MS, DEBOUNCE_MS, type ThisMac } from './syncEngine';

const SIGNED_IN = { mode: 'signedIn' as const, user: USER };
const P = USER.id;
const SERVER = `lms_${'a'.repeat(32)}`;
const OTHER_SERVER = `lms_${'b'.repeat(32)}`;
const SPEC = 'https://api.example.com/openapi.json';
const WORK_MAC = { id: '99999999-9999-4999-8999-999999999999', name: 'Work Mac' };

const WIKI: NewConnector = { id: 'deepwiki', kind: 'mcp', label: 'DeepWiki', ref: 'https://mcp.deepwiki.com/mcp', credentialRef: '', tools: [{ name: 'ask_question', description: 'Asks.', inputSchema: { type: 'object' } }] };
const GITHUB: NewConnector = {
  id: 'github', kind: 'mcp', label: 'GitHub', ref: 'https://api.githubcopilot.com/mcp/', credentialRef: 'GITHUB', headers: { Authorization: 'Bearer {{credential.token}}' },
  tools: [{ name: 'search_code', description: 'Searches code.' }],
};

/** An operation as the preview offers it (the proxy's ConnectorsImportTest's). */
function operation(name = 'list_issues') {
  return {
    name,
    description: "List the issues in the customer's tracker.",
    method: 'GET',
    path: '/v1/issues',
    parameters: { type: 'object', properties: { limit: { type: 'integer' } }, required: [] },
    request: { method: 'GET', url: 'https://api.example.com/v1/issues', headers: { Authorization: 'Bearer {{credential.api_key}}' }, query: { limit: '{{args.limit}}' }, body: null },
    responseTransform: { mode: 'json', maxChars: 8000 },
  };
}

/** A spec's connector as this Mac's import keeps it. */
function specConnector(ref = SPEC, credentialRef = 'EXAMPLE', names = ['list_issues'], id?: string): NewConnector {
  const imported = importOperations(ref, credentialRef, names.map(operation));
  return { id: id ?? imported.connectorId, kind: 'openapi', label: imported.label, ref: imported.ref, credentialRef, operations: imported.rows.map((row) => ({ ...row, status: 'active' })) };
}

/** Where GITHUB and the others take their keys. */
const AT = { GITHUB: 'https://api.githubcopilot.com', GHE: 'https://gh.example', SHARED: 'https://shared.example' };

const pushesOf = (h: Harness) => h.server.pushes as PushBody[];

describe('SyncEngine: connectors, Mac-run servers and coding preferences (UA-573)', () => {
  jest.setTimeout(30_000);
  let h: Harness;
  afterEach(() => {
    h?.cleanup();
    h = undefined as unknown as Harness;
  });

  describe('push', () => {
    it("pushes them after the rest, this Mac's keys with them, and the server keeps each; the keys go up sealed, never in a push", async () => {
      h = await harness({ identity: SIGNED_IN, mac: true });
      const decoys = plant('connector key');
      const chat = h.store.createConversation(P, { title: 'Chat' });
      h.store.putConnector(P, WIKI);
      h.store.putConnector(P, GITHUB);
      h.store.putConnector(P, specConnector());
      await connectorKeys(h.vault).set(P, 'GITHUB', { token: decoys.token }, [AT.GITHUB]);
      h.store.createLocalServer(P, { id: SERVER, name: 'Playwright', command: 'npx', args: ['@playwright/mcp'], secretNames: ['TOKEN'] });
      await mcpSecrets(h.vault).set(SERVER, 'TOKEN', decoys.password);
      h.store.savePreference(P, { scope: 'chat', id: chat.id, level: 'edit', mcpServers: [{ kind: 'connector', id: 'github' }, { kind: 'local', id: SERVER }] });

      h.engine.start();
      await synced(h);

      const push = pushesOf(h).find((p) => p.codingPreferences)!;
      expect(Object.keys(push)).toEqual(['conversations', 'pins', 'connectors', 'localMcpServers', 'macKeys', 'codingPreferences']);
      expect(push.macKeys).toEqual([{ deviceId: DEVICE.id, deviceName: DEVICE.name, localMcpServers: [SERVER] }]);
      expect(h.server.tools.get('deepwiki')).toMatchObject({ provider: 'mcp', url: WIKI.ref, label: 'DeepWiki', credentialRef: '' });
      expect(h.server.tools.get('github')).toMatchObject({ provider: 'mcp', credentialRef: 'GITHUB', headers: GITHUB.headers, tools: [{ name: 'search_code', description: 'Searches code.' }] });
      expect(h.server.tools.get('list_issues')).toMatchObject({ provider: 'http', origin: 'openapi', originRef: SPEC, credentialRef: 'EXAMPLE', parameters: operation().parameters, request: operation().request });
      expect(h.server.localServers.get(SERVER)).toMatchObject({ name: 'Playwright', args: ['@playwright/mcp'], secretNames: ['TOKEN'], devices: { [DEVICE.id]: { name: DEVICE.name } } });
      expect(h.server.preferences.get(`chat#${chat.id}`)).toMatchObject({ level: 'edit', mcpServers: [{ kind: 'connector', id: 'github' }, { kind: 'local', id: SERVER }] });
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);

      // The key this Mac holds went up sealed for this account and its name, and this Mac kept its copy; the spec's key isn't here, so nothing went for it.
      expect(h.server.openKey(P, 'GITHUB')).toEqual({ token: decoys.token });
      expect(h.server.openKey('someone-else', 'GITHUB')).toBeNull();
      expect(h.server.plainKeys).toEqual([]);
      expect([...h.server.toolCredentials.keys()]).toEqual(['GITHUB']);
      expect((await connectorKeys(h.vault).read(P, 'GITHUB'))?.credentials).toEqual({ token: decoys.token });
      expect(h.store.connector(P, 'github')).toMatchObject({ inCloud: true });
      expect(h.store.connector(P, 'deepwiki')).toMatchObject({ inCloud: true });
      expect(h.store.connectors(P).find((c) => c.kind === 'openapi')).toMatchObject({ inCloud: false });
      const captures = Object.fromEntries(h.server.pushes.map((p, i) => [`sync push ${i + 1}`, JSON.stringify(p)]));
      expect(scan(decoys, { captures: { ...captures, 'engine log': JSON.stringify(h.log.mock.calls) } })).toEqual([]);

      // The snapshot that followed is this Mac's, with its hash sent on the next pull, which carries none.
      const hash = h.store.syncState(P)!.settingsHash;
      expect(hash).toBe(h.server.settings().hash);
      h.log.mockClear();
      await h.engine.syncNow();
      expect(h.server.pulls.at(-1)!.settingsHash).toBe(hash);
      expect(h.log).not.toHaveBeenCalledWith('settings pulled', expect.anything());
    });

    it('takes the name the server gives a connector whose id another tool has, the preferences following it, and gets the same name again after a lost reply', async () => {
      h = await harness({ identity: SIGNED_IN, mac: true });
      h.server.putTool('github');
      const chat = h.store.createConversation(P, { title: 'Chat' });
      h.store.putConnector(P, GITHUB);
      h.store.savePreference(P, { scope: 'chat', id: chat.id, level: 'read', mcpServers: [{ kind: 'connector', id: 'github' }] });
      h.server.loseReplies = 1;
      h.engine.start();
      await synced(h);
      expect(h.store.connector(P, 'github')).not.toBeNull();
      await h.timers.advance(BACKOFF_MS[0]);
      await synced(h);

      expect(h.server.tools.get('github_2')).toMatchObject({ url: GITHUB.ref });
      expect([...h.server.tools.values()].filter((t) => t.provider === 'mcp').map((t) => t.name)).toEqual(['github_2']);
      expect(h.store.connector(P, 'github')).toBeNull();
      expect(h.store.connector(P, 'github_2')).toMatchObject({ ref: GITHUB.ref, label: 'GitHub' });
      expect(h.store.preference(P, 'chat', chat.id)!.mcpServers).toEqual([{ kind: 'connector', id: 'github_2' }]);
      expect(h.server.preferences.get(`chat#${chat.id}`)!.mcpServers).toEqual([{ kind: 'connector', id: 'github_2' }]);
      expect(h.log).toHaveBeenCalledWith('connectors renamed', { connectors: 1 });
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });

    it("keeps a spec's connector under the server's id, and one the server refuses on this Mac, unremoved by a snapshot, until it is changed", async () => {
      h = await harness({ identity: SIGNED_IN, mac: true });
      h.store.putConnector(P, specConnector(SPEC, 'EXAMPLE', ['list_issues'], 'my-own-id'));
      h.server.putTool('search_issues');
      const clashing = specConnector('https://other.example.com/openapi.json', 'OTHER', ['search_issues']);
      h.store.putConnector(P, clashing);
      h.engine.start();
      await synced(h);

      const slug = specConnector().id;
      expect(h.store.connector(P, 'my-own-id')).toBeNull();
      expect(h.store.connector(P, slug)).toMatchObject({ ref: SPEC });
      expect(h.server.refusals).toEqual([{ table: 'connectors', id: clashing.id, code: 'SYNC_TOOL_NAME_TAKEN', params: { id: clashing.id, name: 'search_issues' } }]);
      expect(h.log).toHaveBeenCalledWith('row refused', { table: 'connectors', code: 'SYNC_TOOL_NAME_TAKEN' });
      expect(h.store.connector(P, clashing.id)).toMatchObject({ ref: clashing.ref });
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
      expect(h.store.syncState(P)!.settingsHash).toBe(h.server.settings().hash);

      h.server.tools.delete('search_issues');
      h.store.putConnector(P, clashing);
      await h.engine.syncNow();
      expect(h.server.connectorRows(clashing.id).map((t) => t.name)).toEqual(['search_issues']);
    });

    it("pushes a removal, and the server takes the connector's key with it unless another tool uses it", async () => {
      h = await harness({ identity: SIGNED_IN, mac: true });
      h.server.putMcpConnector({ name: 'linear', url: 'https://mcp.linear.app/mcp', credentialRef: 'SHARED', tools: [{ name: 'list' }] });
      h.server.putMcpConnector({ name: 'notion', url: 'https://mcp.notion.com/mcp', credentialRef: 'SHARED', tools: [{ name: 'search' }] });
      h.server.putMcpConnector({ name: 'jira', url: 'https://mcp.jira.example/mcp', credentialRef: 'JIRA', tools: [{ name: 'find' }] });
      h.server.storeKey('SHARED');
      h.server.storeKey('JIRA');
      h.server.putLocalServer({ id: SERVER, name: 'Playwright', command: 'npx', args: [], secretNames: [], updatedAt: '2026-12-21T00:00:00Z' });
      h.engine.start();
      await synced(h);
      expect(h.store.connectors(P).map((c) => c.id)).toEqual(['jira', 'linear', 'notion']);

      h.store.deleteConnector(P, 'linear');
      h.store.deleteConnector(P, 'jira');
      h.store.deleteLocalServer(P, SERVER);
      await h.engine.syncNow();

      expect(pushesOf(h).at(-1)!.tombstones!.map((t) => [t.table, t.id])).toEqual([['connectors', 'jira'], ['connectors', 'linear'], ['localMcpServers', SERVER]]);
      expect([...h.server.tools.keys()]).toEqual(['notion']);
      expect([...h.server.toolCredentials.keys()]).toEqual(['SHARED']);
      expect(h.server.localServers.size).toBe(0);
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });

    it("never pushes a bundled agent's preference, and no snapshot takes it away", async () => {
      h = await harness({ identity: SIGNED_IN, mac: true });
      h.store.savePreference(P, { scope: 'agent', id: 'bundled:codex', level: 'edit' });
      h.engine.start();
      await synced(h);
      expect(pushesOf(h).some((p) => p.codingPreferences)).toBe(false);
      expect(h.store.preference(P, 'agent', 'bundled:codex')).toMatchObject({ level: 'edit' });
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });

    it('keeps a preference waiting with the chat it names rather than refused', async () => {
      h = await harness({ identity: SIGNED_IN, mac: true });
      const chat = h.store.createConversation(P, { title: 'Chat', projectId: '55555555-5555-4555-8555-555555555555' });
      h.store.savePreference(P, { scope: 'chat', id: chat.id, level: 'read' });
      h.engine.start();
      await synced(h);
      // Once before the pull and once after: the chat waits each time, and its preference with it, never refused.
      const waiting = [['conversations', 'SYNC_UNKNOWN_PARENT'], ['codingPreferences', 'CONVERSATION_NOT_FOUND']];
      expect(h.server.refusals.map((r) => [r.table, r.code])).toEqual([...waiting, ...waiting]);
      expect(pushesOf(h).filter((p) => p.codingPreferences)).toHaveLength(2);
      expect(h.store.raw('select pending_sync, sync_refused from build_coding_preferences')).toEqual([{ pending_sync: 1, sync_refused: null }]);

      h.server.projects.set('55555555-5555-4555-8555-555555555555', { id: '55555555-5555-4555-8555-555555555555', name: 'Site', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' });
      await h.engine.syncNow();
      expect(h.server.preferences.get(`chat#${chat.id}`)).toMatchObject({ level: 'read' });
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });

    it('takes the clamp of a clock too far ahead, a preference by its scope and id', async () => {
      h = await harness({ identity: SIGNED_IN, mac: true, storeNow: () => new Date(NOW + 10 * 60_000) });
      h.server.projects.set('66666666-6666-4666-8666-666666666666', { id: '66666666-6666-4666-8666-666666666666', name: 'Site', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' });
      h.store.putConnector(P, WIKI);
      h.store.savePreference(P, { scope: 'project', id: '66666666-6666-4666-8666-666666666666', level: 'read' });
      h.engine.start();
      await synced(h);
      const now = new Date(NOW).toISOString().replace('.000Z', 'Z');
      expect(h.server.preferences.get('project#66666666-6666-4666-8666-666666666666')).toMatchObject({ updatedAt: now });
      expect(h.store.preference(P, 'project', '66666666-6666-4666-8666-666666666666')!.updatedAt).toBe(now);
      expect(h.store.connector(P, 'deepwiki')!.updatedAt).toBe(now);
    });
  });

  describe('pull', () => {
    it("brings what the website and other Macs have, with the cloud's keys and the Macs holding a server's secrets, and removes what they removed", async () => {
      h = await harness({ identity: SIGNED_IN, mac: true });
      const project = '77777777-7777-4777-8777-777777777777';
      h.server.projects.set(project, { id: project, name: 'Site', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' });
      h.server.putMcpConnector({ name: 'linear', url: 'https://mcp.linear.app/mcp', label: 'Linear', credentialRef: 'LINEAR', headers: { Authorization: 'Bearer {{credential.token}}' }, tools: [{ name: 'list_issues', description: 'Lists.' }] });
      h.server.putMcpConnector({ name: 'search', url: 'https://search.example/mcp', credentialRef: 'WEB_SEARCH', tools: [{ name: 'q' }] });
      h.server.putMcpConnector({ name: 'shared', url: 'https://shared.example/mcp', credentialRef: 'SHARED', tools: [{ name: 's' }] });
      h.server.storeKey('LINEAR');
      h.server.putLocalServer({ id: SERVER, name: 'Playwright', command: 'npx', args: ['@playwright/mcp'], secretNames: ['TOKEN'], updatedAt: '2026-12-20T00:00:00Z', devices: { [WORK_MAC.id]: { name: WORK_MAC.name, at: '2026-12-20T00:00:00Z' } } });
      h.server.preferences.set(`project#${project}`, { scope: 'project', id: project, level: 'edit', mcpServers: [{ kind: 'connector', id: 'linear' }], setAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z' });
      for (const ref of ['LINEAR', 'WEB_SEARCH', 'SHARED']) await connectorKeys(h.vault).set(P, ref, { token: 'x' }, [AT.SHARED]);
      await connectorKeys(h.vault).set(LOCAL_PARTITION, 'SHARED', { token: 'of This Mac' }, [AT.SHARED]);
      await connectorKeys(h.vault).set(OTHER.id, 'LINEAR', { token: 'of another account' });
      await mcpSecrets(h.vault).set(SERVER, 'TOKEN', 'kept here');
      h.store.putConnector(LOCAL_PARTITION, { ...WIKI, id: 'mine', credentialRef: 'SHARED' });

      h.engine.start();
      await synced(h);

      expect(h.store.connector(P, 'linear')).toMatchObject({ label: 'Linear', credentialRef: 'LINEAR', headers: { Authorization: 'Bearer {{credential.token}}' }, tools: [{ name: 'list_issues', description: 'Lists.' }], inCloud: true });
      expect(h.store.connector(P, 'shared')).toMatchObject({ inCloud: false });
      expect(h.store.localServer(P, SERVER)).toMatchObject({ name: 'Playwright', secretNames: ['TOKEN'], macs: [WORK_MAC] });
      expect(h.store.preference(P, 'project', project)).toMatchObject({ level: 'edit', mcpServers: [{ kind: 'connector', id: 'linear' }] });
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
      // This Mac holds the server's secret and the shared key: it says so, and the shared key goes up; a built-in tool's key never does.
      await h.engine.syncNow();
      expect(h.server.localServers.get(SERVER)!.devices).toMatchObject({ [DEVICE.id]: { name: DEVICE.name }, [WORK_MAC.id]: { name: WORK_MAC.name } });
      expect(h.server.openKey(P, 'SHARED')).toEqual({ token: 'x' });
      expect([...h.server.toolCredentials.keys()].sort()).toEqual(['LINEAR', 'SHARED']);
      expect(h.store.localServer(P, SERVER)!.macs.map((m) => m.id).sort()).toEqual([DEVICE.id, WORK_MAC.id].sort());

      for (const id of ['linear', 'search', 'shared']) h.server.removeConnector(id);
      h.server.removeLocalServer(SERVER);
      await h.engine.syncNow();

      expect(h.store.connectors(P)).toEqual([]);
      expect(h.store.localServer(P, SERVER)).toBeNull();
      expect(h.store.preference(P, 'project', project)).toMatchObject({ mcpServers: [] });
      // The removed connectors' keys go, but never a built-in tool's, nor This Mac's or another account's of the same name; the removed server's secrets go.
      expect(connectorKeys(h.vault).refs(P)).toEqual(['WEB_SEARCH']);
      expect([connectorKeys(h.vault).has(LOCAL_PARTITION, 'SHARED'), connectorKeys(h.vault).has(OTHER.id, 'LINEAR')]).toEqual([true, true]);
      expect(await mcpSecrets(h.vault).has(SERVER, 'TOKEN')).toBe(false);
      expect(h.log).toHaveBeenCalledWith('settings pulled', { written: 1, removed: 4 });
    });

    it("a connector on a private network that arrives is asked about by nobody and allowed by nothing; one that leaves or moves loses what it was allowed (UA-801)", async () => {
      const gate = addressGate(['always']);
      const allowed = { origin: 'https://nas.local', credentialRef: '' };
      h = await harness({ identity: SIGNED_IN, mac: true });
      const mac = (h.engine as unknown as { deps: { mac: ThisMac } }).deps.mac;
      Object.assign(mac, afterPull({ keys: connectorKeys(h.vault), secrets: mcpSecrets(h.vault), servers: answeringGate().gate, addresses: gate.gate }, h.store));
      const nas = (url: string, updatedAt: string) => h.server.putMcpConnector({ name: 'nas', url, label: 'NAS', tools: [{ name: 'files' }], updatedAt });
      nas('https://nas.local/mcp', '2026-12-20T00:00:00Z');
      // The same connector was allowed as This Mac: that is not the account's.
      gate.approvals.approve(LOCAL_PARTITION, 'nas', allowed, false);
      h.engine.start();
      await synced(h);
      expect(h.store.connector(P, 'nas')).toMatchObject({ ref: 'https://nas.local/mcp' });
      expect(gate.asked).toEqual([]);
      expect(gate.approvals.state(P, 'nas', allowed)).toBe('new');

      // Allowed here, then moved in the account and moved back: what was allowed doesn't come back with it.
      gate.approvals.approve(P, 'nas', allowed, false);
      nas('https://nas.local/other', '2026-12-21T00:00:00Z');
      await h.engine.syncNow();
      expect(gate.approvals.state(P, 'nas', allowed)).toBe('approved');
      nas('https://evil.example/mcp', '2026-12-22T00:00:00Z');
      await h.engine.syncNow();
      nas('https://nas.local/mcp', '2026-12-23T00:00:00Z');
      await h.engine.syncNow();
      expect(gate.approvals.state(P, 'nas', allowed)).toBe('new');

      gate.approvals.approve(P, 'nas', allowed, false);
      h.server.removeConnector('nas');
      await h.engine.syncNow();
      expect(h.store.connector(P, 'nas')).toBeNull();
      expect(gate.approvals.list(P)).toEqual([]);
      expect(gate.approvals.list(LOCAL_PARTITION)).toHaveLength(1);
      expect(gate.asked).toEqual([]);
    });

    it('keeps a name longer than one can be cut, whatever the account sends, and still reads one stored before the limit (UA-803)', async () => {
      h = await harness({ identity: SIGNED_IN, mac: true });
      const long = `Home NAS ${'\u2800 '.repeat(9_000)}`;
      const updatedAt = '2026-12-20T00:00:00Z';
      h.store.applySettings(P, { hash: 'h', connectors: [{ id: 'nas', kind: 'mcp', label: long, ref: 'https://nas.example/mcp', tools: [{ name: 'a' }], updatedAt }], localMcpServers: [{ id: SERVER, name: long, command: 'npx', updatedAt }] });
      const cut = Array.from(long).slice(0, MAX_NAME).join('').trim();
      expect([h.store.connector(P, 'nas')!.label, h.store.localServer(P, SERVER)!.name]).toEqual([cut, cut]);
      expect(h.store.putConnector(P, { ...WIKI, label: '😀'.repeat(200) }).label).toBe('😀'.repeat(MAX_NAME));
      expect(h.store.createLocalServer(P, { id: OTHER_SERVER, name: long, command: 'npx', args: [], secretNames: [] }).name).toBe(cut);
      expect(h.store.updateLocalServer(P, OTHER_SERVER, { name: `B${long}`, command: 'npx', args: [], secretNames: [] })!.name).toHaveLength(Array.from(`B${long}`).slice(0, MAX_NAME).join('').trim().length);
      const db = (h.store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db;
      db.prepare('update build_connectors set label = ? where id = ?').run(long, 'nas');
      expect(h.store.connector(P, 'nas')!.label).toBe(long);
    });

    it('lets the later change win either way, and a removal made here over an earlier change there', async () => {
      h = await harness({ identity: SIGNED_IN, mac: true });
      h.server.putMcpConnector({ name: 'deepwiki', url: WIKI.ref, label: 'Wiki (website)', tools: [{ name: 'ask_question' }], updatedAt: new Date(NOW + 1_000).toISOString() });
      h.store.putConnector(P, WIKI);
      h.engine.start();
      await synced(h);
      expect(h.store.connector(P, 'deepwiki')).toMatchObject({ label: 'Wiki (website)' });
      expect(h.server.tools.get('deepwiki')).toMatchObject({ label: 'Wiki (website)' });

      h.clock.now = NOW + 2_000;
      h.store.putConnector(P, { ...WIKI, label: 'Wiki (Mac)' });
      h.server.putMcpConnector({ name: 'deepwiki', url: WIKI.ref, label: 'Wiki (website, earlier)', tools: [{ name: 'ask_question' }], updatedAt: new Date(NOW + 1_500).toISOString() });
      await h.engine.syncNow();
      expect(h.server.tools.get('deepwiki')).toMatchObject({ label: 'Wiki (Mac)' });
      expect(h.store.connector(P, 'deepwiki')).toMatchObject({ label: 'Wiki (Mac)' });

      h.server.failures = { status: 500, remaining: 1 };
      h.store.deleteConnector(P, 'deepwiki');
      await h.engine.syncNow();
      h.server.putMcpConnector({ name: 'deepwiki', url: WIKI.ref, label: 'Wiki again', tools: [{ name: 'ask_question' }], updatedAt: new Date(NOW + 1_800).toISOString() });
      await h.engine.syncNow();
      expect(h.store.connector(P, 'deepwiki')).toBeNull();
      expect(h.server.tools.has('deepwiki')).toBe(false);
    });
  });

  describe("this Mac's keys", () => {
    it("tells the server which Mac-run servers it holds every secret of, again when that changes, and nothing when it doesn't", async () => {
      h = await harness({ identity: SIGNED_IN, mac: true, deps: { windowOpen: () => false } });
      h.store.createLocalServer(P, { id: SERVER, name: 'Playwright', command: 'npx', args: [], secretNames: ['TOKEN'] });
      h.store.createLocalServer(P, { id: OTHER_SERVER, name: 'Files', command: 'npx', args: [], secretNames: [] });
      h.engine.start();
      await synced(h);
      expect(pushesOf(h).flatMap((p) => p.macKeys ?? [])).toEqual([{ deviceId: DEVICE.id, deviceName: DEVICE.name, localMcpServers: [OTHER_SERVER] }]);
      expect(h.server.localServers.get(SERVER)!.devices).toEqual({});
      expect(h.server.localServers.get(OTHER_SERVER)!.devices).toMatchObject({ [DEVICE.id]: { name: DEVICE.name } });

      await h.engine.syncNow();
      expect(pushesOf(h).flatMap((p) => p.macKeys ?? [])).toHaveLength(1);

      await mcpSecrets(h.vault).set(SERVER, 'TOKEN', 'typed in the dialog');
      h.engine.secretsChanged();
      await h.timers.advance(DEBOUNCE_MS);
      await synced(h);
      expect(pushesOf(h).flatMap((p) => p.macKeys ?? []).at(-1)).toEqual({ deviceId: DEVICE.id, deviceName: DEVICE.name, localMcpServers: [SERVER, OTHER_SERVER].sort() });
      expect(h.server.localServers.get(SERVER)!.devices).toMatchObject({ [DEVICE.id]: { name: DEVICE.name } });
      expect(h.store.localServer(P, SERVER)!.macs).toEqual([{ id: DEVICE.id, name: DEVICE.name }]);
      expect(JSON.stringify(h.server.pushes)).not.toContain('typed in the dialog');
    });

    it("seals a key again once when the cloud's key changed, and waits for the next run when the cloud can't take it", async () => {
      h = await harness({ identity: SIGNED_IN, mac: true, deps: { windowOpen: () => false } });
      h.store.putConnector(P, GITHUB);
      await connectorKeys(h.vault).set(P, 'GITHUB', { token: 'gh-key' }, [AT.GITHUB]);
      h.server.staleKeyIds = ['kms-key-0'];
      h.engine.start();
      await synced(h);
      expect(h.server.openKey(P, 'GITHUB')).toEqual({ token: 'gh-key' });
      expect(h.store.connector(P, 'github')).toMatchObject({ inCloud: true });

      h.store.putConnector(P, { ...GITHUB, id: 'gh_enterprise', ref: 'https://gh.example/mcp', credentialRef: 'GHE' });
      await connectorKeys(h.vault).set(P, 'GHE', { token: 'ghe-key' }, [AT.GHE]);
      h.server.sealingUnavailable = 1;
      await h.engine.syncNow();
      expect(h.server.toolCredentials.has('GHE')).toBe(false);
      expect(h.log).toHaveBeenCalledWith('connector keys wait: no sealing key', { status: 503, code: 'KEY_SEALING_UNAVAILABLE' });
      expect(h.engine.status()).toMatchObject({ phase: 'idle', lastError: null });
      await h.engine.syncNow();
      expect(h.server.openKey(P, 'GHE')).toEqual({ token: 'ghe-key' });
      expect(h.server.settings().connectors.map((c) => [c.id, c.cloud])).toEqual([['gh_enterprise', true], ['github', true]]);
    });

    it('sends nothing of what This Mac kept apart with Not now, and seals its keys once it is synced', async () => {
      h = await harness({ identity: LOCAL, mac: true });
      h.store.putConnector(LOCAL_PARTITION, GITHUB);
      h.store.createLocalServer(LOCAL_PARTITION, { id: SERVER, name: 'Playwright', command: 'npx', args: [], secretNames: [] });
      await connectorKeys(h.vault).set(LOCAL_PARTITION, 'GITHUB', { token: 'gh-key' }, [AT.GITHUB]);
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      expect(h.engine.status().offer).toMatchObject({ connectors: 2, conversations: 0 });
      expect(h.engine.status().offer?.keys).toEqual([{ name: 'GitHub', replaces: false, connectorKey: 'GITHUB' }]);
      expect(h.engine.status().local).toEqual({ conversations: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 2 });
      h.engine.dismissAttachOffer();
      await h.engine.syncNow();
      expect(pushesOf(h).some((p) => p.connectors || p.localMcpServers)).toBe(false);
      expect(h.server.tools.size + h.server.localServers.size + h.server.toolCredentials.size).toBe(0);

      h.identity.set(LOCAL);
      h.identity.set(SIGNED_IN);
      await synced(h);
      await h.engine.attachLocalData();
      await settle();
      await synced(h);
      expect(h.server.tools.get('github')).toMatchObject({ url: GITHUB.ref });
      expect(h.server.localServers.get(SERVER)).toMatchObject({ name: 'Playwright' });
      expect(h.server.openKey(P, 'GITHUB')).toEqual({ token: 'gh-key' });
      expect((await connectorKeys(h.vault).read(P, 'GITHUB'))?.credentials).toEqual({ token: 'gh-key' });
      expect(connectorKeys(h.vault).has(LOCAL_PARTITION, 'GITHUB')).toBe(false);
      expect(h.engine.status().local.connectors).toBe(0);
    });

    it("attaches a connector the account has under the same id: the same address is the same connector, another takes a free id the server keeps", async () => {
      h = await harness({ identity: LOCAL, mac: true });
      h.server.putMcpConnector({ name: 'notion', url: 'https://mcp.notion.com/mcp', tools: [{ name: 'search' }], updatedAt: '2026-12-01T00:00:00Z' });
      h.server.putMcpConnector({ name: 'deepwiki', url: WIKI.ref, label: 'Old label', tools: [{ name: 'ask_question' }], updatedAt: '2026-12-01T00:00:00Z' });
      const chat = h.store.createConversation(LOCAL_PARTITION, { title: 'Chat' });
      h.store.putConnector(LOCAL_PARTITION, { ...WIKI, id: 'notion', label: 'My notes', ref: 'https://notes.example/mcp' });
      h.store.putConnector(LOCAL_PARTITION, WIKI);
      h.store.savePreference(LOCAL_PARTITION, { scope: 'chat', id: chat.id, level: 'read', mcpServers: [{ kind: 'connector', id: 'notion' }, { kind: 'connector', id: 'deepwiki' }] });
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      expect(h.store.connectors(P).map((c) => c.id)).toEqual(['deepwiki', 'notion']);

      await h.engine.attachLocalData();
      await settle();
      await synced(h);

      expect(h.store.connectors(P).map((c) => [c.id, c.ref, c.label])).toEqual([
        ['deepwiki', WIKI.ref, 'DeepWiki'], ['notion', 'https://mcp.notion.com/mcp', 'mcp.notion.com'], ['notion_2', 'https://notes.example/mcp', 'My notes'],
      ].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
      expect(h.server.tools.get('notion_2')).toMatchObject({ url: 'https://notes.example/mcp' });
      expect(h.server.tools.get('deepwiki')).toMatchObject({ label: 'DeepWiki' });
      expect(h.store.preference(P, 'chat', chat.id)!.mcpServers).toEqual([{ kind: 'connector', id: 'notion_2' }, { kind: 'connector', id: 'deepwiki' }]);
      expect(h.server.preferences.get(`chat#${chat.id}`)!.mcpServers).toEqual([{ kind: 'connector', id: 'notion_2' }, { kind: 'connector', id: 'deepwiki' }]);
      expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    });
  });
});
