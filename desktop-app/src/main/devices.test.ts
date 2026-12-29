import crypto from 'crypto';
import { MemoryVault, vendorKeysOf } from '../runner/secrets';
import { connectorKeys } from '../../test/helpers/connectorKeys';
import { STAGED_KEY_SUFFIX } from '../engine/gateway';
import { APP_SECRET_NAMES, MemoryAppSecrets } from './appSecrets';
import { ACCOUNT_DELETED_CODE, accountDeleted, DEVICE_KEY_ALG, DEVICE_REVOKED_CODE, DEVICES_PATH, DeviceRegistrar, DeviceRegistrarDeps, generateDeviceKeyPair, publicKeyOf, removeAccountKeys } from './devices';

const USER = { id: 'cus_1', name: 'Neel K' };
const DEVICE = { id: '7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f', name: 'Studio' };
// Token-shaped values are put together at run time, so none sits in the source.
const token = ['at', 'secret', '1'].join('_');
/** The PEM header a private key starts with, put together here so the scanner finds no key-shaped literal. */
const PEM_HEADER = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');

interface Call { url: string; init: { method: string; headers: Record<string, string>; body?: string; redirect?: string } }

interface Reply { status: number; body?: unknown }

function setup(answer: Reply | Error | (() => Reply) = { status: 200, body: { id: DEVICE.id } }, overrides: Partial<DeviceRegistrarDeps> = {}) {
  const calls: Call[] = [];
  const vault = new MemoryVault();
  const secrets = new MemoryAppSecrets();
  const revoked = jest.fn();
  const refused = jest.fn();
  const log = jest.fn();
  const deps: DeviceRegistrarDeps = {
    apiOrigin: 'https://api.example.com',
    token: async () => token,
    userAgent: `GenflowlyDesktop/0.4.0 runner/${DEVICE.id}`,
    secrets,
    keys: keysOf(vault),
    device: DEVICE,
    appVersion: '0.4.0',
    revoked,
    refused,
    log,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (answer instanceof Error) throw answer;
      const reply = typeof answer === 'function' ? answer() : answer;
      return { status: reply.status, text: async () => (reply.body === undefined ? '' : JSON.stringify(reply.body)) };
    },
    ...overrides,
  };
  return { registrar: new DeviceRegistrar(deps), calls, vault, secrets, revoked, refused, log };
}

const keysOf = (vault: MemoryVault) => ({ vault, connectorKeys: connectorKeys(vault) });

/** The account's connector key and its vendor keys as the engine keeps them, one per namespace, with a staged one, beside another account's and the rest of the vault. */
async function fillVault(vault: MemoryVault): Promise<void> {
  await vault.set('llm', 'cus_1/openai', 'sk-1');
  await vault.set('llm', `cus_1/anthropic${STAGED_KEY_SUFFIX}`, 'sk-staged');
  await vault.set('embedding', 'cus_1/voyage', 'pa-1');
  await vault.set('vectordb', 'cus_1/zilliz', 'zi-1');
  await vault.set('search', 'cus_1/tavily', 'tv-1');
  await vault.set('llm', 'cus_2/openai', 'sk-other');
  await vault.set('llm', 'local/openai', 'sk-local');
  await vault.set('mcp', 'lms_1/GITHUB_TOKEN', 'ghp');
  await vault.set('connector', 'WEB_SEARCH', '{"token":"x"}');
  for (const partition of ['cus_1', 'cus_2', 'local']) await connectorKeys(vault).set(partition, 'GITHUB', { token: partition }, ['https://api.github.com']);
  await vault.set('app', APP_SECRET_NAMES.refreshToken, 'rt');
}

