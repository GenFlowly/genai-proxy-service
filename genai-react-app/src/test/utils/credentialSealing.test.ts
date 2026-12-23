import { webcrypto } from 'crypto'
import vector from '../fixtures/sealing-v1-aes-vector.json'
import { aesGcmEncrypt, fromBase64, sealCredentials, sealingAad, SEALING_ALGORITHM, toBase64 } from '../../utils/credentialSealing'

// jsdom has no WebCrypto; Node's is the same API
if (!globalThis.crypto?.subtle) {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
}

const subtle = (): SubtleCrypto => globalThis.crypto.subtle

/** A sealing key pair made here, so no private key is ever checked in. */
async function keyPair() {
    const pair = await subtle().generateKey(
        { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['encrypt', 'decrypt']
    )
    const spki = new Uint8Array(await subtle().exportKey('spki', pair.publicKey))
    return {
        privateKey: pair.privateKey,
        sealingKey: { keyId: 'test-key-1', algorithm: SEALING_ALGORITHM, publicKey: toBase64(spki) },
    }
}

/** What the retrieval server does: unwrap the AES key, then open the ciphertext under the AAD. */
async function open(sealed: { wrappedKey: string; iv: string; ciphertext: string }, privateKey: CryptoKey, aad: Uint8Array) {
    const rawKey = await subtle().decrypt({ name: 'RSA-OAEP' }, privateKey, fromBase64(sealed.wrappedKey))
    const key = await subtle().importKey('raw', rawKey, 'AES-GCM', false, ['decrypt'])
    const plaintext = await subtle().decrypt(
        { name: 'AES-GCM', iv: fromBase64(sealed.iv), additionalData: aad, tagLength: 128 },
        key,
        fromBase64(sealed.ciphertext)
    )
    return JSON.parse(new TextDecoder().decode(plaintext))
}

describe('credentialSealing', () => {
    test('the AAD names the version, the account and the tool, one per line', () => {
        expect(new TextDecoder().decode(sealingAad(vector.customerId, vector.toolType))).toBe(vector.aad)
    })

    test('AES-GCM with the shared vector gives the expected bytes, the tag at the end', async () => {
        const ciphertext = await aesGcmEncrypt(
            fromBase64(vector.aesKey),
            fromBase64(vector.iv),
            new TextEncoder().encode(vector.plaintext),
            sealingAad(vector.customerId, vector.toolType)
        )

        expect(toBase64(ciphertext)).toBe(vector.ciphertext)
        expect(ciphertext).toHaveLength(new TextEncoder().encode(vector.plaintext).length + 16)
    })

    test('the plaintext is the JSON of the credential map', () => {
        expect(JSON.stringify(JSON.parse(vector.plaintext))).toBe(vector.plaintext)
    })

    test('a sealed map opens with the private key under the same account and tool', async () => {
        const { privateKey, sealingKey } = await keyPair()
        const credentials = { token: 'test-token-not-real-123' }

        const sealed = await sealCredentials(credentials, 'CU_TEST_0001', 'LINEAR', sealingKey)

        expect(sealed.v).toBe(1)
        expect(sealed.keyId).toBe('test-key-1')
        expect(fromBase64(sealed.iv)).toHaveLength(12)
        expect(JSON.stringify(sealed)).not.toContain('test-token-not-real-123')
        await expect(open(sealed, privateKey, sealingAad('CU_TEST_0001', 'LINEAR'))).resolves.toEqual(credentials)
    })

    test('a sealed map does not open under another account or another tool', async () => {
        const { privateKey, sealingKey } = await keyPair()

        const sealed = await sealCredentials({ token: 'test-token-not-real-123' }, 'CU_TEST_0001', 'LINEAR', sealingKey)

        await expect(open(sealed, privateKey, sealingAad('CU_TEST_0002', 'LINEAR'))).rejects.toThrow()
        await expect(open(sealed, privateKey, sealingAad('CU_TEST_0001', 'GITHUB'))).rejects.toThrow()
    })

    test('each seal has its own key and IV', async () => {
        const { sealingKey } = await keyPair()

        const first = await sealCredentials({ token: 'same' }, 'CU_TEST_0001', 'LINEAR', sealingKey)
        const second = await sealCredentials({ token: 'same' }, 'CU_TEST_0001', 'LINEAR', sealingKey)

        expect(second.iv).not.toBe(first.iv)
        expect(second.wrappedKey).not.toBe(first.wrappedKey)
        expect(second.ciphertext).not.toBe(first.ciphertext)
    })

    test('refuses to seal for an algorithm it does not know', async () => {
        const { sealingKey } = await keyPair()

        await expect(sealCredentials({ token: 'x' }, 'CU_TEST_0001', 'LINEAR', { ...sealingKey, algorithm: 'RSAES_OAEP_SHA_1' }))
            .rejects.toThrow('RSAES_OAEP_SHA_1')
    })
})
