import { HeldConnectors } from '../../src/connectors/held';
import { connectorTarget } from '../../src/engine/app';
import { MemoryVault } from '../../src/runner/secrets';
import { DENIED_FOR_MS } from '../../src/runner/mcp-bridge/questions';
import { tempStore } from '../facade/handlers/fakeRequest';
import { addressGate } from '../helpers/addressGate';
import { connectorKeys } from '../helpers/connectorKeys';

const DNS: Record<string, string[]> = { 'mcp.example.com': ['93.184.216.34'], 'nas.local': ['192.168.1.20'], 'api.corp.example': ['10.0.0.5'], 'api.example.com': ['93.184.216.34'], 'meta.example.com': ['169.254.169.254'], 'fake.example.com': ['198.18.0.5'] };

describe("where an agent's connector call may go, through the gateway (UA-801)", () => {
  let temp: ReturnType<typeof tempStore>;
  beforeEach(() => {
    temp = tempStore();
  });
  afterEach(() => temp.cleanup());

  async function reach(connector: { kind: 'mcp'; ref: string } | { kind: 'openapi'; url: string }, answers: Parameters<typeof addressGate>[0] = ['deny'], attended = true, goesTo: string[] = []) {
    const keys = connectorKeys(new MemoryVault());
    const gate = addressGate(answers, attended, keys);
    await keys.set('local', 'KEY', { token: 'x' }, goesTo);
    temp.store.putConnector('local', connector.kind === 'mcp'
      ? { id: 'c', kind: 'mcp', label: 'C', ref: connector.ref, credentialRef: 'KEY', tools: [{ name: 'a', description: '' }] }
      : { id: 'c', kind: 'openapi', label: 'C', ref: 'https://api.example.com/openapi.json', credentialRef: 'KEY', operations: [{ name: 'a', request: { url: connector.url } }] });
    const deps = { connectors: new HeldConnectors(temp.store, keys), items: { load: async () => undefined }, addressGate: gate.gate, remote: { lookup: async (host: string) => DNS[host] } };
    const go = async () => {
      const target = (await connectorTarget(deps, 'local', 'c'))!;
      return target.reach(target.base).then((addresses) => [...addresses], (error: { code?: string }) => error.code);
    };
    return { gate, keys, deps, go, target: async () => (await connectorTarget(deps, 'local', 'c'))! };
  }

  it('a public server needs no leave but for its key', async () => {
    const { gate, go } = await reach({ kind: 'mcp', ref: 'https://mcp.example.com/mcp' }, ['deny'], true, ['https://mcp.example.com']);
    expect(await go()).toEqual(['93.184.216.34']);
    temp.store.putConnector('local', { id: 'c', kind: 'mcp', label: 'C', ref: 'https://mcp.example.com/mcp', credentialRef: '', tools: [{ name: 'a', description: '' }] });
    expect(await go()).toEqual(['93.184.216.34']);
    expect(gate.asked).toEqual([]);
  });

  it.each([
    ['an MCP server', { kind: 'mcp' as const, ref: 'https://mcp.example.com/mcp' }, 'https://mcp.example.com'],
    ["an API connector's operation", { kind: 'openapi' as const, url: 'https://api.example.com/v1/{{args.id}}' }, 'https://api.example.com'],
  ])('%s gets a key that was never allowed there only once the person allows it (UA-663)', async (_what, connector, origin) => {
    const allowed = await reach(connector, ['always', 'deny']);
    expect([await allowed.go(), await allowed.go()]).toEqual([['93.184.216.34'], ['93.184.216.34']]);
    expect(allowed.gate.asked).toEqual([{ name: 'C', origin, addresses: ['93.184.216.34'], credentialRef: 'KEY', isPublic: true, viaProxy: false, internalName: false, changed: false, purpose: 'agent' }]);
    expect(allowed.keys.addressesOf('local', 'KEY')).toEqual([origin]);
    const closed = await reach(connector, [null]);
    expect(await closed.go()).toBe('CONNECTOR_KEY_NOT_ALLOWED');
    const away = await reach(connector, ['always'], false);
    expect([await away.go(), away.gate.asked]).toEqual(['CONNECTOR_KEY_NOT_ALLOWED', []]);
    const denied = await reach(connector, ['deny', 'always']);
    expect([await denied.go(), await denied.go(), denied.gate.asked.length]).toEqual(['CONNECTOR_KEY_DENIED', 'CONNECTOR_KEY_DENIED', 1]);
    // The key allowed elsewhere is not allowed here.
    const elsewhere = await reach(connector, ['deny'], true, [`${origin}:8443`, `${origin}.evil.example`, origin.replace('https:', 'http:')]);
    expect([await elsewhere.go(), elsewhere.gate.asked.length]).toEqual(['CONNECTOR_KEY_DENIED', 1]);
  });

  it("another account's connector of the same name has no key here, and nobody is asked for one (UA-663)", async () => {
    const { gate, deps } = await reach({ kind: 'mcp', ref: 'https://mcp.example.com/mcp' }, ['always'], true, ['https://mcp.example.com']);
    temp.store.putConnector('cus_2', { id: 'c', kind: 'mcp', label: 'C', ref: 'https://mcp.example.com/mcp', credentialRef: 'KEY', tools: [{ name: 'a', description: '' }] });
    expect(await connectorTarget(deps, 'cus_2', 'c')).toBeNull();
    expect(gate.asked).toEqual([]);
  });

  it('a key that was replaced since the call read it, or as the question was open, is not sent (UA-663)', async () => {
    const { keys, target } = await reach({ kind: 'mcp', ref: 'https://mcp.example.com/mcp' }, ['deny'], true, ['https://mcp.example.com']);
    const before = await target();
    await keys.set('local', 'KEY', { token: 'y' }, ['https://mcp.example.com']);
    await expect(before.reach(before.base)).rejects.toMatchObject({ code: 'MCP_NOT_CONNECTED' });

    let give: (answer: 'once') => void = () => undefined;
    const asking = await reach({ kind: 'mcp', ref: 'https://mcp.example.com/mcp' }, [new Promise((resolve) => { give = resolve; })]);
    const one = await asking.target();
    const reached = one.reach(one.base).then(() => 'reached', (error: { code?: string }) => error.code);
    while (!asking.gate.asked.length) await new Promise((resolve) => setImmediate(resolve));
    await asking.keys.set('local', 'KEY', { token: 'y' }, ['https://mcp.example.com']);
    give('once');
    expect(await reached).toBe('MCP_NOT_CONNECTED');
  });

  it("a built-in tool's key is no connector's (UA-663)", async () => {
    const { gate, keys, deps } = await reach({ kind: 'mcp', ref: 'https://mcp.example.com/mcp' }, ['always']);
    await keys.set('local', 'WEB_SEARCH', { api_key: 'x' }, ['https://mcp.example.com']);
    temp.store.putConnector('local', { id: 'c', kind: 'mcp', label: 'C', ref: 'https://mcp.example.com/mcp', credentialRef: 'WEB_SEARCH', tools: [{ name: 'a', description: '' }] });
    expect(await connectorTarget(deps, 'local', 'c')).toBeNull();
    expect(gate.asked).toEqual([]);
  });

  it('an MCP server on a private network is put to the person as an agent uses it, and refused without them', async () => {
    const allowed = await reach({ kind: 'mcp', ref: 'https://nas.local/mcp' }, ['always', 'deny']);
    expect(await allowed.go()).toEqual(['192.168.1.20']);
    expect(await allowed.go()).toEqual(['192.168.1.20']);
    expect(allowed.gate.asked).toEqual([{ name: 'C', origin: 'https://nas.local', addresses: ['192.168.1.20'], credentialRef: 'KEY', viaProxy: false, internalName: true, changed: false, purpose: 'agent' }]);
    // Closed, or not answered: no, but not a Deny.
    const closed = await reach({ kind: 'mcp', ref: 'https://nas.local/mcp' }, [null]);
    expect([await closed.go(), await closed.go(), closed.gate.asked.length]).toEqual(['CONNECTOR_ADDRESS_NOT_ALLOWED', 'CONNECTOR_ADDRESS_NOT_ALLOWED', 2]);
    const away = await reach({ kind: 'mcp', ref: 'https://nas.local/mcp' }, ['always'], false);
    expect(await away.go()).toBe('CONNECTOR_ADDRESS_NOT_ALLOWED');
    expect(away.gate.asked).toEqual([]);
  });

  it('a caller that gave up takes its question back; an Allow that comes then is not kept', async () => {
    let give: (answer: 'always') => void = () => undefined;
    const { gate, target } = await reach({ kind: 'mcp', ref: 'https://nas.local/mcp' }, [new Promise((resolve) => { give = resolve; }), 'deny']);
    const caller = new AbortController();
    const one = await target();
    const reached = one.reach(one.base, caller.signal).then(() => 'reached', (error: { code?: string }) => error.code);
    while (!gate.asked.length) await new Promise((resolve) => setImmediate(resolve));
    caller.abort();
    expect(await reached).toBe('CONNECTOR_ADDRESS_NOT_ALLOWED');
    expect(gate.closed[0].aborted).toBe(true);
    give('always');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gate.approvals.list('local')).toEqual([]);
    // And one that is gone before its turn is never asked about.
    await one.reach(one.base, AbortSignal.abort()).catch(() => undefined);
    expect(gate.asked).toHaveLength(1);
    await expect(one.reach(one.base)).rejects.toMatchObject({ code: 'CONNECTOR_ADDRESS_DENIED' });
  });

  it('a Deny is said as one, with when it ends, and asked about again once the person takes it back', async () => {
    const { gate, go, target } = await reach({ kind: 'mcp', ref: 'https://nas.local/mcp' }, ['deny', 'once']);
    const first = await target();
    const refused = first.reach(first.base);
    await expect(refused).rejects.toMatchObject({ code: 'CONNECTOR_ADDRESS_DENIED', params: { address: 'https://nas.local' } });
    const { until } = await refused.then(() => ({ until: '' }), (error: { params: { until: string } }) => error.params);
    expect(Date.parse(until) - Date.now()).toBeGreaterThan(DENIED_FOR_MS - 60_000);
    expect(Date.parse(until) - Date.now()).toBeLessThanOrEqual(DENIED_FOR_MS);
    // The model tries again: no dialog, and the same end.
    expect(await go()).toBe('CONNECTOR_ADDRESS_DENIED');
    expect(gate.asked).toHaveLength(1);
    expect(gate.gate.denials('local')).toEqual([{ connectorId: 'c', until: new Date(until) }]);
    expect(gate.gate.askAgain('local', 'c')).toBe(true);
    expect(await go()).toEqual(['192.168.1.20']);
    expect(gate.asked).toHaveLength(2);
  });

  it("an API connector's private address, and any connector's never-allowed one, is refused unasked", async () => {
    const api = await reach({ kind: 'openapi', url: 'https://api.corp.example/v1/{{args.id}}' }, ['always']);
    expect(await api.go()).toBe('UNSAFE_REQUEST_HOST_NOT_PUBLIC');
    const proxied = await reach({ kind: 'openapi', url: 'https://fake.example.com/v1/{{args.id}}' }, ['always']);
    expect([await proxied.go(), proxied.gate.asked]).toEqual(['UNSAFE_REQUEST_HOST_NOT_PUBLIC', []]);
    expect(await (await reach({ kind: 'mcp', ref: 'https://fake.example.com/mcp' }, ['once'])).go()).toEqual(['198.18.0.5']);
    const metadata = await reach({ kind: 'mcp', ref: 'https://meta.example.com/mcp' }, ['always']);
    expect(await metadata.go()).toBe('UNSAFE_REQUEST_HOST_NOT_PUBLIC');
    expect([api.gate.asked, metadata.gate.asked]).toEqual([[], []]);
  });
});
