// Sealed key v1 (P-UA-41 "Contract v1"). A key typed in this browser is
// encrypted here, to a public key whose private half only the cloud's key
// service holds, so nothing between this page and the tool call can read it.

/** The only wrapping the cloud's key service opens. */
export const SEALING_ALGORITHM = 'RSAES_OAEP_SHA_256'

export interface SealingPublicKey {
    keyId: string
    algorithm: string
    /** Base64 SPKI DER */
    publicKey: string
}

/** What `POST /tool-credentials` takes in place of plain `credentials`. Every field is standard base64. */
export interface SealedCredential {
    v: 1
    keyId: string
    /** The AES key, RSA-OAEP (SHA-256, MGF1-SHA-256) encrypted */
    wrappedKey: string
    iv: string
    /** AES-GCM output, its 16-byte tag at the end */
    ciphertext: string
}

const AAD_PREFIX = 'gfy-tool-credential:v1'
const VENDOR_KEY_AAD_PREFIX = 'gfy-vendor-key:v1'
const VECTOR_DB_AAD_PREFIX = 'gfy-vectordb:v1'
const AES_KEY_BYTES = 32
const IV_BYTES = 12

export function toBase64(bytes: Uint8Array): string {
    let binary = ''
    bytes.forEach(byte => { binary += String.fromCharCode(byte) })
    return btoa(binary)
}

export function fromBase64(text: string): Uint8Array {
    return Uint8Array.from(atob(text), char => char.charCodeAt(0))
}

/** Binds the ciphertext to one account and one tool, so a copied blob opens nowhere else. */
export function sealingAad(customerId: string, toolType: string): Uint8Array {
    return new TextEncoder().encode(`${AAD_PREFIX}\n${customerId}\n${toolType}`)
}

/** An LLM or embedding key's row in the cloud: the account and the vendor as the cloud stores it (OPENAI, CLAUDE, VOYAGE, ...). */
export function vendorKeyAad(customerId: string, vendor: string): Uint8Array {
    return new TextEncoder().encode(`${VENDOR_KEY_AAD_PREFIX}\n${customerId}\n${vendor}`)
}

/** The account's vector database connection, sealed as one `{endpoint, token}` document. */
export function vectorDbAad(customerId: string, vendor: string): Uint8Array {
    return new TextEncoder().encode(`${VECTOR_DB_AAD_PREFIX}\n${customerId}\n${vendor}`)
}

function subtle(): SubtleCrypto {
    const crypto = globalThis.crypto
    if (!crypto?.subtle) throw new Error('This browser cannot encrypt the key.')
    return crypto.subtle
}

/** AES-256-GCM with a 128-bit tag, which WebCrypto appends to the ciphertext. */
export async function aesGcmEncrypt(
    rawKey: Uint8Array,
    iv: Uint8Array,
    plaintext: Uint8Array,
    aad: Uint8Array
): Promise<Uint8Array> {
    const key = await subtle().importKey('raw', rawKey, 'AES-GCM', false, ['encrypt'])
    return new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, key, plaintext))
}

/** Seals a credential map for one account's tool, with a fresh AES key and IV each time. */
export async function sealCredentials(
    credentials: Record<string, string>,
    customerId: string,
    toolType: string,
    sealingKey: SealingPublicKey
): Promise<SealedCredential> {
    return sealText(JSON.stringify(credentials), sealingAad(customerId, toolType), sealingKey)
}

/** Seals one text (a key, or a JSON document) under `aad`, with a fresh AES key and IV each time. */
export async function sealText(text: string, aad: Uint8Array, sealingKey: SealingPublicKey): Promise<SealedCredential> {
    if (sealingKey.algorithm !== SEALING_ALGORITHM) {
        throw new Error(`The cloud asked for ${sealingKey.algorithm}, which this page cannot seal with.`)
    }
    const rawKey = globalThis.crypto.getRandomValues(new Uint8Array(AES_KEY_BYTES))
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES))
    try {
        const plaintext = new TextEncoder().encode(text)
        const ciphertext = await aesGcmEncrypt(rawKey, iv, plaintext, aad)
        const publicKey = await subtle().importKey(
            'spki',
            fromBase64(sealingKey.publicKey),
            { name: 'RSA-OAEP', hash: 'SHA-256' },
            false,
            ['encrypt']
        )
        const wrappedKey = new Uint8Array(await subtle().encrypt({ name: 'RSA-OAEP' }, publicKey, rawKey))
        return {
            v: 1,
            keyId: sealingKey.keyId,
            wrappedKey: toBase64(wrappedKey),
            iv: toBase64(iv),
            ciphertext: toBase64(ciphertext),
        }
    } finally {
        rawKey.fill(0)
    }
}
