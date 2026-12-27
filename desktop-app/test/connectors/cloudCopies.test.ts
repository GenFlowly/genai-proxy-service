import { CloudCopies } from '../../src/connectors/cloudCopies';
import { MemoryVault } from '../../src/runner/secrets';
import type { StoredConnector } from '../../src/store/buildStore';
import { connectorKeys } from '../helpers/connectorKeys';

const API = 'https://api.github.com';
const NEW = 'https://mcp.example.com';
const connector = (credentialRef: string, origin: string, inCloud = false): StoredConnector => ({ id: `${credentialRef}-${origin}`, kind: 'mcp', ref: `${origin}/mcp`, credentialRef, operations: [], inCloud }) as unknown as StoredConnector;

async function copies(connectors: StoredConnector[], { account = 'cus_1' as string | null, sent = false } = {}) {
  const keys = connectorKeys(new MemoryVault());
  await keys.set('cus_1', 'GITHUB', { token: 'x' }, [API]);
  await keys.set('local', 'GITHUB', { token: 'x' }, [API]);
  return new CloudCopies({ keys, account: () => account, connectors: () => connectors, sent: () => sent });
}

describe("what this Mac knows of the cloud's copies of its connector keys (UA-663)", () => {
  it('the cloud has the one a connector says it has, or one it took since', async () => {
    expect((await copies([connector('GITHUB', API)])).has('cus_1', 'GITHUB')).toBe(false);
    expect((await copies([connector('GITHUB', API), connector('GITHUB', NEW, true)])).has('cus_1', 'GITHUB')).toBe(true);
    expect((await copies([connector('OTHER', API, true)])).has('cus_1', 'GITHUB')).toBe(false);
    expect((await copies([], { sent: true })).has('cus_1', 'GITHUB')).toBe(true);
  });

  it.each<[string, StoredConnector[], { account?: string | null; sent?: boolean }, boolean]>([
    ['the one that asks is the last without leave', [connector('GITHUB', API), connector('GITHUB', NEW)], {}, true],
    ['it is being added, so no connector names it yet', [], {}, true],
    ['another connector that uses it is somewhere else', [connector('GITHUB', NEW), connector('GITHUB', 'https://third.example.com')], {}, false],
    ['the cloud has one', [connector('GITHUB', NEW, true)], {}, false],
    ['the cloud took it since', [connector('GITHUB', NEW)], { sent: true }, false],
    ['nobody is signed in', [connector('GITHUB', NEW)], { account: null }, false],
    ['another account is signed in', [connector('GITHUB', NEW)], { account: 'cus_2' }, false],
  ])('"Always allow" sends the key up or not: %s', async (_case, connectors, who, goes) => {
    expect((await copies(connectors, who)).followsLeave('cus_1', 'GITHUB', NEW)).toBe(goes);
  });

  it("a built-in tool's key, or none, never goes up this way", async () => {
    const its = await copies([]);
    expect([its.followsLeave('cus_1', 'WEB_SEARCH', NEW), its.followsLeave('cus_1', '', NEW)]).toEqual([false, false]);
  });
});
