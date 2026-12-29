import fs from 'fs';
import os from 'os';
import path from 'path';
import { HeldConnectors } from '../../src/connectors/held';
import { ConnectorKeys, type KeyChange, mayLeave, savedOrigins, typedKeyName } from '../../src/connectors/keys';
import { connectorOrigins, operationOrigins, originsOf } from '../../src/connectors/origins';
import { MemoryVault, SECRETS_FILE, SecretVault } from '../../src/runner/secrets';
import type { StoredConnector } from '../../src/store/buildStore';
import { copyKey } from '../helpers/connectorKeys';
import { plant, scan } from '../helpers/secretScan';

const ME = 'cus_1';
const OTHER = 'cus_2';
const API = 'https://api.example.com';
const NAS = 'https://nas.local:8443';

/** The names as the engine and the cloud read them. */
const { names: NAMES } = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../genai-engine/tests/fixtures/key_names.json'), 'utf8')) as { names: { credentialRef: string; name: string | null }[] };

describe("the name of a connector's key as the page sends it (UA-810)", () => {
  it('is read as the engine and the cloud read it, or refused', () => {
    expect(NAMES.map(({ credentialRef }) => typedKeyName(credentialRef))).toEqual(NAMES.map(({ name }) => name));
    expect(NAMES.filter(({ name }) => name === null).length).toBeGreaterThan(5);
    expect([undefined, null, 1, '', ' '].map(typedKeyName)).toEqual(['', '', '', '', '']);
  });
});

