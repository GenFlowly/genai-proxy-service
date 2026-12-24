import { webcrypto } from 'crypto'
import { endpoints } from '../../config/endpoints'
import { storeCustomerVendorApiKey } from '../../services/storeCustomerVendorApiKeysService'
import { storeCustomerVectorDBConfig } from '../../services/storeCustomerVectorDBConfigService'
import { EmbeddingVendor, storeEmbeddingKey } from '../../services/embeddingKeysService'
import { forgetSealingKey } from '../../services/keySealing'
import { fromBase64, SEALING_ALGORITHM, toBase64, vectorDbAad, vendorKeyAad } from '../../utils/credentialSealing'
import * as apiUtils from '../../utils/apiUtils'

// jsdom has no WebCrypto; Node's is the same API
if (!globalThis.crypto?.subtle) {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
}

jest.mock('../../utils/apiUtils', () => ({ fetchWithRetry: jest.fn() }))
jest.mock('../../queryClient', () => ({ queryClient: { invalidateQueries: jest.fn() } }))

const fetchMock = apiUtils.fetchWithRetry as jest.Mock
const token = 'tok'
const SECRET = 'sk-not-a-real-key-0123456789'

const ok = (body: unknown) => fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => body })

async function keyPair() {
    const subtle = globalThis.crypto.subtle
    const pair = await subtle.generateKey(
        { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['encrypt', 'decrypt']
    )
    const spki = new Uint8Array(await subtle.exportKey('spki', pair.publicKey))
    return { privateKey: pair.privateKey, sealingKey: { keyId: 'key-7', algorithm: SEALING_ALGORITHM, publicKey: toBase64(spki) } }
}

/** What the retrieval server does: unwrap the AES key, then open the ciphertext under the row's AAD. */
async function open(sealed: { wrappedKey: string; iv: string; ciphertext: string }, privateKey: CryptoKey, aad: Uint8Array): Promise<string> {
    const subtle = globalThis.crypto.subtle
    const rawKey = await subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, fromBase64(sealed.wrappedKey))
    const key = await subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt'])
    const plaintext = await subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(sealed.iv), additionalData: aad }, key, fromBase64(sealed.ciphertext))
    return new TextDecoder().decode(plaintext)
}

const postedTo = (url: string) => {
    const call = fetchMock.mock.calls.find(([u, options]) => u === url && options.method === 'POST')
    return JSON.parse(call[1].body)
}

