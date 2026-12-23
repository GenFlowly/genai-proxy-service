import fs from 'fs';
import os from 'os';
import path from 'path';
import { HistoryIndex } from '../../src/agent-data/historyIndex';
import { MemoryAppSecrets, APP_SECRET_NAMES } from '../../src/main/appSecrets';
import type { TokenSet } from '../../src/main/auth0';
import { EMPTY_IDENTITY_RECORD, IdentityDeps, IdentityRecord, IdentityService } from '../../src/main/identity';
import { JsonFile } from '../../src/runner/jsonFile';
import { Encryptor, keychainOnly, SECRETS_FILE, SecretVault } from '../../src/runner/secrets';
import { ChunkIndex } from '../../src/search/chunks';
import { BuildStore } from '../../src/store/buildStore';
import { idToken } from '../idToken';
import { plant, scan } from '../helpers/secretScan';

/*
 * Security probes of what the app keeps on disk (UA-465, probe 5): the databases and the two JSON
 * files are the person's alone, the vault holds ciphertext only, and identity.json never a token.
 */

const mode = (file: string) => fs.statSync(file).mode & 0o777;

/** A stand-in for safeStorage: reversible, so the test can tell ciphertext from plaintext, but never the plaintext itself. */
function fakeEncryptor(): Encryptor {
  const flip = (text: string) => Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a);
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (plain) => Buffer.concat([Buffer.from('v10'), flip(plain)]),
    decryptStringAsync: async (locked) => ({ shouldReEncrypt: false, result: Buffer.from(flip(locked.subarray(3).toString('utf8'))).toString('utf8') }),
  };
}

