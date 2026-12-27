import fs from 'fs';
import path from 'path';
import { EngineItems } from '../../src/engine/items';
import { EngineSync } from '../../src/engine/sync';
import { afterPull, afterSidecarSync, type KeptHere } from '../../src/main/forgetting';
import type { AddressAsked } from '../../src/runner/mcp-bridge/addressApproval';
import { connectorKeys, mcpSecrets, MemoryVault } from '../../src/runner/secrets';
import type { LocalServer } from '../../src/runner/mcpServers';
import { addressGate } from '../helpers/addressGate';
import { answeringGate } from '../helpers/localServerGate';
import { Harness, harness, settle, synced, USER } from '../sync/harness';

const P = USER.id;
const SERVER = `lms_${'a'.repeat(32)}`;
const NAS: AddressAsked = { partition: P, connectorId: 'nas', name: 'NAS', origin: 'https://nas.local', addresses: ['192.168.1.20'], credentialRef: '', viaProxy: false, internalName: true };
const PLAYWRIGHT: LocalServer = { kind: 'local', id: SERVER, name: 'Playwright', command: 'npx', args: ['-y'], secretNames: ['TOKEN'] };

/** This Mac: an agent was allowed the connector and the server once, a run always; the server has a secret, a removed connector a key. */
async function kept(vault = new MemoryVault()) {
  const addresses = addressGate(['once', 'deny']);
  const servers = answeringGate('once');
  const here: KeptHere = { keys: connectorKeys(vault), secrets: mcpSecrets(vault), servers: servers.gate, addresses: addresses.gate };
  await mcpSecrets(vault).set(SERVER, 'TOKEN', 'x');
  expect(await addresses.gate.allow(NAS, 'agent')).toBe(true);
  expect(await servers.gate.allow(PLAYWRIGHT, 'agent')).not.toBeNull();
  const allowed = async () => {
    const before = [addresses.asked.length, servers.asked.length];
    await addresses.gate.allow(NAS, 'agent');
    await servers.gate.allow(PLAYWRIGHT, 'agent');
    return [addresses.asked.length === before[0], servers.asked.length === before[1]];
  };
  return { vault, addresses, servers, here, allowed };
}

describe('what this Mac keeps beside the account, once a sync ran (UA-681, UA-801)', () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.cleanup();
    h = undefined;
  });

  it("the app's own sync: a removed connector is no longer allowed its address, a removed server neither its command nor its secret; what stays, stays", async () => {
    h = await harness({ identity: { mode: 'signedIn', user: USER }, mac: true });
    const mac = await kept(h.vault);
    Object.assign((h.engine as unknown as { deps: { mac: object } }).deps.mac, afterPull(mac.here, h.store));
    h.server.putMcpConnector({ name: 'nas', url: 'https://nas.local/mcp', label: 'NAS', tools: [{ name: 'files' }], updatedAt: '2026-12-20T00:00:00Z' });
    h.server.putLocalServer({ id: SERVER, name: 'Playwright', command: 'npx', args: ['-y'], secretNames: ['TOKEN'], updatedAt: '2026-12-20T00:00:00Z' });
    h.engine.start();
    await synced(h);
    expect(h.store.connector(P, 'nas')).not.toBeNull();
    expect(h.store.localServer(P, SERVER)).not.toBeNull();
    expect(await mac.allowed()).toEqual([true, true]);
    h.server.removeConnector('nas');
    h.server.removeLocalServer(SERVER);
    await h.engine.syncNow();
    expect(await mcpSecrets(h.vault).has(SERVER, 'TOKEN')).toBe(false);
    expect(await mac.allowed()).toEqual([false, false]);
  });

  it("the sidecar's sync: the same, after it loaded what is left, with the removed connectors' keys, never a built-in tool's", async () => {
    const mac = await kept();
    await connectorKeys(mac.vault).set('LINEAR', { token: 'x' });
    await connectorKeys(mac.vault).set('WEB_SEARCH', { token: 'x' });
    let connectors = [{ id: 'nas', kind: 'mcp', label: 'NAS', ref: 'https://nas.local/mcp', credentialRef: '' }];
    let up = false;
    const request = async ({ path }: { path: string }) => {
      if (!up) throw new Error('The engine is not running.');
      const tools = [{ name: 'nas', provider: 'mcp', request: '{}', discoveredTools: '[]' }];
      const rows = path === '/api/v1/connectors' ? { connectors } : { tools, servers: [], preferences: [] };
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(rows)) };
    };
    const client = new EngineSync({ request, identity: () => ({ mode: 'signedIn', user: USER }), log: () => undefined } as unknown as ConstructorParameters<typeof EngineSync>[0]);
    const uploaded: string[] = [];
    const items = new EngineItems(request);
    client.onKeys((posted) => void afterSidecarSync(posted, mac.here, items, async (account) => uploaded.push(account)));
    const post = async (body: object) => {
      client.keysPosted({ account: P, removedKeys: [], removedServers: [], ...body });
      await settle();
    };

    // Before anything was loaded nothing looks gone; a connector that is there stays allowed.
    await post({});
    up = true;
    await post({});
    expect(await mac.allowed()).toEqual([true, true]);
    connectors = [];
    await post({ removedKeys: ['LINEAR', 'WEB_SEARCH', 'NEVER_HERE'], removedServers: [{ id: SERVER, secretNames: ['TOKEN'] }] });
    expect(await mcpSecrets(mac.vault).has(SERVER, 'TOKEN')).toBe(false);
    expect(connectorKeys(mac.vault).refs()).toEqual(['WEB_SEARCH']);
    expect(await mac.allowed()).toEqual([false, false]);
    expect(uploaded).toEqual([P, P, P]);
  });

  it('main.ts runs both, over the gates the app asks with', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'main.ts'), 'utf8');
    expect(main).toContain('const kept: KeptHere = { keys, secrets, servers: localServerGate, addresses: addressGate };');
    expect(main).toContain('...afterPull(kept, store),');
    expect(main).toMatch(/sidecarSync\.onKeys\(\(posted\) => \{\s+void afterSidecarSync\(posted, kept, engine\.items,/);
  });
});