describe('LLM, embedding and vector DB saves seal the value for the account (UA-635)', () => {
    beforeEach(() => {
        fetchMock.mockReset()
        forgetSealingKey()
        localStorage.setItem('customerId', 'cust-1')
    })

    afterEach(() => localStorage.removeItem('customerId'))

    test('an LLM key goes out sealed under the account and vendor, never in plain text', async () => {
        const { privateKey, sealingKey } = await keyPair()
        ok(sealingKey)
        ok({ apiKeyStatus: { aiVendor: 'CLAUDE', updateSuccessful: true } })

        await storeCustomerVendorApiKey(token, { aiVendor: 'CLAUDE', apiKey: SECRET })

        expect(fetchMock).toHaveBeenNthCalledWith(1, endpoints.toolCredentialSealingKey, expect.objectContaining({ method: 'GET' }))
        const body = postedTo(endpoints.storeCustomerVendorApiKey)
        expect(Object.keys(body).sort()).toEqual(['aiVendor', 'sealed'])
        expect(body.sealed).toEqual({ v: 1, keyId: 'key-7', wrappedKey: expect.any(String), iv: expect.any(String), ciphertext: expect.any(String) })
        expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(SECRET)
        await expect(open(body.sealed, privateKey, vendorKeyAad('cust-1', 'CLAUDE'))).resolves.toBe(SECRET)
        await expect(open(body.sealed, privateKey, vendorKeyAad('cust-1', 'OPENAI'))).rejects.toBeDefined()
    })

    test('an embedding key goes out sealed under its vendor row', async () => {
        const { privateKey, sealingKey } = await keyPair()
        ok(sealingKey)
        ok({ keyStatus: { vendor: 'VOYAGE', updateSuccessful: true } })

        await storeEmbeddingKey(token, EmbeddingVendor.VOYAGE, SECRET)

        const body = postedTo(endpoints.storeEmbeddingKey)
        expect(Object.keys(body).sort()).toEqual(['sealed', 'vendor'])
        expect(body.vendor).toBe('VOYAGE')
        await expect(open(body.sealed, privateKey, vendorKeyAad('cust-1', 'VOYAGE'))).resolves.toBe(SECRET)
    })

    test('the vector DB endpoint and token go out as one sealed document', async () => {
        const { privateKey, sealingKey } = await keyPair()
        ok(sealingKey)
        ok({ configStatus: { vendor: 'Zilliz', updateSuccessful: true } })

        await storeCustomerVectorDBConfig(token, { vendor: 'Zilliz', endpoint: 'https://in01.zillizcloud.com', token: SECRET })

        const body = postedTo(endpoints.storeCustomerVectorDBConfig)
        expect(Object.keys(body).sort()).toEqual(['sealed', 'vendor'])
        expect(JSON.parse(await open(body.sealed, privateKey, vectorDbAad('cust-1', 'Zilliz')))).toEqual({ endpoint: 'https://in01.zillizcloud.com', token: SECRET })
    })

    test('the sealing key is asked for once across saves, and again after a refused save', async () => {
        const { sealingKey } = await keyPair()
        ok(sealingKey)
        ok({ apiKeyStatus: { updateSuccessful: true } })
        ok({ keyStatus: { updateSuccessful: true } })
        await storeCustomerVendorApiKey(token, { aiVendor: 'OPENAI', apiKey: SECRET })
        await storeEmbeddingKey(token, EmbeddingVendor.VOYAGE, SECRET)
        expect(fetchMock.mock.calls.filter(([u]) => u === endpoints.toolCredentialSealingKey)).toHaveLength(1)

        fetchMock.mockResolvedValueOnce({ ok: false, status: 409, statusText: 'Conflict', json: async () => ({ code: 'KEY_SEALING_KEY_CHANGED' }) })
        await expect(storeCustomerVendorApiKey(token, { aiVendor: 'OPENAI', apiKey: SECRET })).rejects.toBeDefined()
        ok(sealingKey)
        ok({ apiKeyStatus: { updateSuccessful: true } })
        await storeCustomerVendorApiKey(token, { aiVendor: 'OPENAI', apiKey: SECRET })
        expect(fetchMock.mock.calls.filter(([u]) => u === endpoints.toolCredentialSealingKey)).toHaveLength(2)
    })

    test('in the Mac app the key goes to the Mac as typed, which seals it itself', async () => {
        ok({ local: true })
        ok({ apiKeyStatus: { updateSuccessful: true } })

        await storeCustomerVendorApiKey(token, { aiVendor: 'CLAUDE', apiKey: SECRET })

        expect(postedTo(endpoints.storeCustomerVendorApiKey)).toEqual({ aiVendor: 'CLAUDE', apiKey: SECRET })
    })

    test('without a signed-in account nothing is sent', async () => {
        localStorage.removeItem('customerId')
        const { sealingKey } = await keyPair()
        ok(sealingKey)

        await expect(storeCustomerVendorApiKey(token, { aiVendor: 'CLAUDE', apiKey: SECRET })).rejects.toMatchObject({ code: 'LOGIN_REQUIRED' })
        expect(fetchMock.mock.calls.some(([u]) => u === endpoints.storeCustomerVendorApiKey)).toBe(false)
    })

    test('when the cloud has no sealing key the save stops with KEY_SEALING_UNAVAILABLE', async () => {
        fetchMock.mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found', json: async () => ({}) })

        await expect(storeEmbeddingKey(token, EmbeddingVendor.VOYAGE, SECRET)).rejects.toMatchObject({ code: 'KEY_SEALING_UNAVAILABLE' })
        expect(fetchMock.mock.calls.some(([u]) => u === endpoints.storeEmbeddingKey)).toBe(false)
    })
})
