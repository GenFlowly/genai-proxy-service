import fs from 'fs';
import os from 'os';
import path from 'path';
import { after, attachableVendorKeys, Encryptor, keychainOnly, LEGACY_KEYCHAIN_SERVICE, LegacyKeychainSecrets, mcpSecretNames, mcpSecrets, MemorySecrets, MemoryVault, moveLegacySecrets, SecretStore, SECRETS_FILE, SecretVault, STAGED_KEY_SUFFIX, vendorKeyLabel } from './secrets';
import { plant, scan } from '../../test/helpers/secretScan';
import { noted } from '../../test/helpers/attachNotes';

/**
 * A stand-in for safeStorage: "locks" by reversing and tagging with its key, and can be switched
 * off, rekeyed (old data no longer opens) or rotated (old data opens and asks to be locked again).
 */
function fakeEncryptor() {
  const state = { available: true, key: 'k1', previous: null as string | null };
  const encryptor: Encryptor = {
    isAsyncEncryptionAvailable: async () => state.available,
    encryptStringAsync: async (plain) => Buffer.from(`${state.key}:${[...plain].reverse().join('')}`),
    decryptStringAsync: async (locked) => {
      const text = locked.toString();
      const used = [state.key, state.previous].find((k) => k !== null && text.startsWith(`${k}:`));
      if (!used) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.');
      return { shouldReEncrypt: used !== state.key, result: [...text.slice(used.length + 1)].reverse().join('') };
    },
  };
  return { encryptor, state };
}

/**
 * A stand-in for `security`, which earlier versions stored MCP secrets with: it keeps generic
 * passwords in a JSON file and answers `security -i`'s find, find -w and delete as the real tool
 * prints them. It records every command it got on stdin.
 */
