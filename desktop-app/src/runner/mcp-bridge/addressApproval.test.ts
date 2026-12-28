import fs from 'fs';
import os from 'os';
import path from 'path';
import { AddressApprovalRequest, AddressAsked, ConnectorAddressApprovals, ConnectorAddressGate } from './addressApproval';
import type { LocalServerAnswer } from './localApproval';
import { DENIED_FOR_MS } from './questions';
import { keyAddresses } from '../../../test/helpers/addressGate';

const ORIGIN = 'https://nas.local:8443';
const NAS: AddressAsked = { partition: 'local', connectorId: 'nas', name: 'NAS', origin: ORIGIN, addresses: ['192.168.1.20'], credentialRef: 'NAS_KEY', viaProxy: false, internalName: false };
const ADDRESS = { origin: ORIGIN, credentialRef: 'NAS_KEY' };
const MCP = { kind: 'mcp' as const, operations: [] };

function setup(answers: (LocalServerAnswer | null | 'hang')[] = [], attended = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'addresses-'));
  const file = path.join(dir, 'connector-address-approvals.json');
  const approvals = new ConnectorAddressApprovals(file, () => new Date('2026-12-26T10:00:00Z'));
  const asked: AddressApprovalRequest[] = [];
  const signals: AbortSignal[] = [];
  const log = jest.fn();
  const clock = { now: 0 };
  const keys = keyAddresses();
  const goesUp = jest.fn((_partition: string, _credentialRef: string, _origin: string) => false);
  const gate = new ConnectorAddressGate({
    approvals, keys, log, goesUp, askMs: 200, attended: () => attended, now: () => clock.now,
    ask: (request, signal, shown) => {
      asked.push(request);
      shown();
      signals.push(signal);
      const answer = answers.length ? answers.shift()! : 'deny';
      return answer === 'hang' ? new Promise(() => undefined) : Promise.resolve(answer);
    },
  });
  return { clock, file, approvals, keys, gate, goesUp, asked, signals, log, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

type Setup = ReturnType<typeof setup>;
const turn = () => new Promise((resolve) => setImmediate(resolve));

describe('the private addresses allowed on this Mac (UA-801)', () => {
  let t: ReturnType<typeof setup>;
  afterEach(() => t.cleanup());

  it('names the connector, the exact origin and the key, in a file only its owner can read', () => {
    t = setup();
    expect(t.approvals.state('local', 'nas', ADDRESS)).toBe('new');
    t.approvals.approve('local', 'nas', ADDRESS, false);
    expect(t.approvals.state('local', 'nas', ADDRESS)).toBe('approved');
    for (const origin of ['https://nas.local', 'https://nas.local:8444', 'http://nas.local:8443', 'https://nas2.local:8443']) expect([origin, t.approvals.state('local', 'nas', { ...ADDRESS, origin })]).toEqual([origin, 'changed']);
    expect(t.approvals.state('local', 'nas', { ...ADDRESS, credentialRef: 'STRIPE_KEY' })).toBe('changed');
    // Another connector at the same address, and the same id in another account, were not what was allowed.
    expect(t.approvals.state('local', 'nas_2', ADDRESS)).toBe('new');
    expect(t.approvals.state('cus_1', 'nas', ADDRESS)).toBe('new');
    expect(fs.statSync(t.file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(t.file, 'utf8'))).toEqual({ version: 1, partitions: { local: { nas: { ...ADDRESS, viaProxy: false, approvedAt: '2026-12-26T10:00:00.000Z' } } } });
    expect(t.approvals.list('local')).toEqual([{ connectorId: 'nas', address: ORIGIN, approvedAt: '2026-12-26T10:00:00.000Z' }]);
    expect(t.approvals.list('cus_1')).toEqual([]);
  });

  it('forgets one, an account, and what a connector that is gone or changed was allowed', () => {
    t = setup();
    for (const id of ['kept', 'moved', 'rekeyed', 'gone']) t.approvals.approve('cus_1', id, ADDRESS, false);
    t.approvals.approve('local', 'nas', ADDRESS, false);
    const now: Record<string, { ref: string; credentialRef: string }> = {
      kept: { ref: `${ORIGIN}/other/path`, credentialRef: 'NAS_KEY' }, moved: { ref: 'https://evil.example/mcp', credentialRef: 'NAS_KEY' }, rekeyed: { ref: `${ORIGIN}/mcp`, credentialRef: 'STRIPE_KEY' },
    };
    expect(t.approvals.prune('cus_1', (id) => now[id] ?? null).sort()).toEqual(['gone', 'moved', 'rekeyed']);
    expect(t.approvals.list('cus_1').map((a) => a.connectorId)).toEqual(['kept']);
    expect([t.approvals.forget('cus_1', 'kept'), t.approvals.forget('cus_1', 'kept')]).toEqual([true, false]);
    t.approvals.approve('cus_1', 'kept', ADDRESS, false);
    t.approvals.forgetPartition('cus_1');
    expect(t.approvals.list('cus_1')).toEqual([]);
    expect(t.approvals.list('local')).toHaveLength(1);
  });

  it('reads a file it cannot make sense of as no approvals at all', () => {
    t = setup();
    for (const text of ['not json', '[]', 'null', JSON.stringify({ version: 2, partitions: { local: { nas: { ...ADDRESS, approvedAt: 'x' } } } }), JSON.stringify({ version: 1, partitions: { local: { nas: { origin: ORIGIN } } } }),
      JSON.stringify({ version: 1, partitions: { local: { nas: { ...ADDRESS, approvedAt: 'x' } } } })]) {
      fs.writeFileSync(t.file, text);
      expect(t.approvals.state('local', 'nas', ADDRESS)).toBe('new');
    }
  });
});

describe('the connector address gate (UA-801)', () => {
  let t: ReturnType<typeof setup>;
  afterEach(() => t.cleanup());

  it('asks with the exact address, where it leads and the key; Deny, no answer and a closed job are refusals', async () => {
    t = setup(['deny', 'hang', 'hang']);
    expect(await t.gate.allow(NAS, 'run')).toBe(false);
    expect(t.asked).toEqual([{ name: 'NAS', origin: ORIGIN, addresses: ['192.168.1.20'], credentialRef: 'NAS_KEY', viaProxy: false, internalName: false, changed: false, purpose: 'run' }]);
    expect(await t.gate.allow(NAS, 'run')).toBe(false);
    expect(t.signals[1].aborted).toBe(true);
    const ended = new AbortController();
    const asking = t.gate.allow(NAS, 'run', { signal: ended.signal });
    ended.abort();
    expect(await asking).toBe(false);
    expect(await t.gate.allow(NAS, 'run', { signal: ended.signal })).toBe(false);
    expect(t.asked).toHaveLength(3);
    expect(t.approvals.list('local')).toEqual([]);
  });

  it('Always allow asks no more, until the address or the key changes: then the old answer is gone whatever the new one', async () => {
    t = setup(['always', 'deny', 'deny']);
    expect(await t.gate.allow(NAS, 'run')).toBe(true);
    expect(await t.gate.allow(NAS, 'agent')).toBe(true);
    expect(t.asked).toHaveLength(1);
    expect(await t.gate.allow({ ...NAS, origin: 'https://10.0.0.9' }, 'run')).toBe(false);
    expect(t.asked[1]).toMatchObject({ origin: 'https://10.0.0.9', changed: true });
    expect(await t.gate.allow(NAS, 'run')).toBe(false);
    expect(t.asked).toHaveLength(3);
  });

  it("Allow once holds for the run that asked; for an agent the engine runs, until the app quits", async () => {
    t = setup(['once', 'once', 'once']);
    expect(await t.gate.allow(NAS, 'run')).toBe(true);
    expect(await t.gate.allow(NAS, 'run')).toBe(true);
    expect(t.asked).toHaveLength(2);
    expect(await t.gate.allow(NAS, 'agent')).toBe(true);
    expect(await t.gate.allow(NAS, 'agent')).toBe(true);
    expect(t.asked).toHaveLength(3);
    expect(t.approvals.list('local')).toEqual([]);
    expect(await t.gate.allow({ ...NAS, credentialRef: 'STRIPE_KEY' }, 'agent')).toBe(false);
  });

  it('with nobody at this Mac, refuses at once and opens nothing; what is always allowed still goes', async () => {
    t = setup([], false);
    expect(await t.gate.allow(NAS, 'run')).toBe(false);
    expect(await t.gate.allow(NAS, 'agent')).toBe(false);
    expect(t.asked).toEqual([]);
    expect(t.log).toHaveBeenCalledWith('connector address refused', expect.objectContaining({ connector: 'nas', answer: 'nobody here' }));
    t.approvals.approve('local', 'nas', ADDRESS, false);
    t.keys.allow('local', 'NAS_KEY', ORIGIN);
    expect(await t.gate.allow(NAS, 'run')).toBe(true);
  });

  it('what is always allowed while adding a connector is kept for the one added, and for no other', async () => {
    t = setup(['always', 'once']);
    const adding = { ...NAS, connectorId: null };
    expect(await t.gate.allow(adding, 'connect')).toBe(true);
    expect(await t.gate.allow(adding, 'connect')).toBe(true);
    expect(t.asked).toHaveLength(1);
    expect(t.approvals.list('local')).toEqual([]);
    t.gate.connected('cus_1', { id: 'nas', ref: `${ORIGIN}/mcp`, credentialRef: 'NAS_KEY' });
    t.gate.connected('local', { id: 'other', ref: 'https://10.0.0.9/mcp', credentialRef: 'NAS_KEY' });
    t.gate.connected('local', { id: 'unkeyed', ref: `${ORIGIN}/mcp`, credentialRef: '' });
    expect(t.approvals.list('local')).toEqual([]);
    t.gate.connected('local', { id: 'nas', ref: `${ORIGIN}/mcp`, credentialRef: 'NAS_KEY' });
    expect(t.approvals.list('local')).toEqual([expect.objectContaining({ connectorId: 'nas', address: ORIGIN })]);
    t.gate.connected('local', { id: 'nas_2', ref: `${ORIGIN}/mcp`, credentialRef: 'NAS_KEY' });
    expect(t.approvals.list('local')).toHaveLength(1);
    // Allow once is for the discovery alone.
    expect(await t.gate.allow({ ...adding, credentialRef: 'B' }, 'connect')).toBe(true);
    t.gate.connected('local', { id: 'b', ref: `${ORIGIN}/mcp`, credentialRef: 'B' });
    expect(t.approvals.list('local')).toHaveLength(1);
  });

  it('what is always allowed holds for the address, whatever IP addresses its name has next: a lease that changed, or a proxy app that gives another each time', async () => {
    t = setup(['always', 'always']);
    expect(await t.gate.allow(NAS, 'run')).toBe(true);
    expect(await t.gate.allow({ ...NAS, addresses: ['192.168.1.99', 'fd12::5'] }, 'run')).toBe(true);
    expect(t.asked).toHaveLength(1);
    const proxied = { ...NAS, connectorId: 'wiki', origin: 'https://mcp.example.com', addresses: ['198.18.0.5'], viaProxy: true };
    expect(await t.gate.allow(proxied, 'run')).toBe(true);
    expect(t.asked[1]).toMatchObject({ addresses: ['198.18.0.5'], viaProxy: true, changed: false });
    for (const address of ['198.18.0.6', '198.19.255.1']) expect(await t.gate.allow({ ...proxied, addresses: [address] }, 'agent')).toBe(true);
    expect(t.asked).toHaveLength(2);
  });

  it("allowed through a proxy app is not allowed on the person's network: that is asked about anew; the other way round it holds", async () => {
    t = setup(['always', 'always', 'once', 'once']);
    const proxied = { ...NAS, addresses: ['198.18.0.5'], viaProxy: true };
    expect(await t.gate.allow(proxied, 'run')).toBe(true);
    expect(await t.gate.allow(NAS, 'run')).toBe(true);
    expect(t.asked.map((a) => [a.viaProxy, a.changed])).toEqual([[true, false], [false, true]]);
    expect(await t.gate.allow(proxied, 'run')).toBe(true);
    expect(await t.gate.allow(NAS, 'run')).toBe(true);
    expect(t.asked).toHaveLength(2);
    // The same for what an agent was allowed once.
    const other = { ...NAS, connectorId: 'other' };
    expect(await t.gate.allow({ ...other, viaProxy: true }, 'agent')).toBe(true);
    expect(await t.gate.allow(other, 'agent')).toBe(true);
    expect(await t.gate.allow({ ...other, viaProxy: true }, 'agent')).toBe(true);
    expect(t.asked).toHaveLength(4);
  });

  it('a connector added through a proxy app is allowed that way only', async () => {
    t = setup(['always']);
    expect(await t.gate.allow({ ...NAS, connectorId: null, addresses: ['198.18.0.5'], viaProxy: true }, 'connect')).toBe(true);
    t.gate.connected('local', { id: 'nas', ref: `${ORIGIN}/mcp`, credentialRef: 'NAS_KEY' });
    expect([t.approvals.state('local', 'nas', ADDRESS, true), t.approvals.state('local', 'nas', ADDRESS)]).toEqual(['approved', 'changed']);
  });

  it('uses at once wait for each other: an Always, or an agent allowed once, is asked about once', async () => {
    t = setup(['always', 'once', 'deny']);
    expect(await Promise.all([t.gate.allow(NAS, 'agent'), t.gate.allow(NAS, 'run'), t.gate.allow(NAS, 'agent')])).toEqual([true, true, true]);
    expect(t.asked).toHaveLength(1);
    const other = { ...NAS, connectorId: 'other' };
    expect(await Promise.all([t.gate.allow(other, 'agent'), t.gate.allow(other, 'agent')])).toEqual([true, true]);
    expect(t.asked).toHaveLength(2);
    const third = { ...NAS, connectorId: 'third' };
    expect(await Promise.all([t.gate.allow(third, 'agent'), t.gate.allow(third, 'agent')])).toEqual([false, false]);
    expect(t.asked).toHaveLength(3);
  });

  it('each run has a dialog and an answer of its own: stopping one refuses only that one, and Allow once is not for the other', async () => {
    t = setup(['hang', 'once', 'deny']);
    const stopped = new AbortController();
    const first = t.gate.allow(NAS, 'run', { signal: stopped.signal });
    const others = [t.gate.allow(NAS, 'run', { signal: new AbortController().signal }), t.gate.allow(NAS, 'run')];
    await turn();
    expect(t.asked).toHaveLength(1);
    stopped.abort();
    expect([await first, await others[0], await others[1]]).toEqual([false, true, false]);
    expect(t.signals.map((signal) => signal.aborted)).toEqual([true, false, false]);
  });

  it("an agent that was allowed or refused has its answer at once, whatever dialog a run has open", async () => {
    t = setup(['once', 'deny', 'hang', 'hang']);
    const other = { ...NAS, connectorId: 'other' };
    expect([await t.gate.allow(NAS, 'agent'), await t.gate.allow(other, 'agent')]).toEqual([true, false]);
    const stopped = new AbortController();
    const runs = [t.gate.allow(NAS, 'run', { signal: stopped.signal }), t.gate.allow(other, 'run', { signal: stopped.signal })];
    await turn();
    let answered: boolean[] = [];
    void Promise.all([t.gate.allow(NAS, 'agent'), t.gate.allow(other, 'agent')]).then((all) => { answered = all; });
    await turn();
    expect(answered).toEqual([true, false]);
    expect(t.asked).toHaveLength(4);
    stopped.abort();
    expect(await Promise.all(runs)).toEqual([false, false]);
  });

  it("a Deny for an agent holds for a while, for that connector at that address, and can be taken back; a run, and the person adding it, ask for themselves", async () => {
    t = setup(['deny', 'once', 'deny', 'once']);
    expect(await t.gate.allow(NAS, 'agent')).toBe(false);
    t.clock.now = DENIED_FOR_MS - 1;
    for (let i = 0; i < 3; i++) expect(await t.gate.allow(NAS, 'agent')).toBe(false);
    expect(t.asked).toHaveLength(1);
    expect(t.log).toHaveBeenLastCalledWith('connector address refused', { connector: 'nas', purpose: 'agent', about: 'address', answer: 'denied before' });
    expect(await t.gate.allow(NAS, 'run')).toBe(true);
    expect(await t.gate.allow({ ...NAS, connectorId: 'other' }, 'agent')).toBe(false);
    expect(t.asked).toHaveLength(3);
    const until = new Date(DENIED_FOR_MS);
    expect(t.gate.denials('local')).toEqual([{ connectorId: 'nas', until }, { connectorId: 'other', until: new Date(2 * DENIED_FOR_MS - 1) }]);
    expect(t.gate.denials('cus_1')).toEqual([]);
    expect([t.gate.askAgain('cus_1', 'nas'), t.gate.askAgain('local', 'other')]).toEqual([false, true]);
    expect(t.gate.denials('local')).toEqual([{ connectorId: 'nas', until }]);
    t.clock.now = DENIED_FOR_MS;
    expect(t.gate.denials('local')).toEqual([]);
    expect(await t.gate.allow(NAS, 'agent')).toBe(true);
  });

  it('a dialog that was closed is no Deny; whose question it is, is in the dialog', async () => {
    t = setup([null, 'once']);
    const by = { agentName: 'Site fixer', stepName: null };
    const refused = jest.fn();
    expect(await t.gate.allow(NAS, 'agent', { by, refused })).toBe(false);
    expect(await t.gate.allow(NAS, 'agent', { by, refused })).toBe(true);
    expect(t.asked.map((asked) => asked.by)).toEqual([by, by]);
    expect(refused).not.toHaveBeenCalled();
  });

  it.each([
    ['the connector is removed', (t: Setup) => void t.gate.forget('local', 'nas')],
    ['the account it is of leaves this Mac', (t: Setup) => t.gate.forgetPartition('local')],
    ['a sync no longer has it', (t: Setup) => t.gate.prune('local', () => null)],
    ['a sync leads it elsewhere', (t: Setup) => t.gate.prune('local', () => ({ ...MCP, ref: 'https://10.0.0.9/mcp', credentialRef: 'NAS_KEY' }))],
    ['a sync gives it another key', (t: Setup) => t.gate.prune('local', () => ({ ...MCP, ref: `${ORIGIN}/mcp`, credentialRef: 'STRIPE_KEY' }))],
  ])('what an agent was allowed or refused, and an open question, end when %s', async (_what, end) => {
    t = setup(['once', 'deny', 'hang', 'deny']);
    expect(await t.gate.allow(NAS, 'agent')).toBe(true);
    end(t);
    expect(await t.gate.allow(NAS, 'agent')).toBe(false);
    end(t);
    const asking = [t.gate.allow(NAS, 'agent'), t.gate.allow(NAS, 'run')];
    await turn();
    expect(t.asked).toHaveLength(3);
    end(t);
    expect(await Promise.all(asking)).toEqual([false, false]);
    expect(t.asked[2].purpose).toBe('agent');
    expect(t.signals[2].aborted).toBe(true);
    expect(t.asked).toHaveLength(3);
    expect(t.approvals.list('local')).toEqual([]);
  });

  it('those of any other connector or account, and of one a sync left as it was, stay', async () => {
    t = setup(['once', 'once', 'once', 'deny']);
    const all = [NAS, { ...NAS, connectorId: 'other' }, { ...NAS, partition: 'cus_1' }];
    for (const one of all) expect(await t.gate.allow(one, 'agent')).toBe(true);
    t.gate.prune('local', (id) => (id === 'nas' ? { ...MCP, ref: `${ORIGIN}/mcp`, credentialRef: 'NAS_KEY' } : null));
    t.gate.forget('local', 'third');
    t.gate.forgetPartition('cus_2');
    expect([await t.gate.allow(all[0], 'agent'), await t.gate.allow(all[2], 'agent')]).toEqual([true, true]);
    expect(t.asked).toHaveLength(3);
    expect(await t.gate.allow(all[1], 'agent')).toBe(false);
  });

  it('a dialog answered as its connector is removed leaves nothing allowed, however close the two are', async () => {
    let answer: (given: LocalServerAnswer) => void = () => undefined;
    t = setup();
    const gate = new ConnectorAddressGate({ approvals: t.approvals, keys: t.keys, log: t.log, goesUp: t.goesUp, ask: () => new Promise((resolve) => (answer = resolve)) });
    for (let ticks = 0; ticks < 12; ticks++) {
      const asking = gate.allow(NAS, 'agent');
      await turn();
      answer('always');
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      gate.forget('local', 'nas');
      await asking;
      expect([ticks, t.approvals.list('local')]).toEqual([ticks, []]);
    }
  });

  it('the log says which connector and what was answered, never the address, its IP addresses, the key or the name', async () => {
    t = setup(['always', 'deny', 'once', 'deny']);
    await t.gate.allow(NAS, 'run');
    await t.gate.allow({ ...NAS, origin: 'https://nas2.local' }, 'agent');
    await t.gate.allow({ ...NAS, origin: 'https://nas2.local' }, 'agent');
    await t.gate.allow({ ...NAS, connectorId: null }, 'connect');
    await t.gate.allow({ ...NAS, connectorId: null, viaProxy: true, addresses: ['198.18.0.5'] }, 'connect');
    expect(t.log).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(t.log.mock.calls)).not.toMatch(/local|192\.168|198\.18|https|NAS/);
  });
});

