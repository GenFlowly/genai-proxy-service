import { connectorKeys } from '../../test/helpers/connectorKeys';
import type { ListedConnector } from '../engine/items';
import { MemoryVault, STAGED_KEY_SUFFIX } from '../runner/secrets';
import { attachableConnectorKeys, attachableVendorKeys } from './attachKeys';

const connector = (credentialRef: string, label = credentialRef): ListedConnector => ({ id: label.toLowerCase(), label, ref: 'https://api.example.com/mcp', credentialRef });

describe('the connector keys as "Sync this Mac" takes them (UA-663)', () => {
  const kind = async (connectors: Record<string, ListedConnector[] | null>) => {
    const keys = connectorKeys(new MemoryVault());
    for (const [partition, ref] of [['local', 'GITHUB'], ['local', 'WIKI'], ['local', 'LEFT'], ['cus_1', 'WIKI']] as const) await keys.set(partition, ref, { token: `${partition} ${ref}` });
    return { keys, kind: attachableConnectorKeys(keys, async (partition) => connectors[partition] ?? null, (account, ref) => account === 'cus_1' && ref === 'CLOUD') };
  };

  it("offers those This Mac's connectors use, each once by its first connector, with what they replace; never one nothing uses, a built-in tool's, or one that isn't here", async () => {
    const t = await kind({ local: [connector('GITHUB', 'Code'), connector('GITHUB', 'Issues'), connector('WIKI'), connector('CLOUD', ''), connector('NOT_HERE'), connector('WEB_SEARCH'), connector('')], cus_1: [] });
    await t.keys.set('local', 'CLOUD', { token: 'x' });
    expect(await t.kind.offer('local', 'cus_1')).toEqual([
      { name: 'Code', replaces: false, connectorKey: 'GITHUB' }, { name: 'WIKI', replaces: true, connectorKey: 'WIKI' }, { name: 'CLOUD', replaces: true, connectorKey: 'CLOUD' },
    ]);
    expect([...(await t.kind.inUse('local'))!].sort()).toEqual(['CLOUD', 'GITHUB', 'NOT_HERE', 'WIKI']);
    expect([t.kind.named({ name: 'Code', replaces: false, connectorKey: 'GITHUB' }), t.kind.named({ name: 'OpenAI', replaces: false, vendorKey: { namespace: 'llm', vendor: 'openai' } })]).toEqual([['GITHUB'], []]);
  });

  it("which are in use isn't known where the connectors can't be read, which is not the same as none", async () => {
    const t = await kind({ cus_1: [] });
    expect([await t.kind.offer('local', 'cus_1'), await t.kind.inUse('local'), await t.kind.inUse('cus_1')]).toEqual([[], null, new Set()]);
  });
});

describe('the vendor keys as "Sync this Mac" takes them (UA-666)', () => {
  async function vaultWith(): Promise<MemoryVault> {
    const vault = new MemoryVault();
    for (const [namespace, name, value] of [
      ['llm', 'local/openai', 'sk-local'], ['llm', `local/openai${STAGED_KEY_SUFFIX}`, 'sk-local-staged'], ['llm', 'local/anthropic', 'an-local'], ['embedding', 'local/voyage', 'pa-local'],
      ['llm', 'cus_1/anthropic', 'an-account'], ['llm', 'cus_2/openai', 'sk-other'], ['connector', 'GITHUB', '{"token":"gh"}'],
    ] as const) await vault.set(namespace, name, value);
    return vault;
  }

  it('offers every one by its vendor, a staged twin with it, flagging a vendor the account has', async () => {
    const keys = attachableVendorKeys(await vaultWith());
    const offered = await keys.offer('local', 'cus_1');
    expect(offered).toEqual([
      { name: 'OpenAI', replaces: false, vendorKey: { namespace: 'llm', vendor: 'openai' } }, { name: 'Anthropic', replaces: true, vendorKey: { namespace: 'llm', vendor: 'anthropic' } },
      { name: 'Voyage', replaces: false, vendorKey: { namespace: 'embedding', vendor: 'voyage' } },
    ]);
    expect(offered.map(keys.named)).toEqual([['llm/openai', `llm/openai${STAGED_KEY_SUFFIX}`], ['llm/anthropic', `llm/anthropic${STAGED_KEY_SUFFIX}`], ['embedding/voyage', `embedding/voyage${STAGED_KEY_SUFFIX}`]]);
    expect([keys.named({ name: 'GitHub', replaces: false, connectorKey: 'GITHUB' }), await keys.inUse('local'), await attachableVendorKeys(new MemoryVault()).offer('local', 'cus_1')]).toEqual([[], new Set(), []]);
  });

  it("is kept as the account's too, in the place of the one it was meant to replace and no other, and deleted as the one it was", async () => {
    const vault = await vaultWith();
    const keys = attachableVendorKeys(vault);
    expect([await keys.text('local', 'llm/openai'), await keys.text('cus_1', 'llm/openai')]).toEqual(['sk-local', undefined]);
    expect(await keys.copy('local', 'cus_1', 'llm/openai', 'sk-local', undefined, false)).toBe(true);
    expect(await keys.copy('local', 'cus_1', 'llm/anthropic', 'an-local', undefined, false)).toBe(false);
    expect(await vault.get('llm', 'cus_1/anthropic')).toBe('an-account');
    expect(await keys.copy('local', 'cus_1', 'llm/anthropic', 'an-local', 'an-account', true)).toBe(true);
    await keys.delete('local', 'llm/openai', 'another');
    await keys.delete('local', 'llm/anthropic', 'an-local');
    expect(Object.fromEntries([...vault.values].filter(([name]) => name.startsWith('llm:')))).toEqual({
      'llm:local/openai': 'sk-local', [`llm:local/openai${STAGED_KEY_SUFFIX}`]: 'sk-local-staged', 'llm:cus_1/openai': 'sk-local', 'llm:cus_1/anthropic': 'an-local', 'llm:cus_2/openai': 'sk-other',
    });
    vault.get = async () => null;
    expect(await keys.text('local', 'llm/openai')).toBeNull();
  });
});
