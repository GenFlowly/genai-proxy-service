import fs from 'fs';
import os from 'os';
import path from 'path';
import { APP_SECRET_NAMES, AppSecrets, MemoryAppSecrets } from './appSecrets';
import { Encryptor, MemoryVault, SecretVault, SECRETS_FILE } from '../runner/secrets';

/** safeStorage as a reversible scramble, so the file can be checked for the plain value. */
function fakeEncryptor(available = true): Encryptor & { reEncrypt: boolean } {
  const fake = {
    reEncrypt: false,
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (plain: string) => Buffer.from(`locked:${Buffer.from(plain).toString('hex')}`),
    decryptStringAsync: async (locked: Buffer) => {
      const text = locked.toString();
      if (!text.startsWith('locked:')) throw new Error('not ours');
      return { shouldReEncrypt: fake.reEncrypt, result: Buffer.from(text.slice('locked:'.length), 'hex').toString() };
    },
  };
  return fake;
}

const lockedHex = (plain: string) => Buffer.from(`locked:${Buffer.from(plain).toString('hex')}`).toString('base64');

describe('AppSecrets', () => {
  let dir: string;
  let file: string;
  // Built at run time so no token-shaped literal sits in the source.
  const token = ['rt', 'v1', 'A'.repeat(24)].join('_');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-secrets-'));
    file = path.join(dir, SECRETS_FILE);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("keeps a secret locked in the vault's app namespace, in a file only the app may read, and gives it back", async () => {
    const vault = new SecretVault(file, fakeEncryptor());
    const secrets = new AppSecrets(vault);
    expect(await secrets.get(APP_SECRET_NAMES.refreshToken)).toBeNull();
    await secrets.set(APP_SECRET_NAMES.refreshToken, token);
    expect(await secrets.get(APP_SECRET_NAMES.refreshToken)).toBe(token);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).not.toContain(token);
    expect(JSON.parse(raw)).toEqual({ version: 1, namespaces: { app: { [APP_SECRET_NAMES.refreshToken]: lockedHex(token) } } });
    expect(vault.names('app')).toEqual([APP_SECRET_NAMES.refreshToken]);
    expect(vault.names('mcp')).toEqual([]);
  });

  it('forgets a secret, and leaves the others and the other namespace', async () => {
    const vault = new MemoryVault();
    const secrets = new AppSecrets(vault);
    await vault.set('mcp', 'a', 'mcp a');
    await secrets.set('a', '1');
    await secrets.set('b', '2');
    await secrets.delete('a');
    expect(await secrets.get('a')).toBeNull();
    expect(await secrets.get('b')).toBe('2');
    expect(await vault.get('mcp', 'a')).toBe('mcp a');
  });

  it("refuses to keep a secret when safeStorage can't lock it, and reads none", async () => {
    const secrets = new AppSecrets(new SecretVault(file, fakeEncryptor(false)));
    await expect(secrets.set('a', '1')).rejects.toThrow("can't lock a");
    fs.writeFileSync(file, JSON.stringify({ version: 1, namespaces: { app: { a: Buffer.from('locked:31').toString('base64') } } }));
    expect(await secrets.get('a')).toBeNull();
  });

  it('treats a value locked with a key this Mac no longer has as missing', async () => {
    const secrets = new AppSecrets(new SecretVault(file, fakeEncryptor()));
    fs.writeFileSync(file, JSON.stringify({ version: 1, namespaces: { app: { a: Buffer.from('someone-elses').toString('base64') } } }));
    expect(await secrets.get('a')).toBeNull();
  });

  it('locks a value again when safeStorage asks', async () => {
    const encryptor = fakeEncryptor();
    const secrets = new AppSecrets(new SecretVault(file, encryptor));
    await secrets.set('a', 'value');
    const before = fs.readFileSync(file, 'utf8');
    encryptor.reEncrypt = true;
    const spy = jest.spyOn(encryptor, 'encryptStringAsync');
    expect(await secrets.get('a')).toBe('value');
    expect(spy).toHaveBeenCalledWith('value');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it("moves app-secrets.json, the file earlier versions kept, into the vault on first open, and only then deletes it", async () => {
    const legacy = path.join(dir, 'app-secrets.json');
    fs.writeFileSync(legacy, JSON.stringify({ [APP_SECRET_NAMES.refreshToken]: lockedHex(token) }), { mode: 0o600 });
    const secrets = new AppSecrets(legacy, fakeEncryptor());
    expect(fs.existsSync(legacy)).toBe(false);
    expect(await secrets.get(APP_SECRET_NAMES.refreshToken)).toBe(token);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, namespaces: { app: { [APP_SECRET_NAMES.refreshToken]: lockedHex(token) } } });
    expect(await new AppSecrets(new SecretVault(file, fakeEncryptor())).get(APP_SECRET_NAMES.refreshToken)).toBe(token);
  });

  it('has an in-memory twin for tests', async () => {
    const secrets = new MemoryAppSecrets();
    await secrets.set('a', '1');
    expect(await secrets.get('a')).toBe('1');
    await secrets.delete('a');
    expect(await secrets.get('a')).toBeNull();
  });
});
