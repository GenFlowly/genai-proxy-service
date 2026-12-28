import { connectorKeys } from '../../test/helpers/connectorKeys';
import type { ListedConnector } from '../engine/items';
import type { VendorKeysInCloud } from '../engine/partitions';
import { MemoryVault, STAGED_KEY_SUFFIX, type VendorKeyName } from '../runner/secrets';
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
    expect([t.kind.named({ connectorKey: 'GITHUB' }), t.kind.named({ vendorKey: { namespace: 'llm', vendor: 'openai' } })]).toEqual([['GITHUB'], []]);
  });

  it("which are in use isn't known where the connectors can't be read, which is not the same as none", async () => {
    const t = await kind({ cus_1: [] });
    expect([await t.kind.inUse('local'), await t.kind.inUse('cus_1')]).toEqual([null, new Set()]);
    // The question can't be asked then, This Mac's connectors or the account's: Sync would take keys it never named.
    await expect(t.kind.offer('local', 'cus_1')).rejects.toMatchObject({ code: 'ENGINE_STARTING' });
    await expect(t.kind.offer('cus_1', 'local')).rejects.toMatchObject({ code: 'ENGINE_STARTING' });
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

  const rows = (keys: VendorKeyName[] = [], answered: boolean | null = true) => ({ inCloud: jest.fn(async (): Promise<VendorKeysInCloud | null> => ({ keys, answered })), quiet: jest.fn(async () => undefined), setHere: jest.fn(async () => undefined) });

  it('offers every one by its vendor, a staged twin with it, flagging a vendor the account has', async () => {
    const keys = attachableVendorKeys(await vaultWith(), rows());
    const offered = await keys.offer('local', 'cus_1');
    expect(offered).toEqual([
      { name: 'OpenAI', replaces: false, vendorKey: { namespace: 'llm', vendor: 'openai' } }, { name: 'Anthropic', replaces: true, vendorKey: { namespace: 'llm', vendor: 'anthropic' } },
      { name: 'Voyage', replaces: false, vendorKey: { namespace: 'embedding', vendor: 'voyage' } },
    ]);
    expect(offered.map(keys.named)).toEqual([['llm/openai', `llm/openai${STAGED_KEY_SUFFIX}`], ['llm/anthropic', `llm/anthropic${STAGED_KEY_SUFFIX}`], ['embedding/voyage', `embedding/voyage${STAGED_KEY_SUFFIX}`]]);
    expect([keys.named({ connectorKey: 'GITHUB' }), await keys.inUse('local'), await attachableVendorKeys(new MemoryVault(), rows()).offer('local', 'cus_1')]).toEqual([[], new Set(), []]);
  });

  it("flags one the account has in the cloud only, and asks nothing while that can't be told", async () => {
    const account = rows([{ namespace: 'llm', vendor: 'openai' }]);
    expect((await attachableVendorKeys(await vaultWith(), account).offer('local', 'cus_1')).filter((key) => key.replaces).map((key) => key.name)).toEqual(['OpenAI', 'Anthropic']);
    expect(account.inCloud).toHaveBeenCalledWith('cus_1');
    await expect(attachableVendorKeys(await vaultWith(), rows([], null)).offer('local', 'cus_1')).rejects.toMatchObject({ code: 'ATTACH_KEYS_UNCHECKED' });
    account.inCloud.mockResolvedValue(null);
    await expect(attachableVendorKeys(await vaultWith(), account).offer('local', 'cus_1')).rejects.toMatchObject({ code: 'ENGINE_STARTING' });
    // Without a key of This Mac's there is nothing to tell.
    expect(await attachableVendorKeys(new MemoryVault(), rows([], null)).offer('local', 'cus_1')).toEqual([]);
  });

  it("says of each that it replaces the account's where the cloud didn't answer", async () => {
    const offered = await attachableVendorKeys(await vaultWith(), rows([], false)).offer('local', 'cus_1');
    expect(offered.map(({ name, replaces }) => [name, replaces])).toEqual([['OpenAI', true], ['Anthropic', true], ['Voyage', true]]);
  });

  it("the account has no key while its row takes over This Mac's, whether it had one or not; a staged one has no row", async () => {
    const vault = await vaultWith();
    const said = rows();
    const keys = attachableVendorKeys(vault, said);
    const seen: unknown[] = [];
    said.setHere.mockImplementation(async (...args: unknown[]) => { seen.push([...args, vault.names('llm').filter((name) => name.startsWith('cus_1/'))]); });
    expect(await keys.copy('local', 'cus_1', 'llm/openai', 'sk-local', undefined, false)).toBe(true);
    expect(await keys.copy('local', 'cus_1', `llm/openai${STAGED_KEY_SUFFIX}`, 'sk-local-staged', undefined, false)).toBe(true);
    expect(seen).toEqual([['cus_1', { namespace: 'llm', vendor: 'openai' }, ['cus_1/anthropic']]]);
    await vault.delete('llm', 'cus_1/openai');
    seen.length = 0;
    said.setHere.mockRejectedValueOnce(new Error('the engine is gone'));
    await expect(keys.copy('local', 'cus_1', 'llm/anthropic', 'an-local', 'an-account', true)).rejects.toThrow('the engine is gone');
    expect(await vault.get('llm', 'cus_1/anthropic')).toBeNull();
    expect(await keys.copy('local', 'cus_1', 'llm/anthropic', 'an-local', undefined, true)).toBe(true);
    expect(seen).toEqual([['cus_1', { namespace: 'llm', vendor: 'anthropic' }, [`cus_1/openai${STAGED_KEY_SUFFIX}`]]]);
    expect(await vault.get('llm', 'cus_1/anthropic')).toBe('an-local');
  });

  it("the account keeps its key when none can be on its way and that takes too long, and another one that came meanwhile", async () => {
    const vault = await vaultWith();
    const said = rows();
    const keys = attachableVendorKeys(vault, said);
    said.quiet.mockRejectedValueOnce(new Error('busy'));
    await expect(keys.copy('local', 'cus_1', 'llm/anthropic', 'an-local', 'an-account', true)).rejects.toThrow('busy');
    expect([await vault.get('llm', 'cus_1/anthropic'), said.setHere.mock.calls.length]).toEqual(['an-account', 0]);
    said.quiet.mockImplementationOnce(async () => { await vault.set('llm', 'cus_1/anthropic', 'an-typed-now'); return undefined; });
    expect(await keys.copy('local', 'cus_1', 'llm/anthropic', 'an-local', 'an-account', true)).toBe(false);
    expect([await vault.get('llm', 'cus_1/anthropic'), said.setHere.mock.calls.length]).toEqual(['an-typed-now', 0]);
  });

  it("is kept as the account's too, in the place of the one it was meant to replace and no other, and deleted as the one it was", async () => {
    const vault = await vaultWith();
    const keys = attachableVendorKeys(vault, rows());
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