function fakeSecurity(items: { service: string; account: string; value: string }[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'security-'));
  const bin = path.join(dir, 'security');
  fs.writeFileSync(path.join(dir, 'items.json'), JSON.stringify(items));
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('fs');
const file = ${JSON.stringify(path.join(dir, 'items.json'))};
const line = fs.readFileSync(0, 'utf8').trim();
fs.appendFileSync(${JSON.stringify(path.join(dir, 'stdin'))}, line + '\\n');
const words = [...line.matchAll(/"((?:\\\\.|[^"\\\\])*)"|(\\S+)/g)].map((m) => m[1] !== undefined ? m[1].replace(/\\\\(.)/g, '$1') : m[2]);
const flag = (f) => { const i = words.indexOf(f); return i < 0 ? undefined : words[i + 1]; };
let items = JSON.parse(fs.readFileSync(file, 'utf8'));
const found = items.find((i) => i.service === flag('-s') && (flag('-a') === undefined || i.account === flag('-a')));
if (!found) { process.stderr.write('security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\\n'); process.exit(44); }
if (words[0] === 'delete-generic-password') { fs.writeFileSync(file, JSON.stringify(items.filter((i) => i !== found))); process.exit(0); }
if (words.includes('-w')) { process.stdout.write(found.value + '\\n'); process.exit(0); }
const plain = /^[\\x20-\\x7e]*$/.test(found.account) && !found.account.includes('"');
const acct = plain ? '"' + found.account + '"' : '0x' + Buffer.from(found.account).toString('hex').toUpperCase() + '  "escaped"';
process.stdout.write('keychain: "/Users/someone/Library/Keychains/login.keychain-db"\\nclass: "genp"\\nattributes:\\n    "acct"<blob>=' + acct + '\\n    "svce"<blob>="' + found.service + '"\\n');
`, { mode: 0o755 });
  return {
    bin,
    items: (): { service: string; account: string; value: string }[] => JSON.parse(fs.readFileSync(path.join(dir, 'items.json'), 'utf8')),
    stdin: () => (fs.existsSync(path.join(dir, 'stdin')) ? fs.readFileSync(path.join(dir, 'stdin'), 'utf8') : ''),
  };
}

const legacyItem = (account: string, value: string) => ({ service: LEGACY_KEYCHAIN_SERVICE, account, value });

const locked = (key: string, plain: string) => Buffer.from(`${key}:${[...plain].reverse().join('')}`).toString('base64');

describe('SecretVault (UA-463)', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-'));
    file = path.join(dir, 'profile', SECRETS_FILE);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps each secret locked in one versioned file only the person can open, by namespace, and reads it back', async () => {
    const { encryptor } = fakeEncryptor();
    const vault = new SecretVault(file, encryptor);
    await vault.set('mcp', 'lms_1/GITHUB_TOKEN', 'ghp_"quoted\\value');
    await vault.set('mcp', 'lms_2/GITHUB_TOKEN', 'other');
    await vault.set('app', 'auth0.refreshToken', 'rt-1');
    expect(await vault.get('mcp', 'lms_1/GITHUB_TOKEN')).toBe('ghp_"quoted\\value');
    expect(await vault.get('mcp', 'lms_2/GITHUB_TOKEN')).toBe('other');
    expect(await vault.get('app', 'auth0.refreshToken')).toBe('rt-1');
    expect(await vault.get('mcp', 'MISSING')).toBeNull();
    // A name is its namespace's: the same key in the other namespace is a different secret.
    expect(await vault.get('app', 'lms_1/GITHUB_TOKEN')).toBeNull();
    expect(await vault.get('mcp', 'auth0.refreshToken')).toBeNull();
    expect(vault.names('mcp')).toEqual(['lms_1/GITHUB_TOKEN', 'lms_2/GITHUB_TOKEN']);
    expect(vault.names('app')).toEqual(['auth0.refreshToken']);
    const onDisk = fs.readFileSync(file, 'utf8');
    for (const plain of ['ghp_', 'other', 'rt-1']) expect(onDisk).not.toContain(plain);
    expect(JSON.parse(onDisk)).toEqual({
      version: 1,
      namespaces: { mcp: { 'lms_1/GITHUB_TOKEN': locked('k1', 'ghp_"quoted\\value'), 'lms_2/GITHUB_TOKEN': locked('k1', 'other') }, app: { 'auth0.refreshToken': locked('k1', 'rt-1') } },
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual([SECRETS_FILE]);
    // Another vault on the same file, the next start of the app, reads the same.
    expect(await new SecretVault(file, encryptor).get('mcp', 'lms_1/GITHUB_TOKEN')).toBe('ghp_"quoted\\value');
  });

  it('changes and deletes one secret, leaving the others and the other namespace', async () => {
    const vault = new SecretVault(file, fakeEncryptor().encryptor);
    await vault.set('mcp', 'lms_1/A', '1');
    await vault.set('mcp', 'lms_1/B', '2');
    await vault.set('app', 'A', 'app');
    await vault.set('mcp', 'lms_1/A', '3');
    await vault.delete('mcp', 'lms_1/B');
    await vault.delete('mcp', 'lms_9/NOTHING');
    await vault.delete('app', 'NOTHING');
    expect(await vault.get('mcp', 'lms_1/A')).toBe('3');
    expect(await vault.get('mcp', 'lms_1/B')).toBeNull();
    expect(await vault.get('app', 'A')).toBe('app');
    expect(vault.names('mcp')).toEqual(['lms_1/A']);
  });

  it("keeps nothing in the clear when the Mac can't lock it, and says so", async () => {
    const { encryptor, state } = fakeEncryptor();
    state.available = false;
    const vault = new SecretVault(file, encryptor);
    await expect(vault.set('mcp', 'lms_1/TOKEN', 'v')).rejects.toThrow("Unbiase Code can't lock lms_1/TOKEN on this Mac");
    expect(fs.existsSync(file)).toBe(false);
    expect(await vault.get('mcp', 'lms_1/TOKEN')).toBeNull();
  });

  it("treats a secret locked with a key this Mac no longer has as missing, so it's asked for again", async () => {
    const { encryptor, state } = fakeEncryptor();
    const vault = new SecretVault(file, encryptor);
    await vault.set('mcp', 'lms_1/TOKEN', 'v');
    state.key = 'k2';
    expect(await vault.get('mcp', 'lms_1/TOKEN')).toBeNull();
    expect(vault.names('mcp')).toEqual(['lms_1/TOKEN']);
    await vault.set('mcp', 'lms_1/TOKEN', 'w');
    expect(await vault.get('mcp', 'lms_1/TOKEN')).toBe('w');
  });

  it("locks nothing with Chromium's mock keychain, whose key is public", async () => {
    const { encryptor } = fakeEncryptor();
    expect(keychainOnly(encryptor, false)).toBe(encryptor);
    const mock = keychainOnly(encryptor, true);
    expect(await mock.isAsyncEncryptionAvailable()).toBe(false);
    await expect(mock.encryptStringAsync('v')).rejects.toThrow('the Keychain key is not in use');
    await expect(mock.decryptStringAsync(Buffer.from('x'))).rejects.toThrow('the Keychain key is not in use');
    const vault = new SecretVault(file, mock);
    await expect(vault.set('mcp', 'lms_1/TOKEN', 'v')).rejects.toThrow("can't lock lms_1/TOKEN");
    expect(fs.existsSync(file)).toBe(false);
  });

  it('locks a secret again when safeStorage says its key changed', async () => {
    const { encryptor, state } = fakeEncryptor();
    const vault = new SecretVault(file, encryptor);
    await vault.set('mcp', 'lms_1/TOKEN', 'v');
    state.previous = 'k1';
    state.key = 'k2';
    expect(await vault.get('mcp', 'lms_1/TOKEN')).toBe('v');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).namespaces.mcp['lms_1/TOKEN']).toBe(locked('k2', 'v'));
    state.previous = null;
    expect(await vault.get('mcp', 'lms_1/TOKEN')).toBe('v');
  });

  it('reads an unreadable, damaged or differently versioned file as empty', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const content of ['{not json', JSON.stringify({ namespaces: { mcp: { 'lms_1/TOKEN': 42 } } }), JSON.stringify({ version: 1, namespaces: { mcp: { 'lms_1/TOKEN': 42 } } }), JSON.stringify({ version: 2, namespaces: { mcp: { 'lms_1/TOKEN': locked('k1', 'v') } } })]) {
      fs.writeFileSync(file, content);
      const vault = new SecretVault(file, fakeEncryptor().encryptor);
      expect(await vault.get('mcp', 'lms_1/TOKEN')).toBeNull();
    }
  });

  describe('the files earlier versions kept', () => {
    const legacyPaths = () => ({ mcp: path.join(path.dirname(file), 'mcp-secrets.json'), app: path.join(path.dirname(file), 'app-secrets.json') });

    it('moves mcp-secrets.json and app-secrets.json into the one file as they are, reads them back, then deletes them', async () => {
      const legacy = legacyPaths();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(legacy.mcp, JSON.stringify({ 'lms_1/GITHUB_TOKEN': locked('k1', 'ghp_1'), 'lms_2/API_KEY': locked('k1', 'key 2'), odd: 7 }));
      fs.writeFileSync(legacy.app, JSON.stringify({ 'auth0.refreshToken': locked('k1', 'refresh') }));
      const { encryptor } = fakeEncryptor();
      const vault = new SecretVault(file, encryptor);
      expect(vault.migrated).toEqual({ mcp: 2, app: 1 });
      expect(fs.existsSync(legacy.mcp)).toBe(false);
      expect(fs.existsSync(legacy.app)).toBe(false);
      expect(await vault.get('mcp', 'lms_1/GITHUB_TOKEN')).toBe('ghp_1');
      expect(await vault.get('mcp', 'lms_2/API_KEY')).toBe('key 2');
      expect(await vault.get('app', 'auth0.refreshToken')).toBe('refresh');
      expect(vault.names('mcp')).toEqual(['lms_1/GITHUB_TOKEN', 'lms_2/API_KEY']);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      // The next start finds nothing to move.
      expect(new SecretVault(file, encryptor).migrated).toEqual({ mcp: 0, app: 0 });
    });

    it('keeps a secret the one file already has over the legacy copy, and still deletes the legacy file', async () => {
      const legacy = legacyPaths();
      const { encryptor } = fakeEncryptor();
      await new SecretVault(file, encryptor).set('mcp', 'lms_1/TOKEN', 'new');
      fs.writeFileSync(legacy.mcp, JSON.stringify({ 'lms_1/TOKEN': locked('k1', 'old'), 'lms_1/OTHER': locked('k1', 'other') }));
      const vault = new SecretVault(file, encryptor);
      expect(vault.migrated).toEqual({ mcp: 1, app: 0 });
      expect(await vault.get('mcp', 'lms_1/TOKEN')).toBe('new');
      expect(await vault.get('mcp', 'lms_1/OTHER')).toBe('other');
      expect(fs.existsSync(legacy.mcp)).toBe(false);
    });

    it("leaves a legacy file it can't read for the next start, and moves nothing from it", async () => {
      const legacy = legacyPaths();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(legacy.mcp, '{not json');
      fs.writeFileSync(legacy.app, JSON.stringify(['a list']));
      const vault = new SecretVault(file, fakeEncryptor().encryptor);
      expect(vault.migrated).toEqual({ mcp: 0, app: 0 });
      expect(fs.existsSync(legacy.mcp)).toBe(true);
      expect(fs.existsSync(legacy.app)).toBe(true);
      expect(fs.existsSync(file)).toBe(false);
    });
  });

  describe('the views', () => {
    it("the runner's reads values by server and name; the bridge's says only whether one is kept", async () => {
      const vault = new MemoryVault();
      const runner = mcpSecrets(vault);
      const bridge = mcpSecretNames(vault);
      expect('get' in bridge).toBe(false);
      await bridge.set('lms_1', 'GITHUB_TOKEN', 'v');
      expect(await bridge.has('lms_1', 'GITHUB_TOKEN')).toBe(true);
      expect(await bridge.has('lms_1', 'OTHER')).toBe(false);
      expect(await runner.get('lms_1', 'GITHUB_TOKEN')).toBe('v');
      expect(await runner.get('lms_2', 'GITHUB_TOKEN')).toBeNull();
      expect(vault.names('mcp')).toEqual(['lms_1/GITHUB_TOKEN']);
      expect(vault.names('app')).toEqual([]);
      await bridge.delete('lms_1', 'GITHUB_TOKEN');
      expect(await runner.get('lms_1', 'GITHUB_TOKEN')).toBeNull();
      expect(await runner.has('lms_1', 'GITHUB_TOKEN')).toBe(false);
    });

    it('a secret from the dialog is in the clear nowhere on disk, only its name is', async () => {
      const dialog = plant('dialog');
      const { encryptor } = fakeEncryptor();
      const vault = new SecretVault(file, encryptor);
      const runner = mcpSecrets(vault);
      await runner.set('lms_1', 'GITHUB_TOKEN', dialog.token);
      await runner.set('lms_1', 'API_KEY', dialog.key);
      await runner.set('lms_1', 'PASSWORD', dialog.password);
      expect(scan(dialog, { files: [file], captures: { names: JSON.stringify(vault.names('mcp')) } })).toEqual([]);
      expect(vault.names('mcp')).toEqual(['lms_1/GITHUB_TOKEN', 'lms_1/API_KEY', 'lms_1/PASSWORD']);
      expect(await runner.get('lms_1', 'GITHUB_TOKEN')).toBe(dialog.token);
    });
  });
});

describe('the legacy Keychain items', () => {
  it('lists one at a time, reads and deletes through security -i, nothing on its command line', async () => {
    const fake = fakeSecurity([legacyItem('lms_1/GITHUB_TOKEN', 'va"l ue'), { service: 'Something Else', account: 'x/Y', value: 'no' }]);
    const legacy = new LegacyKeychainSecrets(fake.bin);
    expect(await legacy.next()).toBe('lms_1/GITHUB_TOKEN');
    expect(await legacy.get('lms_1/GITHUB_TOKEN')).toBe('va"l ue');
    expect(await legacy.get('lms_1/MISSING')).toBeNull();
    await legacy.delete('lms_1/GITHUB_TOKEN');
    expect(await legacy.next()).toBeNull();
    expect(fake.items()).toEqual([{ service: 'Something Else', account: 'x/Y', value: 'no' }]);
    expect(fake.stdin().split('\n').filter(Boolean)).toEqual([
      `find-generic-password -s "${LEGACY_KEYCHAIN_SERVICE}"`,
      `find-generic-password -s "${LEGACY_KEYCHAIN_SERVICE}" -a "lms_1/GITHUB_TOKEN" -w`,
      `find-generic-password -s "${LEGACY_KEYCHAIN_SERVICE}" -a "lms_1/MISSING" -w`,
      `delete-generic-password -s "${LEGACY_KEYCHAIN_SERVICE}" -a "lms_1/GITHUB_TOKEN"`,
      `find-generic-password -s "${LEGACY_KEYCHAIN_SERVICE}"`,
    ]);
  });

  it('reads an account security prints in hex', async () => {
    const fake = fakeSecurity([legacyItem('lms_é/TOKEN', 'v')]);
    expect(await new LegacyKeychainSecrets(fake.bin).next()).toBe('lms_é/TOKEN');
  });

  it("finds nothing when security can't run", async () => {
    const legacy = new LegacyKeychainSecrets('/nonexistent/security');
    expect(await legacy.next()).toBeNull();
    expect(await legacy.get('lms_1/X')).toBeNull();
    await expect(legacy.delete('lms_1/X')).resolves.toBeUndefined();
  });
});

describe('moving the legacy items (UA-232)', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'move-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('locks each one in the store, reads it back, then deletes the Keychain item', async () => {
    const fake = fakeSecurity([legacyItem('lms_1/GITHUB_TOKEN', 'ghp_1'), legacyItem('lms_2/API_KEY', 'key 2'), { service: 'Other', account: 'a/b', value: 'kept' }]);
    const store = mcpSecrets(new SecretVault(path.join(dir, SECRETS_FILE), fakeEncryptor().encryptor));
    expect(await moveLegacySecrets(new LegacyKeychainSecrets(fake.bin), store)).toEqual({ moved: 2, remaining: false });
    expect(await store.get('lms_1', 'GITHUB_TOKEN')).toBe('ghp_1');
    expect(await store.get('lms_2', 'API_KEY')).toBe('key 2');
    // Only our service's items go; nothing else in the Keychain is touched.
    expect(fake.items()).toEqual([{ service: 'Other', account: 'a/b', value: 'kept' }]);
    // A second start finds nothing to move.
    expect(await moveLegacySecrets(new LegacyKeychainSecrets(fake.bin), store)).toEqual({ moved: 0, remaining: false });
  });

  it('keeps a value the store already has, and still deletes the old item', async () => {
    const fake = fakeSecurity([legacyItem('lms_1/TOKEN', 'old')]);
    const store = new MemorySecrets();
    await store.set('lms_1', 'TOKEN', 'new');
    expect(await moveLegacySecrets(new LegacyKeychainSecrets(fake.bin), store)).toEqual({ moved: 1, remaining: false });
    expect(await store.get('lms_1', 'TOKEN')).toBe('new');
    expect(fake.items()).toEqual([]);
    expect(fake.stdin()).not.toContain('-w');
  });

  it("deletes nothing it couldn't lock away, and leaves it for the next start", async () => {
    const fake = fakeSecurity([legacyItem('lms_1/TOKEN', 'v1'), legacyItem('lms_2/TOKEN', 'v2')]);
    const { encryptor, state } = fakeEncryptor();
    state.available = false;
    const store = mcpSecrets(new SecretVault(path.join(dir, SECRETS_FILE), encryptor));
    expect(await moveLegacySecrets(new LegacyKeychainSecrets(fake.bin), store)).toEqual({ moved: 0, remaining: true });
    expect(fake.items()).toHaveLength(2);
    // Once it can, the next start moves them.
    state.available = true;
    expect(await moveLegacySecrets(new LegacyKeychainSecrets(fake.bin), store)).toEqual({ moved: 2, remaining: false });
  });

  it("stops, deleting nothing, at a value that doesn't read back the same", async () => {
    const fake = fakeSecurity([legacyItem('lms_1/TOKEN', 'v1')]);
    const forgetful: SecretStore = { get: async () => null, has: async () => false, set: async () => undefined, delete: async () => undefined };
    expect(await moveLegacySecrets(new LegacyKeychainSecrets(fake.bin), forgetful)).toEqual({ moved: 0, remaining: true });
    expect(fake.items()).toHaveLength(1);
  });

  it('never goes round an item it already saw, and leaves an account that names no server', async () => {
    const stuck = { next: async () => 'lms_1/TOKEN', get: async () => 'v', delete: async () => undefined } as unknown as LegacyKeychainSecrets;
    expect(await moveLegacySecrets(stuck, new MemorySecrets())).toEqual({ moved: 1, remaining: true });
    const odd = fakeSecurity([legacyItem('no-slash', 'v')]);
    expect(await moveLegacySecrets(new LegacyKeychainSecrets(odd.bin), new MemorySecrets())).toEqual({ moved: 0, remaining: true });
    expect(odd.items()).toHaveLength(1);
  });

  it('nothing is read or kept before the move is done, even if the move failed', async () => {
    let finish!: () => void;
    const moving = new Promise<void>((resolve) => { finish = resolve; });
    const store = new MemorySecrets();
    const gated = after(moving, store);
    const order: string[] = [];
    const read = gated.get('lms_1', 'TOKEN').then((value) => order.push(`read ${value}`));
    const kept = gated.has('lms_1', 'TOKEN').then((value) => order.push(`has ${value}`));
    await new Promise((r) => setTimeout(r, 20));
    order.push('moved');
    await store.set('lms_1', 'TOKEN', 'v');
    finish();
    await Promise.all([read, kept]);
    expect(order).toEqual(['moved', 'read v', 'has true']);
    const failed = after(Promise.reject(new Error('security crashed')), store);
    await failed.set('lms_1', 'OTHER', 'w');
    expect(await failed.get('lms_1', 'OTHER')).toBe('w');
    await failed.delete('lms_1', 'OTHER');
    expect(await store.get('lms_1', 'OTHER')).toBeNull();
  });
});

describe('the in-memory stores', () => {
  it('MemorySecrets keeps secrets per server and name', async () => {
    const secrets = new MemorySecrets();
    await secrets.set('a', 'TOKEN', '1');
    expect(await secrets.get('a', 'TOKEN')).toBe('1');
    expect(await secrets.has('a', 'TOKEN')).toBe(true);
    expect(await secrets.get('b', 'TOKEN')).toBeNull();
    expect(await secrets.has('b', 'TOKEN')).toBe(false);
    await secrets.delete('a', 'TOKEN');
    expect(await secrets.get('a', 'TOKEN')).toBeNull();
  });

  it('MemoryVault keeps secrets per namespace', async () => {
    const vault = new MemoryVault();
    await vault.set('mcp', 'a/TOKEN', '1');
    await vault.set('app', 'a/TOKEN', '2');
    expect(await vault.get('mcp', 'a/TOKEN')).toBe('1');
    expect(await vault.get('app', 'a/TOKEN')).toBe('2');
    expect(vault.names('mcp')).toEqual(['a/TOKEN']);
    await vault.delete('mcp', 'a/TOKEN');
    expect(await vault.get('mcp', 'a/TOKEN')).toBeNull();
    expect(vault.names('mcp')).toEqual([]);
    expect(vault.names('app')).toEqual(['a/TOKEN']);
  });
});

describe('the vendor keys an attach moves to the account (UA-666)', () => {
  async function vaultWith(): Promise<MemoryVault> {
    const vault = new MemoryVault();
    await vault.set('llm', 'local/openai', 'sk-local-openai');
    await vault.set('llm', `local/openai${STAGED_KEY_SUFFIX}`, 'sk-local-staged');
    await vault.set('llm', 'local/anthropic', 'sk-local-anthropic');
    await vault.set('embedding', 'local/voyage', 'pa-local');
    await vault.set('vectordb', 'local/zilliz', 'zilliz-local');
    await vault.set('search', 'local/tavily', 'tvly-local');
    await vault.set('llm', 'cus_1/anthropic', 'sk-account-anthropic');
    await vault.set('llm', 'cus_2/openai', 'sk-other-account');
    await vault.set('connector', 'GITHUB', '{"token":"gh"}');
    return vault;
  }

  it('lists the local keys in every vendor namespace, not their staged twins, flagging a vendor the account already has', async () => {
    const vault = await vaultWith();
    expect(attachableVendorKeys(vault).list('local', 'cus_1')).toEqual([
      { namespace: 'llm', vendor: 'openai', replaces: false },
      { namespace: 'llm', vendor: 'anthropic', replaces: true },
      { namespace: 'embedding', vendor: 'voyage', replaces: false },
      { namespace: 'vectordb', vendor: 'zilliz', replaces: false },
      { namespace: 'search', vendor: 'tavily', replaces: false },
    ]);
    expect(attachableVendorKeys(new MemoryVault()).list('local', 'cus_1')).toEqual([]);
  });

  it("moves every key and staged twin under the account; a vendor the account holds is replaced only when confirmed, else the account's stays and the local one goes", async () => {
    const vault = await vaultWith();
    const sync = (its: MemoryVault, replace?: (id: string) => boolean) => attachableVendorKeys(its).move('local', 'cus_1', noted(attachableVendorKeys(its).present('local', 'cus_1'), replace));
    expect(await sync(vault)).toEqual({ moved: 5, dropped: 1 });
    expect(vault.names('llm').sort()).toEqual(['cus_1/anthropic', 'cus_1/openai', `cus_1/openai${STAGED_KEY_SUFFIX}`, 'cus_2/openai']);
    expect(await vault.get('llm', 'cus_1/openai')).toBe('sk-local-openai');
    expect(await vault.get('llm', `cus_1/openai${STAGED_KEY_SUFFIX}`)).toBe('sk-local-staged');
    expect(await vault.get('llm', 'cus_1/anthropic')).toBe('sk-account-anthropic');
    expect(await vault.get('embedding', 'cus_1/voyage')).toBe('pa-local');
    expect(await vault.get('vectordb', 'cus_1/zilliz')).toBe('zilliz-local');
    expect(await vault.get('search', 'cus_1/tavily')).toBe('tvly-local');
    expect(vault.names('connector')).toEqual(['GITHUB']);
    expect([...vault.values.keys()].filter((k) => k.includes(':local/'))).toEqual([]);

    const confirmed = await vaultWith();
    expect(await sync(confirmed, (id) => id === 'llm/anthropic')).toEqual({ moved: 6, dropped: 0 });
    expect(await confirmed.get('llm', 'cus_1/anthropic')).toBe('sk-local-anthropic');
    expect(await confirmed.get('llm', 'cus_2/openai')).toBe('sk-other-account');
  });

  it('moves only the keys it was told of, and those only while they are as they were found, on either side; one it can\'t open stays (UA-663)', async () => {
    const vault = await vaultWith();
    const keys = attachableVendorKeys(vault);
    const found = noted(keys.present('local', 'cus_1'), () => true);
    expect(Object.keys(found).sort()).toEqual(['embedding/voyage', 'llm/anthropic', 'llm/openai', `llm/openai${STAGED_KEY_SUFFIX}`, 'search/tavily', 'vectordb/zilliz']);
    expect(JSON.stringify(found)).not.toMatch(/sk-|pa-local|zilliz-local|tvly/);
    // Typed later as This Mac, another one since, typed for the account since, and removed from it since.
    await vault.set('llm', 'local/mistral', 'mi-later');
    await vault.set('llm', 'local/openai', 'sk-later');
    await vault.set('embedding', 'cus_1/voyage', 'pa-of-the-account');
    await vault.delete('llm', 'cus_1/anthropic');
    const get = vault.get.bind(vault);
    vault.get = async (namespace, key) => (key === 'local/tavily' ? null : get(namespace, key));
    expect(await keys.move('local', 'cus_1', found)).toEqual({ moved: 2, dropped: 0 });
    expect(Object.fromEntries([...vault.values].filter(([name]) => !/connector|cus_2/.test(name)))).toEqual({
      'llm:local/mistral': 'mi-later', 'llm:local/openai': 'sk-later', 'llm:local/anthropic': 'sk-local-anthropic', 'embedding:local/voyage': 'pa-local', 'search:local/tavily': 'tvly-local',
      [`llm:cus_1/openai${STAGED_KEY_SUFFIX}`]: 'sk-local-staged', 'embedding:cus_1/voyage': 'pa-of-the-account', 'vectordb:cus_1/zilliz': 'zilliz-local',
    });
  });

  it('names a vendor as the sidecar does: the LLM providers by their labels, the embedding vendors by theirs, the rest capitalised', () => {
    expect(['openai', 'anthropic', 'google', 'xai', 'together_ai', 'ollama'].map((v) => vendorKeyLabel('llm', v))).toEqual(['OpenAI', 'Anthropic', 'Google', 'xAI', 'Together AI', 'Ollama']);
    expect(vendorKeyLabel('embedding', 'huggingface')).toBe('Hugging Face');
    expect(vendorKeyLabel('vectordb', 'zilliz')).toBe('Zilliz');
    expect(vendorKeyLabel('search', 'tavily')).toBe('Tavily');
  });
});
