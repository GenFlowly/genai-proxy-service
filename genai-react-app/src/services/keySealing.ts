import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { fetchWithRetry } from '../utils/apiUtils'
import { ServerMessageError, serverMessageErrorFrom, serverMessageText } from '../utils/serverMessage'
import { SealedCredential, SealingPublicKey, sealText } from '../utils/credentialSealing'

// A key typed on this page is sealed here to the cloud's public key before it is sent, so the
// proxy only passes it on (P-UA-41; UA-635 for LLM keys, embedding keys and the vector database).
// In the Mac app the key route answers `local`: the page hands the plain value to the Mac, which
// seals it itself or keeps it in its vault.

/**
 * `GET /tool-credentials/sealing-key`: the cloud's public key, or, from the Mac
 * app, `local` — the Mac app takes the plain value in-process and seals it itself.
 */
export type SealingKeyResponse = (SealingPublicKey & {
    /** The cloud takes the addresses a connector's key is for; one that doesn't say so refuses them. */
    takesAddresses?: boolean
    /** The same for the version of the key that a change of a key may replace (keyChanges). */
    takesKnownSavedAt?: boolean
}) | { local: true }

const SEALING_UNAVAILABLE = 'KEY_SEALING_UNAVAILABLE'
const SEALING_UNAVAILABLE_TEXT = "Keys can't be saved right now. Try again shortly."

// Asked once per page load; a failed save asks again, in case the key was rotated
let sealingKeyRequest: Promise<SealingKeyResponse> | null = null

/** Forgets the sealing key this page holds, so the next save asks for it again. */
export function forgetSealingKey(): void {
    sealingKeyRequest = null
}

/** The key to seal with. Without one nothing is saved: a key never leaves this page in plain text. */
export async function sealingKey(token: string): Promise<SealingKeyResponse> {
    if (!sealingKeyRequest) {
        sealingKeyRequest = (async () => {
            const response = await fetchWithRetry(endpoints.toolCredentialSealingKey, {
                method: HttpMethod.GET,
                headers: { Authorization: `Bearer ${token}` },
            })
            if (response.status === 404) {
                throw new ServerMessageError(serverMessageText({ error: SEALING_UNAVAILABLE_TEXT, code: SEALING_UNAVAILABLE }, SEALING_UNAVAILABLE_TEXT), response.status, SEALING_UNAVAILABLE)
            }
            if (!response.ok) throw await serverMessageErrorFrom(response, 'Get sealing key failed')
            return (await response.json()) as SealingKeyResponse
        })()
        sealingKeyRequest.catch(forgetSealingKey)
    }
    return sealingKeyRequest
}

/** The signed-in account, as AuthContext keeps it for this page; null before sign-in. */
export function activeCustomerId(): string | null {
    try {
        return localStorage.getItem('customerId')
    } catch {
        return null
    }
}

/**
 * `text` sealed for the account under the AAD `aad(customerId)`, or null when the Mac app answers
 * the route itself and takes the plain value. Without a signed-in account nothing can be sealed.
 */
export async function sealForAccount(
    token: string,
    text: string,
    aad: (customerId: string) => Uint8Array,
    feature: string
): Promise<SealedCredential | null> {
    const key = await sealingKey(token)
    if ('local' in key) return null
    const customerId = activeCustomerId()
    if (!customerId) throw new ServerMessageError(serverMessageText({ code: 'LOGIN_REQUIRED', params: { feature } }), 401, 'LOGIN_REQUIRED', { feature })
    return sealText(text, aad(customerId), key)
}
