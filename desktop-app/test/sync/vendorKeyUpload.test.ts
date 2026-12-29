import crypto from 'crypto';
import { SEALING_ALGORITHM, type Sealed, sealingAad, vectorDbAad, vendorKeyAad } from '../../src/connectors/sealing';
import type { ApiReply } from '../../src/runner/api';
import { MemoryVault, vendorKeys } from '../../src/runner/secrets';
import { SyncError } from '../../src/sync/syncError';
import { VendorKeyUploader, type VendorKeyUploadItem } from '../../src/sync/vendorKeyUpload';

/*
 * Keys set on this Mac go up (UA-634): the sidecar names them, this Mac reads the vault, seals each
 * value under its row's own AAD with the cloud's key and posts it to the proxy's save route; the
 * value is never logged. A vendor's refusal is permanent until the key changes here; a cloud that
 * can't be asked is not.
 */
const P = 'cus_1';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 4096 });
const PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const SEALING_KEY = { keyId: 'kms-key-1', algorithm: SEALING_ALGORITHM, publicKey: PUBLIC_KEY };

/** The retrieval server's open: RSA-OAEP unwraps the AES key, AES-GCM opens the text under the row's AAD. */
function open(sealed: Sealed, aad: Buffer): string {
  const aesKey = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(sealed.wrappedKey, 'base64'));
  const data = Buffer.from(sealed.ciphertext, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, Buffer.from(sealed.iv, 'base64'));
  decipher.setAAD(aad);
  decipher.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
}

const item = (kind: VendorKeyUploadItem['kind'], vendor: string, namespace: VendorKeyUploadItem['namespace'], name: string, rest: Partial<VendorKeyUploadItem> = {}): VendorKeyUploadItem =>
  ({ kind, vendor, namespace, name, ...rest });

function harness(values: Record<string, string>, held?: jest.Mock<Promise<boolean>>) {
  const vault = new MemoryVault();
  for (const [key, value] of Object.entries(values)) vault.values.set(key, value);
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const replies: Record<string, ApiReply[]> = {};
  const log = jest.fn();
  const tokenRejected = jest.fn(async () => undefined);
  let sealingReply: ApiReply = { status: 200, body: SEALING_KEY };
  const accounts: string[] = [];
  const uploader = new VendorKeyUploader({
    client: {
      sealingKey: async (account) => {
        accounts.push(account);
        return sealingReply;
      },
      post: async (path, body, account) => {
        accounts.push(account);
        posts.push({ path, body: body as Record<string, unknown> });
        return replies[path]?.shift() ?? { status: 200, body: {} };
      },
    },
    keys: vendorKeys(vault),
    ...(held && { held }),
    tokenRejected,
    log,
    now: () => '2026-12-24T12:30:00.000Z',
  });
  return { uploader, posts, accounts, replies, log, tokenRejected, noSealingKey: () => { sealingReply = { status: 503, body: { code: 'KEY_SEALING_UNAVAILABLE' } }; } };
}

