import fs from 'fs';
import os from 'os';
import path from 'path';
import { after, EncryptedSecrets, Encryptor, keychainOnly, LEGACY_KEYCHAIN_SERVICE, LegacyKeychainSecrets, MemorySecrets, moveLegacySecrets, SecretStore } from './secrets';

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

describe('EncryptedSecrets', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-'));
    file = path.join(dir, 'profile', 'mcp-secrets.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps each secret locked, in a file only the person can open, and reads it back', async () => {
    const { encryptor } = fakeEncryptor();
    const secrets = new EncryptedSecrets(file, encryptor);
    await secrets.set('lms_1', 'GITHUB_TOKEN', 'ghp_"quoted\\value');
    await secrets.set('lms_2', 'GITHUB_TOKEN', 'other');
    expect(await secrets.get('lms_1', 'GITHUB_TOKEN')).toBe('ghp_"quoted\\value');
    expect(await secrets.get('lms_2', 'GITHUB_TOKEN')).toBe('other');
    expect(await secrets.get('lms_1', 'MISSING')).toBeNull();
    const onDisk = fs.readFileSync(file, 'utf8');
    expect(onDisk).not.toContain('ghp_');
    expect(onDisk).not.toContain('other');
    expect(Object.keys(JSON.parse(onDisk))).toEqual(['lms_1/GITHUB_TOKEN', 'lms_2/GITHUB_TOKEN']);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // Another store on the same file, the next start of the app, reads the same.
    expect(await new EncryptedSecrets(file, encryptor).get('lms_1', 'GITHUB_TOKEN')).toBe('ghp_"quoted\\value');
  });

  it('changes and deletes one secret, leaving the others', async () => {
    const secrets = new EncryptedSecrets(file, fakeEncryptor().encryptor);
    await secrets.set('lms_1', 'A', '1');
    await secrets.set('lms_1', 'B', '2');
    await secrets.set('lms_1', 'A', '3');
    await secrets.delete('lms_1', 'B');
    await secrets.delete('lms_9', 'NOTHING');
    expect(await secrets.get('lms_1', 'A')).toBe('3');
    expect(await secrets.get('lms_1', 'B')).toBeNull();
  });

  it("keeps nothing in the clear when the Mac can't lock it, and says so", async () => {
    const { encryptor, state } = fakeEncryptor();
    state.available = false;
    const secrets = new EncryptedSecrets(file, encryptor);
    await expect(secrets.set('lms_1', 'TOKEN', 'v')).rejects.toThrow("Unbiase Code can't lock TOKEN on this Mac");
    expect(fs.existsSync(file)).toBe(false);
    expect(await secrets.get('lms_1', 'TOKEN')).toBeNull();
  });

  it("treats a secret locked with a key this Mac no longer has as missing, so it's asked for again", async () => {
    const { encryptor, state } = fakeEncryptor();
    const secrets = new EncryptedSecrets(file, encryptor);
    await secrets.set('lms_1', 'TOKEN', 'v');
    state.key = 'k2';
    expect(await secrets.get('lms_1', 'TOKEN')).toBeNull();
    await secrets.set('lms_1', 'TOKEN', 'w');
    expect(await secrets.get('lms_1', 'TOKEN')).toBe('w');
  });

  it("locks nothing with Chromium's mock keychain, whose key is public", async () => {
    const { encryptor } = fakeEncryptor();
    expect(keychainOnly(encryptor, false)).toBe(encryptor);
    const mock = keychainOnly(encryptor, true);
    expect(await mock.isAsyncEncryptionAvailable()).toBe(false);
    await expect(mock.encryptStringAsync('v')).rejects.toThrow('the Keychain key is not in use');
    await expect(mock.decryptStringAsync(Buffer.from('x'))).rejects.toThrow('the Keychain key is not in use');
    const secrets = new EncryptedSecrets(file, mock);
    await expect(secrets.set('lms_1', 'TOKEN', 'v')).rejects.toThrow("can't lock TOKEN");
    expect(fs.existsSync(file)).toBe(false);
  });

  it('locks a secret again when safeStorage says its key changed', async () => {
    const { encryptor, state } = fakeEncryptor();
    const secrets = new EncryptedSecrets(file, encryptor);
    await secrets.set('lms_1', 'TOKEN', 'v');
    state.previous = 'k1';
    state.key = 'k2';
    expect(await secrets.get('lms_1', 'TOKEN')).toBe('v');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))['lms_1/TOKEN']).toBe(Buffer.from('k2:v').toString('base64'));
    state.previous = null;
    expect(await secrets.get('lms_1', 'TOKEN')).toBe('v');
  });

  it('reads an unreadable or damaged file as empty', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    expect(await new EncryptedSecrets(file, fakeEncryptor().encryptor).get('lms_1', 'TOKEN')).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ 'lms_1/TOKEN': 42 }));
    expect(await new EncryptedSecrets(file, fakeEncryptor().encryptor).get('lms_1', 'TOKEN')).toBeNull();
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
    const store = new EncryptedSecrets(path.join(dir, 'mcp-secrets.json'), fakeEncryptor().encryptor);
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
    const store = new EncryptedSecrets(path.join(dir, 'mcp-secrets.json'), encryptor);
    expect(await moveLegacySecrets(new LegacyKeychainSecrets(fake.bin), store)).toEqual({ moved: 0, remaining: true });
    expect(fake.items()).toHaveLength(2);
    // Once it can, the next start moves them.
    state.available = true;
    expect(await moveLegacySecrets(new LegacyKeychainSecrets(fake.bin), store)).toEqual({ moved: 2, remaining: false });
  });

  it("stops, deleting nothing, at a value that doesn't read back the same", async () => {
    const fake = fakeSecurity([legacyItem('lms_1/TOKEN', 'v1')]);
    const forgetful: SecretStore = { get: async () => null, set: async () => undefined, delete: async () => undefined };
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
    await new Promise((r) => setTimeout(r, 20));
    order.push('moved');
    await store.set('lms_1', 'TOKEN', 'v');
    finish();
    await read;
    expect(order).toEqual(['moved', 'read v']);
    const failed = after(Promise.reject(new Error('security crashed')), store);
    await failed.set('lms_1', 'OTHER', 'w');
    expect(await failed.get('lms_1', 'OTHER')).toBe('w');
    await failed.delete('lms_1', 'OTHER');
    expect(await store.get('lms_1', 'OTHER')).toBeNull();
  });
});

describe('MemorySecrets', () => {
  it('keeps secrets per server and name', async () => {
    const secrets = new MemorySecrets();
    await secrets.set('a', 'TOKEN', '1');
    expect(await secrets.get('a', 'TOKEN')).toBe('1');
    expect(await secrets.get('b', 'TOKEN')).toBeNull();
    await secrets.delete('a', 'TOKEN');
    expect(await secrets.get('a', 'TOKEN')).toBeNull();
  });
});