describe('files on disk are the person\'s alone (probe 5)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-probe-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('the Build store, the history index and the chunk index: index.sqlite and its WAL files are 0600, whichever opens the file first', () => {
    const store = new BuildStore(path.join(dir, 'a', 'index.sqlite'));
    store.createProject('local', 'touch the wal');
    for (const suffix of ['', '-wal', '-shm']) expect(mode(`${store.file}${suffix}`)).toBe(0o600);
    store.close();

    const history = new HistoryIndex(path.join(dir, 'b', 'index.sqlite'));
    history.recordFile({ vendor: 'claude-code', sourcePath: '/p/x.jsonl', size: 1, mtimeMs: 1, sha256: null, copiedTo: null, conversationId: null, kind: 'conversations' });
    for (const suffix of ['', '-wal', '-shm']) expect(mode(`${history.file}${suffix}`)).toBe(0o600);
    history.close();

    const chunks = new ChunkIndex(path.join(dir, 'c', 'index.sqlite'));
    for (const suffix of ['', '-wal', '-shm']) expect(mode(`${chunks.file}${suffix}`)).toBe(0o600);
    chunks.close();

    // The three share one file in the app; a later holder keeps the mode a looser umask would have left.
    const shared = path.join(dir, 'd', 'index.sqlite');
    fs.mkdirSync(path.dirname(shared));
    fs.writeFileSync(shared, '', { mode: 0o644 });
    const second = new BuildStore(shared);
    expect(mode(shared)).toBe(0o600);
    second.close();
  });

  it('secrets.json and identity.json are written 0600, through their temporary file too', () => {
    const identity = new JsonFile<IdentityRecord>(path.join(dir, 'identity.json'), () => EMPTY_IDENTITY_RECORD);
    identity.write({ ...EMPTY_IDENTITY_RECORD, user: { id: 'cus_1', name: 'Ada' } });
    expect(mode(path.join(dir, 'identity.json'))).toBe(0o600);
    expect(fs.existsSync(path.join(dir, 'identity.json.tmp'))).toBe(false);
    const vault = new SecretVault(path.join(dir, SECRETS_FILE), fakeEncryptor());
    return vault.set('app', 'auth0.refreshToken', 'x').then(() => {
      expect(mode(path.join(dir, SECRETS_FILE))).toBe(0o600);
    });
  });

  it('the vault holds ciphertext only: a planted secret is never in secrets.json in the clear, and only names are listable', async () => {
    const decoys = plant('vault');
    const vault = new SecretVault(path.join(dir, SECRETS_FILE), fakeEncryptor());
    await vault.set('mcp', 'lms_1/GITHUB_TOKEN', decoys.token);
    await vault.set('mcp', 'lms_1/API_KEY', decoys.key);
    await vault.set('app', APP_SECRET_NAMES.refreshToken, decoys.password);
    const file = path.join(dir, SECRETS_FILE);
    expect(scan(decoys, { files: [file] })).toEqual([]);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; namespaces: Record<string, Record<string, string>> };
    expect(parsed.version).toBe(1);
    expect(Object.keys(parsed.namespaces.mcp).sort()).toEqual(['lms_1/API_KEY', 'lms_1/GITHUB_TOKEN']);
    for (const locked of [...Object.values(parsed.namespaces.mcp), ...Object.values(parsed.namespaces.app)]) {
      expect(Buffer.from(locked, 'base64').subarray(0, 3).toString()).toBe('v10');
    }
    expect(vault.names('mcp').sort()).toEqual(['lms_1/API_KEY', 'lms_1/GITHUB_TOKEN']);
    expect(await vault.get('mcp', 'lms_1/GITHUB_TOKEN')).toBe(decoys.token);
    // With the mock keychain of a test run nothing is locked at all, so no plaintext could ever land under a public key.
    const mocked = new SecretVault(path.join(dir, 'mock', SECRETS_FILE), keychainOnly(fakeEncryptor(), true));
    await expect(mocked.set('app', 'x', decoys.token)).rejects.toThrow(/can't lock/);
    expect(fs.existsSync(path.join(dir, 'mock', SECRETS_FILE))).toBe(false);
  });

  it('identity.json carries the display fields and never a token; the log and the announced identity carry none either', async () => {
    const decoys = plant('tokens');
    const file = new JsonFile<IdentityRecord>(path.join(dir, 'identity.json'), () => EMPTY_IDENTITY_RECORD);
    const secrets = new MemoryAppSecrets();
    const claims = { sub: 'auth0|u1', name: 'Ada', email: 'ada@example.test', picture: 'https://img.example.test/a.png' };
    const set: TokenSet = { accessToken: decoys.token, expiresAt: Date.now() + 3_600_000, refreshToken: decoys.key, idToken: idToken({ ...claims, nonce: decoys.password }) };
    const log = jest.fn();
    const deps: IdentityDeps = {
      auth0: {
        beginSignIn: () => ({ authorizeUrl: 'https://auth.example.test/authorize?state=st', state: 'st' }),
        exchange: async () => set,
        refresh: async () => set,
        revoke: async () => undefined,
        cancelSignIn: () => undefined,
      },
      secrets,
      record: file,
      redirectUri: 'http://127.0.0.1:47103/callback',
      browser: async () => ({ code: 'the-code', state: 'st' }),
      onboard: async () => ({ status: 200, body: { customerId: 'cus_1', customerName: 'Ada' } }),
      log,
    };
    const service = new IdentityService(deps);
    await service.start();
    await service.signIn();
    expect(service.state).toEqual({ mode: 'signedIn', user: { id: 'cus_1', name: 'Ada', email: claims.email, picture: claims.picture } });
    const recordText = fs.readFileSync(path.join(dir, 'identity.json'), 'utf8');
    expect(JSON.parse(recordText)).toEqual({ version: 1, user: { id: 'cus_1', name: 'Ada', email: claims.email, picture: claims.picture }, detached: false, signedInAt: expect.any(String) });
    expect(scan(decoys, {
      files: [path.join(dir, 'identity.json')],
      captures: { 'identity log': JSON.stringify(log.mock.calls), 'announced identity': JSON.stringify(service.state), 'claims for onboard': JSON.stringify(service.claims()) },
    })).toEqual([]);
    // The refresh token lives in the vault's app namespace and nowhere else on disk.
    expect(secrets.values.get(APP_SECRET_NAMES.refreshToken)).toBe(decoys.key);
    expect(fs.readdirSync(dir)).toEqual(['identity.json']);
    service.stop();
  });
});