describe('the vendor keys sealed to the cloud (UA-634, keys up)', () => {
  it('seals each kind under its own AAD, posts it to its route with nothing else of the value, and says when it went', async () => {
    const h = harness({ 'llm:cus_1/openai': 'sk-openai-1', 'llm:cus_1/xai': 'xai-1', 'embedding:cus_1/voyage': 'pa-voyage', 'vectordb:cus_1/zilliz': 'zilliz-token', 'search:cus_1/tavily': 'tvly-1' });
    const outcome = await h.uploader.upload(P, [
      item('llm', 'OPENAI', 'llm', 'openai', { aiVendor: 'OPENAI' }),
      item('llm', 'xai', 'llm', 'xai', { aiVendor: 'xai' }),
      item('embedding', 'VOYAGE', 'embedding', 'voyage'),
      item('vectordb', 'Zilliz', 'vectordb', 'zilliz', { endpoint: 'https://z.example' }),
      item('search', 'WEB_SEARCH', 'search', 'tavily', { settings: { maxResults: '5' } }),
    ]);

    expect(outcome.failed).toEqual([]);
    expect(outcome.uploaded).toEqual([
      { kind: 'llm', vendor: 'OPENAI', uploadedAt: '2026-12-24T12:30:00.000Z' }, { kind: 'llm', vendor: 'xai', uploadedAt: '2026-12-24T12:30:00.000Z' },
      { kind: 'embedding', vendor: 'VOYAGE', uploadedAt: '2026-12-24T12:30:00.000Z' }, { kind: 'vectordb', vendor: 'Zilliz', uploadedAt: '2026-12-24T12:30:00.000Z' },
      { kind: 'search', vendor: 'WEB_SEARCH', uploadedAt: '2026-12-24T12:30:00.000Z' },
    ]);
    expect(h.posts.map((p) => p.path)).toEqual(['/api/v1/store-api-key', '/api/v1/store-api-key', '/api/v1/store-embedding-key', '/api/v1/store-vector-db-config', '/api/v1/tool-credentials']);
    const [openai, xai, voyage, zilliz, tavily] = h.posts.map((p) => p.body);
    expect(Object.keys(openai).sort()).toEqual(['aiVendor', 'sealed']);
    expect(openai.aiVendor).toBe('OPENAI');
    expect(open(openai.sealed as Sealed, vendorKeyAad(P, 'OPENAI'))).toBe('sk-openai-1');
    expect(open(xai.sealed as Sealed, vendorKeyAad(P, 'xai'))).toBe('xai-1');
    expect(voyage.vendor).toBe('VOYAGE');
    expect(open(voyage.sealed as Sealed, vendorKeyAad(P, 'VOYAGE'))).toBe('pa-voyage');
    expect(zilliz.vendor).toBe('Zilliz');
    expect(JSON.parse(open(zilliz.sealed as Sealed, vectorDbAad(P, 'Zilliz')))).toEqual({ endpoint: 'https://z.example', token: 'zilliz-token' });
    expect(tavily).toMatchObject({ toolType: 'WEB_SEARCH', authType: 'api_key', settings: { maxResults: '5' } });
    expect(JSON.parse(open(tavily.sealed as Sealed, sealingAad(P, 'WEB_SEARCH')))).toEqual({ api_key: 'tvly-1' });
    expect(() => open(openai.sealed as Sealed, vendorKeyAad(P, 'CLAUDE'))).toThrow();
    for (const sealed of [openai.sealed, xai.sealed, voyage.sealed, zilliz.sealed, tavily.sealed] as Sealed[]) expect(sealed).toMatchObject({ v: 1, keyId: 'kms-key-1' });
    const everything = JSON.stringify(h.posts) + JSON.stringify(h.log.mock.calls) + JSON.stringify(outcome);
    for (const value of ['sk-openai-1', 'xai-1', 'pa-voyage', 'zilliz-token', 'tvly-1']) expect(everything).not.toContain(value);
    expect(h.log).toHaveBeenCalledWith('vendor key sealed to the cloud', { kind: 'llm', vendor: 'OPENAI' });
  });

  it("a vendor's refusal is permanent, a cloud that couldn't ask the vendor or has no sealing key is not, a key the vault lacks is", async () => {
    const h = harness({ 'llm:cus_1/openai': 'sk-1', 'llm:cus_1/xai': 'xai-1', 'embedding:cus_1/voyage': 'pa-1' });
    h.replies['/api/v1/store-api-key'] = [
      { status: 200, body: { apiKeyStatus: { updateSuccessful: false, code: 'KEY_REJECTED' } } },
      { status: 200, body: { apiKeyStatus: { updateSuccessful: false, code: 'KEY_VALIDATION_UNAVAILABLE' } } },
    ];
    h.replies['/api/v1/store-embedding-key'] = [{ status: 503, body: { code: 'SERVICE_UNAVAILABLE' } }];
    const outcome = await h.uploader.upload(P, [
      item('llm', 'OPENAI', 'llm', 'openai', { aiVendor: 'OPENAI' }), item('llm', 'xai', 'llm', 'xai', { aiVendor: 'xai' }),
      item('embedding', 'VOYAGE', 'embedding', 'voyage'), item('vectordb', 'Zilliz', 'vectordb', 'zilliz', { endpoint: 'https://z' }),
    ]);
    expect(outcome.uploaded).toEqual([]);
    expect(outcome.failed).toEqual([
      { kind: 'llm', vendor: 'OPENAI', code: 'KEY_REJECTED', permanent: true },
      { kind: 'llm', vendor: 'xai', code: 'KEY_VALIDATION_UNAVAILABLE', permanent: false },
      { kind: 'embedding', vendor: 'VOYAGE', code: 'SERVICE_UNAVAILABLE', permanent: false },
      { kind: 'vectordb', vendor: 'Zilliz', code: 'KEY_NOT_HELD', permanent: true },
    ]);
    expect(h.posts).toHaveLength(3);

    const cold = harness({ 'llm:cus_1/openai': 'sk-1' });
    cold.noSealingKey();
    expect((await cold.uploader.upload(P, [item('llm', 'OPENAI', 'llm', 'openai')])).failed).toEqual([{ kind: 'llm', vendor: 'OPENAI', code: 'KEY_SEALING_KEY_UNAVAILABLE', permanent: false }]);
    expect(cold.posts).toEqual([]);
  });

  it('one that waits for a "Sync this Mac" is not sent and is tried again, also where the vault has none yet (UA-663)', async () => {
    const held = jest.fn(async (_partition: string, key: { vendor: string }) => key.vendor !== 'xai');
    const h = harness({ 'llm:cus_1/openai': 'sk-1', 'llm:cus_1/xai': 'xai-1' }, held as never);
    const outcome = await h.uploader.upload(P, [item('llm', 'OPENAI', 'llm', 'openai'), item('llm', 'CLAUDE', 'llm', 'anthropic'), item('llm', 'xai', 'llm', 'xai')]);
    expect(outcome.failed).toEqual([{ kind: 'llm', vendor: 'OPENAI', code: 'ATTACH_RUNNING', permanent: false }, { kind: 'llm', vendor: 'CLAUDE', code: 'ATTACH_RUNNING', permanent: false }]);
    expect([outcome.uploaded.map((each) => each.vendor), h.posts.length]).toEqual([['xai'], 1]);
    expect(held).toHaveBeenCalledWith(P, { namespace: 'llm', vendor: 'openai' });
  });

  it('seals again once when the cloud changed its sealing key, and a refused token stops the upload', async () => {
    const h = harness({ 'llm:cus_1/openai': 'sk-1', 'llm:cus_1/xai': 'xai-1' });
    h.replies['/api/v1/store-api-key'] = [{ status: 409, body: { code: 'KEY_SEALING_KEY_CHANGED' } }, { status: 200, body: { apiKeyStatus: { updateSuccessful: true } } }, { status: 401, body: null }];
    await expect(h.uploader.upload(P, [item('llm', 'OPENAI', 'llm', 'openai'), item('llm', 'xai', 'llm', 'xai')])).rejects.toBeInstanceOf(SyncError);
    expect(h.posts.map((p) => p.path)).toEqual(['/api/v1/store-api-key', '/api/v1/store-api-key', '/api/v1/store-api-key']);
    expect(h.tokenRejected.mock.calls).toEqual([[P]]);
    expect(new Set(h.accounts)).toEqual(new Set([P]));
  });
});