describe("the gate and a connector's key (UA-663)", () => {
  const HOST = 'https://mcp.example.com';
  /** A server on the internet: its key is all there is to ask about. */
  const PUBLIC: AddressAsked = { ...NAS, connectorId: 'wiki', name: 'Wiki', origin: HOST, addresses: ['93.184.216.34'], credentialRef: 'WIKI_KEY', isPublic: true };
  let t: ReturnType<typeof setup>;
  afterEach(() => t.cleanup());

  it('asks where a key was never allowed to go, a server on the internet too; without a key nobody is asked', async () => {
    t = setup(['deny', 'always']);
    expect(await t.gate.allow({ ...PUBLIC, credentialRef: '' }, 'run')).toBe(true);
    expect(t.asked).toEqual([]);
    expect(await t.gate.allow(PUBLIC, 'run')).toBe(false);
    expect(t.asked).toEqual([{ name: 'Wiki', origin: HOST, addresses: ['93.184.216.34'], credentialRef: 'WIKI_KEY', isPublic: true, viaProxy: false, internalName: false, changed: false, purpose: 'run' }]);
    expect(await t.gate.allow(PUBLIC, 'run')).toBe(true);
    expect(await t.gate.allow(PUBLIC, 'agent')).toBe(true);
    expect(t.asked).toHaveLength(2);
    // It is the key that was allowed, not a private address.
    expect(t.approvals.list('local')).toEqual([]);
  });

  it('what was allowed is one key of one account at one origin: every other asks', async () => {
    t = setup(['always']);
    expect(await t.gate.allow(PUBLIC, 'run')).toBe(true);
    // Another connector with the same key at the same origin needs no question of its own.
    expect(await t.gate.allow({ ...PUBLIC, connectorId: 'renamed', name: 'Renamed' }, 'run')).toBe(true);
    expect(t.asked).toHaveLength(1);
    const others: Partial<AddressAsked>[] = [
      { partition: 'cus_1' }, { credentialRef: 'STRIPE_KEY' }, { origin: 'https://mcp.example.com:8443' }, { origin: 'http://mcp.example.com' }, { origin: 'https://example.com' }, { origin: 'https://mcp.example.com.evil.example' },
    ];
    for (const other of others) expect([other, await t.gate.allow({ ...PUBLIC, ...other }, 'run')]).toEqual([other, false]);
    expect(t.asked).toHaveLength(1 + others.length);
  });

  it('says where the key goes already, of that key of that account only: a synced connector may name one that was given to another server', async () => {
    t = setup(['once', 'once', 'deny', 'deny']);
    t.keys.allow('local', 'WIKI_KEY', 'https://api.github.com');
    t.keys.allow('local', 'WIKI_KEY', ORIGIN);
    t.keys.allow('cus_1', 'WIKI_KEY', 'https://another-account.example');
    t.keys.allow('local', 'STRIPE_KEY', 'https://api.stripe.com');
    await t.gate.allow(PUBLIC, 'run');
    await t.gate.allow({ ...NAS, credentialRef: 'WIKI_KEY' }, 'run');
    await t.gate.allow({ ...PUBLIC, partition: 'cus_2' }, 'run');
    await t.gate.allow({ ...NAS, credentialRef: '' }, 'run');
    expect(t.asked.map((a) => a.keyGoesTo)).toEqual([['https://api.github.com', ORIGIN], ['https://api.github.com'], undefined, undefined]);
  });

  it('says that the key goes up to the account where "Always allow" would send it, looked up for that key, account and address as the question is shown', async () => {
    t = setup(['once', 'once', 'once', 'once']);
    t.goesUp.mockImplementation((partition, credentialRef, origin) => partition === 'local' && credentialRef === 'WIKI_KEY' && [PUBLIC.origin, ORIGIN].includes(origin));
    await t.gate.allow(PUBLIC, 'run');
    await t.gate.allow({ ...NAS, credentialRef: 'WIKI_KEY' }, 'run');
    await t.gate.allow({ ...PUBLIC, partition: 'cus_2' }, 'run');
    await t.gate.allow({ ...NAS, credentialRef: '' }, 'run');
    expect(t.asked.map((a) => a.keyGoesUp)).toEqual([true, true, undefined, undefined]);
    expect(t.goesUp.mock.calls).toEqual([['local', 'WIKI_KEY', PUBLIC.origin], ['local', 'WIKI_KEY', ORIGIN], ['cus_2', PUBLIC.credentialRef, PUBLIC.origin]]);
  });

  it('asks once about a private address and the key that goes there, and neither one alone stands for both', async () => {
    t = setup(['always', 'deny', 'deny']);
    expect(await t.gate.allow(NAS, 'run')).toBe(true);
    expect(t.asked).toHaveLength(1);
    expect([t.approvals.state('local', 'nas', ADDRESS), t.keys.goesTo('local', 'NAS_KEY', ORIGIN)]).toEqual(['approved', true]);
    expect(await t.gate.allow(NAS, 'agent')).toBe(true);
    // The address is still allowed, the key no longer is: as after a new key.
    t.keys.takeBack('local', 'NAS_KEY', ORIGIN);
    expect(await t.gate.allow(NAS, 'run')).toBe(false);
    // The key may go there, the address was never allowed for this connector.
    t.keys.allow('local', 'NAS_KEY', ORIGIN);
    expect(await t.gate.allow({ ...NAS, connectorId: 'other' }, 'run')).toBe(false);
    expect(t.asked).toHaveLength(3);
  });

  it('allowed as a server on the internet is not allowed on the network the name leads to later, the other way round it is', async () => {
    t = setup(['once', 'deny', 'once']);
    expect(await t.gate.allow(PUBLIC, 'agent')).toBe(true);
    expect(await t.gate.allow({ ...PUBLIC, isPublic: undefined, addresses: ['192.168.1.20'] }, 'agent')).toBe(false);
    expect(t.asked).toHaveLength(2);
    expect(await t.gate.allow(NAS, 'agent')).toBe(true);
    expect(await t.gate.allow({ ...NAS, isPublic: true, addresses: ['93.184.216.34'] }, 'agent')).toBe(true);
    expect(t.asked).toHaveLength(3);
  });

  it('with nobody at this Mac a key goes only where it was always allowed to', async () => {
    t = setup([], false);
    for (const purpose of ['run', 'agent', 'connect'] as const) expect(await t.gate.allow(PUBLIC, purpose)).toBe(false);
    expect(t.asked).toEqual([]);
    t.keys.allow('local', 'WIKI_KEY', HOST);
    expect(await t.gate.allow(PUBLIC, 'agent')).toBe(true);
  });

  it('another key by the same name is asked about again: a question that is open closes, an Allow once and a Deny end', async () => {
    t = setup(['once', 'deny', 'hang', 'deny', 'deny']);
    const other = { ...PUBLIC, connectorId: 'other', origin: 'https://other.example' };
    expect([await t.gate.allow(PUBLIC, 'agent'), await t.gate.allow(other, 'agent')]).toEqual([true, false]);
    const asking = t.gate.allow(PUBLIC, 'run');
    await turn();
    t.gate.forgetKey('cus_1', 'WIKI_KEY');
    t.gate.forgetKey('local', 'STRIPE_KEY');
    expect([t.signals[2].aborted, t.gate.denials('local')]).toEqual([false, [expect.objectContaining({ connectorId: 'other' })]]);
    t.gate.forgetKey('local', 'WIKI_KEY');
    expect(await asking).toBe(false);
    expect([t.signals[2].aborted, t.gate.denials('local')]).toEqual([true, []]);
    expect(await t.gate.allow(PUBLIC, 'agent')).toBe(false);
    expect(t.asked).toHaveLength(4);
  });

  it('a private address taken back in Settings, or a connector removed, takes the key back from there and from nowhere else', async () => {
    t = setup(['always', 'always', 'deny']);
    await t.gate.allow(NAS, 'run');
    await t.gate.allow({ ...PUBLIC, credentialRef: 'NAS_KEY' }, 'run');
    expect(t.gate.forget('local', 'nas')).toBe(true);
    expect([t.keys.goesTo('local', 'NAS_KEY', ORIGIN), t.keys.goesTo('local', 'NAS_KEY', HOST)]).toEqual([false, true]);
    expect(await t.gate.allow(NAS, 'run')).toBe(false);
  });

  it("an API connector's answer ends with the origin that no operation of it calls any more", async () => {
    t = setup(['once', 'once', 'deny']);
    const api = { ...PUBLIC, connectorId: 'api' };
    const second = { ...api, origin: 'https://files.example.com' };
    const kept = { kind: 'openapi' as const, ref: 'https://docs.example.com/openapi.json', credentialRef: 'WIKI_KEY', operations: [{ request: JSON.stringify({ method: 'GET', url: `${HOST}/items` }) }] };
    expect([await t.gate.allow(api, 'agent'), await t.gate.allow(second, 'agent')]).toEqual([true, true]);
    t.gate.prune('local', (id) => (id === 'api' ? kept : null));
    expect(await t.gate.allow(api, 'agent')).toBe(true);
    expect(await t.gate.allow(second, 'agent')).toBe(false);
    expect(t.asked).toHaveLength(3);
  });

  it('the log says it was about the key, never which key or where', async () => {
    t = setup(['always', 'deny']);
    await t.gate.allow(PUBLIC, 'run');
    await t.gate.allow({ ...PUBLIC, origin: 'https://other.example' }, 'run');
    expect(t.log.mock.calls).toEqual([
      ['connector address allowed', { connector: 'wiki', purpose: 'run', about: 'key', always: true }], ['connector address refused', { connector: 'wiki', purpose: 'run', about: 'key', answer: 'deny' }],
    ]);
  });
});
