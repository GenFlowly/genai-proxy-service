import fs from 'fs';
import os from 'os';
import path from 'path';
import { AddressApprovalRequest, AddressAsked, ConnectorAddressApprovals, ConnectorAddressGate } from './addressApproval';
import type { LocalServerAnswer } from './localApproval';

const ORIGIN = 'https://nas.local:8443';
const NAS: AddressAsked = { partition: 'local', connectorId: 'nas', name: 'NAS', origin: ORIGIN, addresses: ['192.168.1.20'], credentialRef: 'NAS_KEY', viaProxy: false };
const ADDRESS = { origin: ORIGIN, credentialRef: 'NAS_KEY' };

function setup(answers: (LocalServerAnswer | null | 'hang')[] = [], attended = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'addresses-'));
  const file = path.join(dir, 'connector-address-approvals.json');
  const approvals = new ConnectorAddressApprovals(file, () => new Date('2026-12-26T10:00:00Z'));
  const asked: AddressApprovalRequest[] = [];
  const signals: AbortSignal[] = [];
  const log = jest.fn();
  const gate = new ConnectorAddressGate({
    approvals, log, askMs: 200, attended: () => attended,
    ask: (request, signal) => {
      asked.push(request);
      signals.push(signal);
      const answer = answers.length ? answers.shift()! : 'deny';
      return answer === 'hang' ? new Promise(() => undefined) : Promise.resolve(answer);
    },
  });
  return { file, approvals, gate, asked, signals, log, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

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
    expect(t.asked).toEqual([{ name: 'NAS', origin: ORIGIN, addresses: ['192.168.1.20'], credentialRef: 'NAS_KEY', viaProxy: false, changed: false, purpose: 'run' }]);
    expect(await t.gate.allow(NAS, 'run')).toBe(false);
    expect(t.signals[1].aborted).toBe(true);
    const ended = new AbortController();
    const asking = t.gate.allow(NAS, 'run', ended.signal);
    ended.abort();
    expect(await asking).toBe(false);
    expect(await t.gate.allow(NAS, 'run', ended.signal)).toBe(false);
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

  it('two uses at once share one dialog', async () => {
    t = setup(['always']);
    expect(await Promise.all([t.gate.allow(NAS, 'agent'), t.gate.allow(NAS, 'agent')])).toEqual([true, true]);
    expect(t.asked).toHaveLength(1);
  });
});