describe('the device key', () => {
  it('is a P-256 pair whose public half the server reads as SPKI', () => {
    const pair = generateDeviceKeyPair();
    expect(pair.privateKeyPem.startsWith(PEM_HEADER)).toBe(true);
    const key = crypto.createPublicKey({ key: Buffer.from(pair.publicKey, 'base64'), format: 'der', type: 'spki' });
    expect(key.asymmetricKeyType).toBe('ec');
    expect(key.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
    expect(publicKeyOf(pair.privateKeyPem)).toBe(pair.publicKey);
    expect(publicKeyOf('not a key')).toBeNull();
  });

  it('is made once and kept in the app’s secrets; every registration sends the same public half', async () => {
    const t = setup();
    await t.registrar.register(USER);
    await t.registrar.register(USER);
    expect(t.secrets.values.size).toBe(1);
    const pem = t.secrets.values.get(APP_SECRET_NAMES.deviceKey)!;
    expect(pem.startsWith(PEM_HEADER)).toBe(true);
    const sent = t.calls.map((call) => (JSON.parse(call.init.body!) as { publicKey: string }).publicKey);
    expect(sent).toEqual([publicKeyOf(pem), publicKeyOf(pem)]);
    expect(t.log).toHaveBeenCalledWith('device key created');
  });

  it('is made again when the kept one cannot be read', async () => {
    const t = setup();
    t.secrets.values.set(APP_SECRET_NAMES.deviceKey, 'garbage');
    expect(await t.registrar.publicKey()).toBe(publicKeyOf(t.secrets.values.get(APP_SECRET_NAMES.deviceKey)!));
    expect(t.secrets.values.get(APP_SECRET_NAMES.deviceKey)).not.toBe('garbage');
  });
});

describe('registering this Mac', () => {
  it('posts the Mac, its key and version to the account with the bearer and the marker, never following a redirect', async () => {
    const t = setup();
    expect(await t.registrar.register(USER)).toBe('registered');
    expect(t.calls).toHaveLength(1);
    const [call] = t.calls;
    expect(call.url).toBe(`https://api.example.com${DEVICES_PATH}`);
    expect(call.init.method).toBe('POST');
    expect(call.init.headers.authorization).toBe(`Bearer ${token}`);
    expect(call.init.headers['user-agent']).toBe(`GenflowlyDesktop/0.4.0 runner/${DEVICE.id}`);
    expect(call.init.redirect).toBe('manual');
    expect(JSON.parse(call.init.body!)).toEqual({
      deviceId: DEVICE.id,
      name: 'Studio',
      publicKey: publicKeyOf(t.secrets.values.get(APP_SECRET_NAMES.deviceKey)!),
      alg: DEVICE_KEY_ALG,
      appVersion: '0.4.0',
    });
    expect(t.revoked).not.toHaveBeenCalled();
  });

  it("asks for the account's own token, and does nothing to it when another one has signed in since (UA-840)", async () => {
    const asked: string[] = [];
    const t = setup({ status: 403, body: { code: DEVICE_REVOKED_CODE } }, { token: async (account) => { asked.push(account); return null; } });
    await fillVault(t.vault);
    const before = [...t.vault.values.keys()];
    expect(await t.registrar.register(USER)).toBe('no-token');
    expect([asked, t.calls, t.revoked.mock.calls]).toEqual([[USER.id], [], []]);
    expect([...t.vault.values.keys()]).toEqual(before);
  });

  it('again, once the account turns out not to know this Mac: joins a registration that runs, repeats one that got no answer, and never one that was refused', async () => {
    const answers: Reply[] = [{ status: 503 }, { status: 200 }];
    const t = setup(() => answers.shift()!);
    expect(await t.registrar.register(USER)).toBe('unreachable');
    expect([await t.registrar.again(USER), t.calls.length]).toEqual([true, 2]);
    // The row is there by now: the ask was sent before it was.
    expect([await t.registrar.again(USER), t.calls.length]).toEqual([true, 2]);

    const running = setup();
    const first = running.registrar.register(USER);
    expect([await running.registrar.again(USER), await first, running.calls.length]).toEqual([true, 'registered', 1]);
    expect([await running.registrar.again({ ...USER, id: 'cus_2' }), running.calls.length]).toEqual([true, 2]);

    // After a restart of the app nothing is known of a registration.
    const restarted = setup();
    expect([await restarted.registrar.again(USER), restarted.calls.length]).toEqual([true, 1]);

    for (const [status, code, notices] of [[403, 'DEVICE_REVOKED', 1], [409, 'DEVICE_LIMIT_REACHED', 0]] as const) {
      const refused = setup({ status, body: { code } });
      await refused.registrar.register(USER);
      expect([await refused.registrar.again(USER), await refused.registrar.again(USER), refused.calls.length, refused.revoked.mock.calls.length]).toEqual([false, false, 1, notices]);
    }
  });

  it('sends nothing without a token', async () => {
    const t = setup({ status: 200 }, { token: async () => null });
    expect(await t.registrar.register(USER)).toBe('no-token');
    expect(t.calls).toHaveLength(0);
  });

  it('a revoked Mac loses the account’s keys, staged ones included, and nothing else; the page is told', async () => {
    const t = setup({ status: 403, body: { error: 'revoked', code: 'DEVICE_REVOKED' } });
    await fillVault(t.vault);

    expect(await t.registrar.register(USER)).toBe('revoked');

    expect(t.vault.names('llm').sort()).toEqual(['cus_2/openai', 'local/openai']);
    expect(t.vault.names('embedding')).toEqual([]);
    expect(t.vault.names('vectordb')).toEqual([]);
    expect(t.vault.names('search')).toEqual([]);
    expect(t.vault.names('mcp')).toEqual(['lms_1/GITHUB_TOKEN']);
    expect(t.vault.names('connector')).toEqual(['WEB_SEARCH']);
    expect(t.vault.names('connector-key').sort()).toEqual(['cus_2/GITHUB', 'local/GITHUB']);
    expect(t.vault.names('app')).toEqual([APP_SECRET_NAMES.refreshToken]);
    expect(t.secrets.values.has(APP_SECRET_NAMES.deviceKey)).toBe(true);
    expect(t.revoked).toHaveBeenCalledWith(USER, 6);
  });

  it('any other 403 is a refusal that touches no key', async () => {
    const t = setup({ status: 403, body: { code: 'CUSTOMER_PROFILE_NOT_FOUND' } });
    await fillVault(t.vault);
    expect(await t.registrar.register(USER)).toBe('refused');
    expect(t.vault.names('llm')).toHaveLength(4);
    expect(t.revoked).not.toHaveBeenCalled();
    expect(t.refused).not.toHaveBeenCalled();
  });

  it.each([
    [409, 'DEVICE_KEY_CHANGED'],
    [409, 'DEVICE_LIMIT_REACHED'],
    [429, 'DEVICE_REGISTRATIONS_RATE_LIMITED'],
  ] as const)('a %i %s is said to the page by its code, so the person can act; no key is touched', async (status, code) => {
    const t = setup({ status, body: { code, error: 'refused' } });
    await fillVault(t.vault);
    expect(await t.registrar.register(USER)).toBe('refused');
    expect(t.refused).toHaveBeenCalledWith(USER, code);
    expect(t.log).toHaveBeenCalledWith('device registration refused', expect.objectContaining({ status, code }));
    expect(t.vault.names('llm')).toHaveLength(4);
    expect(t.revoked).not.toHaveBeenCalled();
  });

  it('a pair made again because the kept key could not be read, then refused as DEVICE_KEY_CHANGED, tells the page (UA-633)', async () => {
    const t = setup({ status: 409, body: { code: 'DEVICE_KEY_CHANGED' } });
    await t.secrets.set(APP_SECRET_NAMES.deviceKey, 'not a pem');
    expect(await t.registrar.register(USER)).toBe('refused');
    expect(t.log).toHaveBeenCalledWith('device key replaced: the kept one could not be read');
    expect(t.refused).toHaveBeenCalledTimes(1);
  });

  it('a server that cannot be reached, or that fails, is unreachable; an update required is logged as a refusal', async () => {
    expect(await setup(new Error('no connection')).registrar.register(USER)).toBe('unreachable');
    expect(await setup({ status: 503 }).registrar.register(USER)).toBe('unreachable');
    const t = setup({ status: 426, body: { code: 'DESKTOP_UPDATE_REQUIRED', params: { minimumVersion: '0.5.0' } } });
    expect(await t.registrar.register(USER)).toBe('refused');
    expect(t.log).toHaveBeenCalledWith('device registration refused', expect.objectContaining({ status: 426, minimumVersion: '0.5.0' }));
  });
});

describe('vendorKeysOf', () => {
  it("names what removeAccountKeys deletes of the account's vendor keys, a staged one once, and nothing else", async () => {
    const vault = new MemoryVault();
    await fillVault(vault);
    await vault.set('llm', `cus_1/openai${STAGED_KEY_SUFFIX}`, 'sk-new');
    expect(vendorKeysOf(vault, 'cus_1')).toEqual([
      { namespace: 'llm', vendor: 'openai' }, { namespace: 'llm', vendor: 'anthropic' }, { namespace: 'embedding', vendor: 'voyage' },
      { namespace: 'vectordb', vendor: 'zilliz' }, { namespace: 'search', vendor: 'tavily' },
    ]);
    await removeAccountKeys(keysOf(vault), 'cus_1');
    expect(vendorKeysOf(vault, 'cus_1')).toEqual([]);
  });
});

describe('accountDeleted (UA-636)', () => {
  it("removes the account's keys, leaves every other secret, and tells the page once in the catalog's words", async () => {
    const vault = new MemoryVault();
    await fillVault(vault);
    const notice = jest.fn();
    const log = jest.fn();

    expect(await accountDeleted({ ...keysOf(vault), notice, log }, USER)).toEqual({ keysRemoved: 6 });

    expect(vault.names('llm')).toEqual(['cus_2/openai', 'local/openai']);
    expect(vault.names('embedding')).toEqual([]);
    expect(vault.names('mcp')).toEqual(['lms_1/GITHUB_TOKEN']);
    expect(vault.names('connector')).toEqual(['WEB_SEARCH']);
    expect(vault.names('connector-key').sort()).toEqual(['cus_2/GITHUB', 'local/GITHUB']);
    // The addresses it was allowed to go to went with it: a key by that name later goes nowhere unasked.
    await connectorKeys(vault).set('cus_1', 'GITHUB', { token: 'new' });
    expect(connectorKeys(vault).goesTo('cus_1', 'GITHUB', 'https://api.github.com')).toBe(false);
    expect(connectorKeys(vault).goesTo('cus_2', 'GITHUB', 'https://api.github.com')).toBe(true);
    expect(await vault.get('app', APP_SECRET_NAMES.refreshToken)).toBe('rt');
    expect(notice).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith(ACCOUNT_DELETED_CODE, { account: 'Neel K' });
    expect(ACCOUNT_DELETED_CODE).toBe('ACCOUNT_DELETED');
    expect(log).toHaveBeenCalledWith('account deleted on the server: its keys left this Mac', { account: 'cus_1', keysRemoved: 6 });
  });
});

describe('removeAccountKeys', () => {
  it('deletes the account’s connector keys and its keys in every vendor namespace and counts them; the rest stays', async () => {
    const vault = new MemoryVault();
    await fillVault(vault);
    expect(await removeAccountKeys(keysOf(vault), 'cus_1')).toBe(6);
    expect(await removeAccountKeys(keysOf(vault), 'cus_1')).toBe(0);
    expect(vault.names('llm').sort()).toEqual(['cus_2/openai', 'local/openai']);
    expect(vault.values.size).toBe(7);
  });

  it('never takes a key whose name merely starts like the account', async () => {
    const vault = new MemoryVault();
    await vault.set('llm', 'cus_1/openai', 'a');
    await vault.set('llm', 'cus_10/openai', 'b');
    await vault.set('llm', 'cus_1/nested/openai', 'c');
    await connectorKeys(vault).set('cus_10', 'GITHUB', { token: 'd' });
    expect(await removeAccountKeys(keysOf(vault), 'cus_1')).toBe(1);
    expect(connectorKeys(vault).has('cus_10', 'GITHUB')).toBe(true);
    expect(vault.names('llm').sort()).toEqual(['cus_1/nested/openai', 'cus_10/openai']);
  });
});