describe("a connector's key on this Mac (UA-663)", () => {
  let dir: string;
  let vault: MemoryVault;
  let keys: ConnectorKeys;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-keys-'));
    vault = new MemoryVault();
    keys = open();
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = () => new ConnectorKeys({ vault, addresses: path.join(dir, 'addresses.json') });

  it('is one partition\'s only: another one by the same name has none, counts none, and loses none', async () => {
    await keys.set(ME, 'GITHUB', { token: 'mine' }, [API]);
    expect((await keys.read(ME, 'GITHUB'))?.credentials).toEqual({ token: 'mine' });
    for (const partition of [OTHER, 'local', 'cus_10', 'cus_', '']) {
      expect(await keys.read(partition, 'GITHUB')).toBeNull();
      expect([keys.has(partition, 'GITHUB'), keys.goesTo(partition, 'GITHUB', API), keys.addressesOf(partition, 'GITHUB'), keys.refs(partition), keys.own(partition).length]).toEqual([false, false, [], [], 0]);
      keys.allow(partition, 'GITHUB', NAS);
      await keys.delete(partition, 'GITHUB');
      expect(await keys.removePartition(partition)).toBe(0);
    }
    await keys.set(OTHER, 'GITHUB', { token: 'theirs' });
    expect((await keys.read(ME, 'GITHUB'))?.credentials).toEqual({ token: 'mine' });
    // Theirs was typed for no address: what mine may reach says nothing of it.
    expect([keys.goesTo(ME, 'GITHUB', API), keys.goesTo(OTHER, 'GITHUB', API)]).toEqual([true, false]);
    expect(await keys.removePartition(ME)).toBe(1);
    expect((await keys.read(OTHER, 'GITHUB'))?.credentials).toEqual({ token: 'theirs' });
  });

  it('goes only to the exact origins it was typed for or allowed to, also after a restart', async () => {
    await keys.set(ME, 'KEY', { token: 'x' }, [API]);
    keys.allow(ME, 'KEY', NAS);
    const goes = () => [API, NAS, 'http://api.example.com', 'https://api.example.com:8443', 'https://api.example.com.evil.example', 'https://nas.local', 'https://evil.example'].map((origin) => keys.goesTo(ME, 'KEY', origin));
    expect(goes()).toEqual([true, true, false, false, false, false, false]);
    keys = open();
    expect(goes()).toEqual([true, true, false, false, false, false, false]);
    keys.takeBack(ME, 'KEY', NAS);
    expect(goes()).toEqual([true, false, false, false, false, false, false]);
  });

  it('a new value goes where it was typed for and nowhere the one before it went; a removed one leaves no address to the next', async () => {
    await keys.set(ME, 'KEY', { token: 'x' }, [API, NAS]);
    await keys.set(ME, 'KEY', { token: 'y' }, [NAS]);
    expect(keys.addressesOf(ME, 'KEY')).toEqual([NAS]);
    await keys.delete(ME, 'KEY');
    expect(keys.addressesOf(ME, 'KEY')).toEqual([]);
    await keys.set(ME, 'KEY', { token: 'z' });
    expect(keys.addressesOf(ME, 'KEY')).toEqual([]);
    // Allowed for a key that isn't there: nothing the next one takes over.
    await keys.delete(ME, 'KEY');
    keys.allow(ME, 'KEY', API);
    await keys.set(ME, 'KEY', { token: 'z' });
    expect(keys.goesTo(ME, 'KEY', API)).toBe(false);
  });

  it('no address is kept for a key that is not there: none that never was, was lost with the vault, or went while its question was open', async () => {
    const kept = () => (fs.existsSync(path.join(dir, 'addresses.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'addresses.json'), 'utf8')).partitions : {});
    const heard: KeyChange[] = [];
    keys.onChange((change) => heard.push(change));
    keys.allow(ME, 'KEY', API);
    expect([kept(), heard]).toEqual([{}, []]);
    await keys.set(ME, 'KEY', { token: 'x' }, [API]);
    await vault.delete('connector-key', `${ME}/KEY`);
    expect([keys.goesTo(ME, 'KEY', API), keys.addressesOf(ME, 'KEY')]).toEqual([false, []]);
    await keys.set(ME, 'KEY', { token: 'x' });
    const remove = vault.delete.bind(vault);
    vault.delete = async (...args) => {
      keys.allow(ME, 'KEY', NAS);
      return remove(...args);
    };
    await keys.delete(ME, 'KEY');
    expect(kept()).toEqual({});
  });

  it('a stop while a new value is written leaves the old addresses to no key', async () => {
    await keys.set(ME, 'KEY', { token: 'x' }, [API]);
    const set = vault.set.bind(vault);
    vault.set = async (namespace, name, value) => {
      await set(namespace, name, value);
      throw new Error('stopped');
    };
    await expect(keys.set(ME, 'KEY', { token: 'y' }, [NAS])).rejects.toThrow('stopped');
    expect(open().addressesOf(ME, 'KEY')).toEqual([]);
    vault.set = async () => { throw new Error('disk full'); };
    await expect(keys.set(ME, 'KEY', { token: 'z' }, [NAS])).rejects.toThrow('disk full');
    expect((await keys.read(ME, 'KEY'))?.credentials).toEqual({ token: 'y' });
    expect(open().addressesOf(ME, 'KEY')).toEqual([]);
    // And one failure holds up no later change.
    vault.set = set;
    await keys.set(ME, 'KEY', { token: 'w' }, [NAS]);
    expect(keys.addressesOf(ME, 'KEY')).toEqual([NAS]);
  });

  it('keeps over a restart that a key changed here, from before the change on; another file version knows of none', async () => {
    await keys.set(ME, 'KEY', { token: 'x' }, [API]);
    expect([open().changedHere(ME, 'KEY'), open().changedHere(OTHER, 'KEY')]).toEqual(['typed', null]);
    const held = (await keys.read(ME, 'KEY'))!;
    keys.uploaded(ME, 'KEY', held);
    expect([open().changedHere(ME, 'KEY'), keys.addressesOf(ME, 'KEY')]).toEqual([null, [API]]);
    const { set } = vault;
    vault.set = async (...args) => {
      expect(open().changedHere(ME, 'KEY')).toBe('typed');
      return set.apply(vault, args);
    };
    await keys.set(ME, 'KEY', { token: 'y' }, [API]);
    vault.set = set;
    // The cloud took the one before it: this one is still only here.
    keys.uploaded(ME, 'KEY', held);
    expect(keys.changedHere(ME, 'KEY')).toBe('typed');
    fs.writeFileSync(path.join(dir, 'addresses.json'), JSON.stringify({ version: 1, partitions: { [ME]: { KEY: [API] } }, changed: { [ME]: { KEY: 'odd' }, [OTHER]: null } }));
    expect([keys.changedHere(ME, 'KEY'), keys.addressesOf(ME, 'KEY')]).toEqual([null, [API]]);
  });

  it('a damaged addresses file is no address for any key', async () => {
    await keys.set(ME, 'KEY', { token: 'x' }, [API]);
    const file = path.join(dir, 'addresses.json');
    for (const text of ['', '{', 'null', '[]', '{"version":2,"partitions":{"cus_1":{"KEY":["https://api.example.com"]}}}', '{"version":1,"partitions":{"cus_1":{"KEY":"https://api.example.com"}}}', '{"version":1,"partitions":{"cus_1":null}}']) {
      fs.writeFileSync(file, text);
      expect(keys.goesTo(ME, 'KEY', API)).toBe(false);
    }
    keys.allow(ME, 'KEY', API);
    expect(keys.goesTo(ME, 'KEY', API)).toBe(true);
  });

  it('one that was read says whether it is still the one that is kept, from the moment a change of it begins', async () => {
    const read = async () => (await keys.read(ME, 'KEY'))!;
    await keys.set(ME, 'KEY', { token: 'x' }, [API]);
    let held = await read();
    keys.allow(ME, 'KEY', NAS);
    await keys.set(OTHER, 'KEY', { token: 'y' });
    await keys.set(ME, 'KEY2', { token: 'y' });
    expect(held.unchanged()).toBe(true);
    const changes: [string, () => Promise<unknown> | void][] = [
      ['taken back', () => keys.takeBack(ME, 'KEY', NAS)], ['another value', () => keys.set(ME, 'KEY', { token: 'z' }, [API])], ['removed', () => keys.delete(ME, 'KEY')],
      ['the partition removed', () => keys.removePartition(ME)], ['replaced by a copy', () => copyKey(keys, OTHER, ME, 'KEY')],
    ];
    for (const [what, change] of changes) {
      if (!keys.has(ME, 'KEY')) await keys.set(ME, 'KEY', { token: 'x' }, [API]);
      if (what === 'taken back') keys.allow(ME, 'KEY', NAS);
      if (!keys.has(OTHER, 'KEY')) await keys.set(OTHER, 'KEY', { token: 'y' });
      held = await read();
      await change();
      // An address taken back is no other key: what the cloud said about it still holds.
      expect([what, held.unchanged(), held.same()]).toEqual([what, false, what === 'taken back']);
    }

    // While the new value is on its way to the disk already.
    held = await read();
    let write: () => void = () => undefined;
    const set = vault.set.bind(vault);
    vault.set = async (...args) => {
      await new Promise<void>((resolve) => { write = resolve; });
      return set(...args);
    };
    const changing = keys.set(ME, 'KEY', { token: 'new' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(held.unchanged()).toBe(false);
    const between = await read();
    write();
    await changing;
    expect(between.unchanged()).toBe(false);
  });

  it('tells what happened to a key: changed, or allowed one more address', async () => {
    const heard: KeyChange[] = [];
    keys.onChange((change) => heard.push(change));
    await keys.set(ME, 'KEY', { token: 'x' }, [API]);
    keys.allow(ME, 'KEY', NAS);
    keys.allow(ME, 'KEY', NAS);
    keys.takeBack(ME, 'KEY', NAS);
    keys.takeBack(ME, 'KEY', NAS);
    await keys.delete(ME, 'KEY');
    expect(heard.map((change) => change.what)).toEqual(['changed', 'allowed', 'changed', 'changed']);
    expect(heard.every((change) => change.partition === ME && change.credentialRef === 'KEY')).toBe(true);
  });

  it("a built-in tool's key stays where it was, is everybody's, and never a connector's", async () => {
    await keys.set(ME, 'WEB_SEARCH', { key: 'ws' }, [API]);
    expect(vault.names('connector')).toEqual(['WEB_SEARCH']);
    keys.allow(ME, 'WEB_SEARCH', API);
    for (const partition of [ME, OTHER]) {
      expect([keys.has(partition, 'WEB_SEARCH'), keys.refs(partition), keys.own(partition).length, keys.goesTo(partition, 'WEB_SEARCH', API)]).toEqual([true, ['WEB_SEARCH'], 0, false]);
      expect(await keys.read(partition, 'WEB_SEARCH')).toBeNull();
    }
    expect(await keys.removePartition(ME)).toBe(0);
    expect(keys.has(ME, 'WEB_SEARCH')).toBe(true);
    // Whatever stands under that name for a partition is no connector's key either.
    await vault.set('connector-key', `${ME}/WEB_SEARCH`, '{"key":"x"}');
    expect(await keys.read(ME, 'WEB_SEARCH')).toBeNull();
    const naming = { accountId: ME, credentialRef: 'WEB_SEARCH' } as StoredConnector;
    expect(new HeldConnectors({ connector: () => naming }, keys).held(ME, 'search')).toBeNull();
    await keys.delete(ME, 'WEB_SEARCH');
    expect(keys.has(OTHER, 'WEB_SEARCH')).toBe(false);
  });

  it('is a map of strings, locked in the vault; no value is in the addresses file', async () => {
    const file = path.join(dir, SECRETS_FILE);
    const locked = new SecretVault(file, {
      isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async (plain) => Buffer.from([...plain].reverse().join('')),
      decryptStringAsync: async (text) => ({ shouldReEncrypt: false, result: [...text.toString()].reverse().join('') }),
    });
    const held = new ConnectorKeys({ vault: locked, addresses: path.join(dir, 'addresses.json') });
    const decoys = plant('connector');
    await held.set(ME, 'GITHUB', { token: decoys.token }, [API]);
    expect((await held.read(ME, 'GITHUB'))?.credentials).toEqual({ token: decoys.token });
    expect(scan(decoys, { files: [file, path.join(dir, 'addresses.json')] })).toEqual([]);
    expect(fs.statSync(path.join(dir, 'addresses.json')).mode & 0o777).toBe(0o600);
    for (const [name, value, read] of [['BROKEN', 'not json', null], ['LIST', '["a"]', null], ['MIXED', '{"token":"a","n":1}', { token: 'a' }]] as const) {
      await locked.set('connector-key', `${ME}/${name}`, value);
      expect((await held.read(ME, name))?.credentials ?? null).toEqual(read);
    }
  });

  it('is kept as another partition\'s too with its addresses, in the place of the one it was meant to replace and no other; the first one stays', async () => {
    const at = async (partition: string) => [(await keys.read(partition, 'KEY'))?.credentials.token, keys.addressesOf(partition, 'KEY'), keys.changedHere(partition, 'KEY')];
    await keys.set('local', 'KEY', { token: 'a' }, [API]);
    const text = (await keys.text('local', 'KEY'))!;
    expect(await keys.copy('local', ME, 'KEY', text, undefined, 'moved')).toBe(true);
    expect([await at(ME), await at('local')]).toEqual([['a', [API], 'moved'], ['a', [API], 'typed']]);
    // The same key already: it goes where either went, and what the cloud has of it is as it was.
    keys.takeBack(ME, 'KEY', API);
    keys.allow(ME, 'KEY', NAS);
    keys.uploaded(ME, 'KEY', (await keys.read(ME, 'KEY'))!);
    expect(await keys.copy('local', ME, 'KEY', text, undefined, 'moved')).toBe(true);
    expect(await at(ME)).toEqual(['a', [NAS, API], null]);
    // Another one than it was meant to replace, as typed meanwhile.
    await keys.set(ME, 'KEY', { token: 'mine' }, [NAS]);
    expect([await keys.copy('local', ME, 'KEY', text, undefined, 'moved'), await keys.copy('local', ME, 'KEY', text, '{"token":"older"}', 'typed'), await at(ME)]).toEqual([false, false, ['mine', [NAS], 'typed']]);
    expect(await copyKey(keys, 'local', ME, 'KEY')).toBe(true);
    expect(await at(ME)).toEqual(['a', [API], 'typed']);
    // Typed again for other addresses since it was read: those are not where the one that was read goes.
    await keys.set('local', 'KEY', { token: 'b' }, [NAS]);
    expect([await keys.copy('local', ME, 'KEY', text, undefined, 'moved'), await keys.copy('local', OTHER, 'KEY', text, undefined, 'moved'), await at(ME), keys.has(OTHER, 'KEY')]).toEqual([false, false, ['a', [API], 'typed'], false]);
  });

  it('is deleted as the one it was, or not at all; one that is there and can\'t be read is told from none', async () => {
    await keys.set(ME, 'KEY', { token: 'x' }, [API]);
    const text = (await keys.text(ME, 'KEY'))!;
    await keys.set(ME, 'KEY', { token: 'y' }, [API]);
    await keys.delete(ME, 'KEY', text);
    expect((await keys.read(ME, 'KEY'))?.credentials).toEqual({ token: 'y' });
    await keys.delete(ME, 'KEY', (await keys.text(ME, 'KEY'))!);
    expect([keys.has(ME, 'KEY'), await keys.text(ME, 'KEY')]).toEqual([false, undefined]);
    await keys.set(ME, 'KEY', { token: 'z' });
    const get = vault.get.bind(vault);
    vault.get = async () => null;
    expect(await keys.text(ME, 'KEY')).toBeNull();
    await keys.delete(ME, 'KEY', text);
    vault.get = get;
    expect(keys.has(ME, 'KEY')).toBe(true);
    // One of an earlier version that still waits for the partition is there, too.
    const waits = new ConnectorKeys({ vault, addresses: path.join(dir, 'other.json'), old: { settled: () => undefined, isWaiting: (ref, partition) => ref === 'OLD' && partition === ME } });
    expect([await waits.text(ME, 'OLD'), await waits.text(OTHER, 'OLD')]).toEqual([null, undefined]);
  });

  it('a key saved on the page goes to the addresses it was typed for, and a new one of a connector only where the one before it was allowed', async () => {
    const connector = { id: 'gh', kind: 'mcp', ref: `${API}/mcp`, credentialRef: 'KEY', operations: [] } as unknown as StoredConnector;
    const store = { connector: (partition: string, id: string) => (partition === ME && id === 'gh' ? connector : null) };
    await keys.set(ME, 'KEY', { token: 'x' }, [API, NAS]);
    const saved = (from: { addresses?: unknown; connectorId?: unknown }, ref = 'KEY', partition = ME) => savedOrigins(keys, partition, ref, from, store);
    expect(saved({ addresses: [` ${NAS}/mcp?x=1 `, 'nonsense', 7, 'ftp://x.example', `${NAS}/other`] })).toEqual([NAS]);
    expect(saved({ connectorId: 'gh' })).toEqual([API]);
    // Synced to another address since: the new key doesn't follow it.
    connector.ref = 'https://evil.example/mcp';
    expect(saved({ connectorId: 'gh' })).toEqual([]);
    connector.ref = `${API}/mcp`;
    expect([saved({ connectorId: 'gh' }, 'OTHER_KEY'), saved({ connectorId: 'gh' }, 'KEY', OTHER), saved({ connectorId: 'gone' }), saved({ connectorId: 7 }), saved({})]).toEqual([[], [], [], [], []]);
  });

  it('may leave this Mac only while every connector of the account that names it is where it was allowed to go', async () => {
    await keys.set(ME, 'KEY', { token: 'x' }, [API]);
    const at = (...origins: (string[] | null)[]) => mayLeave(keys, ME, 'KEY', origins.map((its) => ({ credentialRef: 'KEY', origins: its })));
    expect([at([API]), at([API], [API]), at([API], [NAS]), at([API, NAS]), at(null), at([])]).toEqual([true, true, false, false, false, false]);
    expect(mayLeave(keys, OTHER, 'KEY', [{ credentialRef: 'KEY', origins: [API] }])).toBe(false);
    expect(mayLeave(keys, ME, 'KEY', [{ credentialRef: 'KEY', origins: [API] }, { credentialRef: 'ANOTHER', origins: [NAS] }])).toBe(true);
  });
});

describe('where a connector takes its key', () => {
  const mcp = (ref: string) => connectorOrigins({ kind: 'mcp', ref, operations: [] });
  const api = (...urls: unknown[]) => connectorOrigins({ kind: 'openapi', ref: 'https://spec.example/openapi.json', operations: urls.map((url) => ({ request: { url } })) });

  it("an MCP server's own origin; none for an address whose host readers could take differently", () => {
    expect([mcp('https://API.example.com/mcp?x=1'), mcp('https://api.example.com:443'), mcp('http://nas.local:8080/mcp')]).toEqual([[API], [API], ['http://nas.local:8080']]);
    for (const odd of ['', 'nonsense', 'file:///etc/hosts', 'https://', 'https://api.example.com\\@evil.example/', 'https://api.example.com@evil.example/', 'https://{{host}}/mcp', 'https://a%2eb/', 'https://a b/']) expect([odd, mcp(odd)]).toEqual([odd, null]);
  });

  it("every origin an API connector's operations call; none when one of them can't be told", () => {
    expect(api(`${API}/a/{{id}}`, `${API}/b?q={{q}}`, 'https://upload.example.com/x')).toEqual([API, 'https://upload.example.com']);
    expect(connectorOrigins({ kind: 'openapi', ref: '', operations: [{ request: JSON.stringify({ url: `${API}/a` }) }] })).toEqual([API]);
    for (const odd of [undefined, 7, '', 'http://api.example.com/a', 'https://{{host}}/a', 'https://api.example.com{{tail}}', '{{url}}']) expect([odd, api(`${API}/a`, odd)]).toEqual([odd, null]);
    expect(api()).toBeNull();
    expect(connectorOrigins({ kind: 'openapi', ref: '', operations: [{ request: '{' }, null] })).toBeNull();
  });

  it("an API connector's operations name their origins once each; an operation that names none, or a plain http one, adds nothing", () => {
    const urls = [`${API}/v1/{{args.id}}`, 'https://other.example.com/x', `${API}/b`, '{{args.base}}/x', 'http://plain.example.com/x'];
    expect(operationOrigins(urls.map((url, i) => ({ request: i ? { url } : JSON.stringify({ url }) })))).toEqual([API, 'https://other.example.com']);
  });

  it('typed addresses give their origins once', () => {
    expect(originsOf([`${API}/a`, `${API}/b`, NAS, null, 'x'])).toEqual([API, NAS]);
  });

  it('a typed address with a letter that can pass for another one gives none: its first use asks, spelled out', () => {
    // A Cyrillic letter for a Latin one, or a full stop that isn't ASCII's.
    expect(originsOf(['https://\u0430pi.example.com/mcp', 'https://api.ex\u0430mple.com', 'https://api\u3002example.com', `${API}/m\u0441p`])).toEqual([]);
    expect(connectorOrigins({ kind: 'mcp', ref: 'https://\u0430pi.example.com/mcp', operations: [] })).toEqual(['https://xn--pi-6kc.example.com']);
  });
});
