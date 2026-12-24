import crypto from 'crypto';
import vector from './fixtures/sealing-v1-aes-vector.json';
import { encryptSealed, isSealingKey, seal, SEALING_ALGORITHM, sealingAad } from '../../src/connectors/sealing';

/** The retrieval server's open (contract v1): RSA-OAEP-SHA-256 unwraps the AES key, AES-GCM opens the map with the account and tool as AAD. */
function open(sealed: ReturnType<typeof seal>, privateKey: crypto.KeyObject, customerId: string, toolType: string): string {
  const aesKey = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(sealed.wrappedKey, 'base64'));
  const data = Buffer.from(sealed.ciphertext, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, Buffer.from(sealed.iv, 'base64'));
  decipher.setAAD(sealingAad(customerId, toolType));
  decipher.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
}

describe('the sealed key (contract v1)', () => {
  it("matches the shared vector's AES-256-GCM part byte for byte: the AAD, the ciphertext with its tag at the end", () => {
    expect(sealingAad(vector.customerId, vector.toolType).toString('utf8')).toBe(vector.aad);
    const ciphertext = encryptSealed(vector.plaintext, Buffer.from(vector.aesKey, 'base64'), Buffer.from(vector.iv, 'base64'), Buffer.from(vector.aad, 'utf8'));
    expect(ciphertext.toString('base64')).toBe(vector.ciphertext);
    expect(Buffer.from(vector.iv, 'base64')).toHaveLength(12);
  });

  it('wraps a fresh key with RSA-OAEP SHA-256, and only the private key opens it, for that account and tool alone', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const key = { keyId: 'arn:aws:kms:test:key/1', algorithm: SEALING_ALGORITHM, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
    expect(isSealingKey(key)).toBe(true);
    const sealed = seal({ token: 'test-token-not-real-123' }, key, vector.customerId, vector.toolType);
    expect(sealed).toEqual({ v: 1, keyId: key.keyId, wrappedKey: expect.any(String), iv: expect.any(String), ciphertext: expect.any(String) });
    expect(Buffer.from(sealed.iv, 'base64')).toHaveLength(12);
    for (const part of [sealed.wrappedKey, sealed.iv, sealed.ciphertext]) expect(part).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(JSON.stringify(sealed)).not.toContain('test-token-not-real-123');
    expect(open(sealed, privateKey, vector.customerId, vector.toolType)).toBe('{"token":"test-token-not-real-123"}');
    expect(() => open(sealed, privateKey, 'CU_OTHER', vector.toolType)).toThrow();
    expect(() => open(sealed, privateKey, vector.customerId, 'GITHUB')).toThrow();
    // Each seal uses a key and an iv of its own.
    const again = seal({ token: 'test-token-not-real-123' }, key, vector.customerId, vector.toolType);
    expect(again.iv).not.toBe(sealed.iv);
    expect(again.ciphertext).not.toBe(sealed.ciphertext);
  });

  it('seals with the given randomness the same as the vector, so the AES part is the contract', () => {
    const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const key = { keyId: 'k', algorithm: SEALING_ALGORITHM, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
    const fixed = [Buffer.from(vector.aesKey, 'base64'), Buffer.from(vector.iv, 'base64')];
    const sealed = seal(JSON.parse(vector.plaintext), key, vector.customerId, vector.toolType, () => fixed.shift()!);
    expect(sealed.ciphertext).toBe(vector.ciphertext);
    expect(sealed.iv).toBe(vector.iv);
  });

  it('takes only a key the cloud describes as RSAES_OAEP_SHA_256', () => {
    expect(isSealingKey({ keyId: 'k', algorithm: 'RSAES_OAEP_SHA_1', publicKey: 'x' })).toBe(false);
    expect(isSealingKey({ keyId: '', algorithm: SEALING_ALGORITHM, publicKey: 'x' })).toBe(false);
    expect(isSealingKey({ local: true })).toBe(false);
    expect(isSealingKey(null)).toBe(false);
  });
});
