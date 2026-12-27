import fs from 'fs';
import path from 'path';
import { EngineItems } from '../../src/engine/items';
import { EngineSync } from '../../src/engine/sync';
import { accountGone, accountSignedOut, afterPull, afterSidecarSync, attachConnectors, forgetPartition, type KeptHere } from '../../src/main/forgetting';
import type { AddressAsked } from '../../src/runner/mcp-bridge/addressApproval';
import { mcpSecrets, MemoryVault } from '../../src/runner/secrets';
import type { LocalServer } from '../../src/runner/mcpServers';
import { addressGate } from '../helpers/addressGate';
import { noted } from '../helpers/attachNotes';
import { connectorKeys } from '../helpers/connectorKeys';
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
    await connectorKeys(mac.vault).set(P, 'LINEAR', { token: 'x' });
    await connectorKeys(mac.vault).set(P, 'STILL_USED', { token: 'x' });
    await connectorKeys(mac.vault).set('cus_2', 'LINEAR', { token: 'x' });
    await connectorKeys(mac.vault).set(P, 'WEB_SEARCH', { token: 'x' });
    let connectors = [{ id: 'nas', kind: 'mcp', label: 'NAS', ref: 'https://nas.local/mcp', credentialRef: '' }];
    let up = false;
    const request = async ({ path }: { path: string }) => {
      if (!up) throw new Error('The engine is not running.');
      const tools = ['nas', 'wiki'].map((name) => ({ name, provider: 'mcp', request: '{}', discoveredTools: '[]' }));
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
    // The sidecar names what the pull removed; another connector of the account may name the same key.
    connectors = [{ id: 'wiki', kind: 'mcp', label: 'Wiki', ref: 'https://wiki.example/mcp', credentialRef: 'STILL_USED' }];
    await post({ removedKeys: ['LINEAR', 'WEB_SEARCH', 'NEVER_HERE', 'STILL_USED'], removedServers: [{ id: SERVER, secretNames: ['TOKEN'] }] });
    expect(await mcpSecrets(mac.vault).has(SERVER, 'TOKEN')).toBe(false);
    expect(connectorKeys(mac.vault).refs(P)).toEqual(['WEB_SEARCH', 'STILL_USED']);
    expect(connectorKeys(mac.vault).has('cus_2', 'LINEAR')).toBe(true);
    expect(await mac.allowed()).toEqual([false, false]);
    expect(uploaded).toEqual([P, P, P]);
  });

  it("This Mac's connectors became an account's: their keys, where each may go, and the private addresses allowed for them go along, and one the account has of its own stays without a yes (UA-663)", async () => {
    const vault = new MemoryVault();
    const keys = connectorKeys(vault);
    const { gate, approvals } = addressGate(['deny'], true, keys);
    const nas = { origin: 'https://nas.local', credentialRef: 'NAS_KEY' };
    const setUp = async () => {
      await keys.set('local', 'NAS_KEY', { token: 'mine' }, ['https://nas.local']);
      await keys.set('local', 'WIKI', { token: 'mine' }, ['https://wiki.example']);
      await keys.set(P, 'WIKI', { token: 'theirs' }, ['https://elsewhere.example']);
      approvals.approve('local', 'nas', nas, false);
    };
    const sync = (replace?: (ref: string) => boolean) => {
      const moves = attachConnectors(keys, gate);
      const found = moves.present('local', P);
      return moves.move('local', P, { ...found, keys: noted(found.keys, replace) });
    };
    await setUp();
    expect(await sync()).toEqual({ moved: 1, kept: 1 });
    expect([keys.refs('local'), keys.refs(P).sort(), keys.addressesOf(P, 'NAS_KEY'), keys.addressesOf(P, 'WIKI')]).toEqual([['WIKI'], ['NAS_KEY', 'WIKI'], ['https://nas.local'], ['https://elsewhere.example']]);
    expect((await keys.read(P, 'WIKI'))?.credentials).toEqual({ token: 'theirs' });
    expect([approvals.list('local'), approvals.state(P, 'nas', nas)]).toEqual([[], 'approved']);
    await setUp();
    expect(await sync((ref) => ref === 'WIKI')).toEqual({ moved: 2, kept: 0 });
    expect([(await keys.read(P, 'WIKI'))?.credentials, keys.addressesOf(P, 'WIKI')]).toEqual([{ token: 'mine' }, ['https://wiki.example']]);
  });

  it("an account's data removed from this Mac takes its connector keys and everything allowed for them, and nobody else's nor a built-in tool's (UA-663)", async () => {
    const vault = new MemoryVault();
    const keys = connectorKeys(vault);
    const { gate, approvals } = addressGate(['deny'], true, keys);
    for (const partition of [P, 'local', 'cus_2']) {
      await keys.set(partition, 'NAS_KEY', { token: 'x' }, ['https://nas.local']);
      approvals.approve(partition, 'nas', { origin: 'https://nas.local', credentialRef: 'NAS_KEY' }, false);
    }
    await keys.set(P, 'WEB_SEARCH', { api_key: 'x' });
    // The vendor keys of an account whose sign-in ran out are here still: they go too.
    for (const partition of [P, 'local', 'cus_2']) await vault.set('llm', `${partition}/openai`, 'sk');
    await forgetPartition(P, { vault, connectorKeys: keys }, gate);
    expect(vault.names('llm').sort()).toEqual(['cus_2/openai', 'local/openai']);
    expect([keys.refs(P), approvals.list(P)]).toEqual([['WEB_SEARCH'], []]);
    for (const partition of ['local', 'cus_2']) expect([partition, keys.goesTo(partition, 'NAS_KEY', 'https://nas.local'), approvals.list(partition).length]).toEqual([partition, true, 1]);
    // The key that comes back later goes nowhere unasked.
    await keys.set(P, 'NAS_KEY', { token: 'x' });
    expect(keys.addressesOf(P, 'NAS_KEY')).toEqual([]);
  });

  it("an account that was signed out, or is gone from the server, has its keys deleted only after the last one on its way to it arrived (UA-663)", async () => {
    const vault = new MemoryVault();
    const keys = connectorKeys(vault);
    const calls: string[] = [];
    let arrive!: () => void;
    const attach = {
      forget: (account: string) => void calls.push(`forgotten ${account}`),
      keysAtRest: () => new Promise<void>((resolve) => { arrive = () => void keys.set(P, 'WIKI', { token: 'x' }).then(resolve); }),
    };
    const out = accountSignedOut(P, { vault, connectorKeys: keys }, attach);
    await settle();
    arrive();
    expect([await out, keys.own(P)]).toEqual([{ keysRemoved: 1 }, []]);
    const gone = accountGone(P, attach, async () => { calls.push(`deleted with ${keys.own(P).length}`); });
    await settle();
    arrive();
    await gone;
    expect(calls).toEqual([`forgotten ${P}`, 'deleted with 1']);
    expect(await accountSignedOut(P, { vault, connectorKeys: keys }, null)).toEqual({ keysRemoved: 1 });
  });

  it('main.ts runs them, over the gates the app asks with', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'main.ts'), 'utf8');
    expect(main).toContain('const kept: KeptHere = { keys, secrets, servers: localServerGate, addresses: addressGate };');
    expect(main).toContain('...afterPull(kept, store),');
    expect(main).toMatch(/sidecarSync\.onKeys\(\(posted\) => \{\s+void afterSidecarSync\(posted, kept, engine\.items,/);
    // The app's own sync and the sidecar's.
    expect(main.split('attachConnectors: attachConnectors(keys, addressGate),')).toHaveLength(3);
    expect(main).toContain('forgetPartition: (partition) => forgetPartition(partition, accountKeys(), addressGate),');
    // An attach is noted in one place for both, read before an earlier version's keys are handed out, and finished first.
    expect(main).toContain('const connectorsLoaded: AfterLoad = handOut(oldKeys, attachNotes);');
    expect(main).toMatch(/if \(state\.kind === 'ready'\) void sidecarSync\.engineReady\(\)\.finally\(readOldKeys\);/);
    expect(main).toContain('void sidecarSync?.identityChanged();');
    // A key that changed takes what was answered about it along, a sign-out the account's keys, and only the account in use has a key uploaded.
    expect(main).toMatch(/keys\.onChange\(\(\{ partition, credentialRef, what \}\) => \{\s+if \(what === 'changed'\) addressGate\.forgetKey\(partition, credentialRef\);/);
    expect(main).toContain('signedOut: (user) => accountSignedOut(user.id, accountKeys(), localAttach()),');
    expect(main).toMatch(/accountGone: \(user\) => accountGone\(user\.id, localAttach\(\), \(\) => accountDeleted\(\{ \.\.\.accountKeys\(\),/);
    expect(main).toContain('localAttach = () => (sidecarSync ?? sync).attach;');
    expect(main).toContain('finishAttach: () => (sidecarSync ?? sync).finishAttach(),');
    expect(main).toContain('detached: () => identityService.detached,');
    expect(main).toContain("if (identity.mode === 'signedIn' && identity.user.id === partition) void uploadKeys(partition);");
    // The offer, the approval dialog, the sign-out question and the upload go by one rule about the cloud's copy.
    expect(main).toContain('LOCAL_PARTITION, account, (ref) => keyUploader()?.cloudHasOne(account, ref) ?? false);');
    expect(main).toContain('goesUp: (partition, credentialRef, origin) => keyUploader()?.followsLeave(partition, credentialRef, origin) ?? false,');
    expect(main).toMatch(/keyUploader = \(\) => sync\.keyUploader;[\s\S]*keyUploader = \(\) => uploader;/);
  });
});
