package com.genflowly.models.api

import kotlinx.serialization.Serializable

/**
 * Store credentials and/or plain settings for a tool. At least one of
 * [credentials]/[sealed]/[settings] must be present, and never both
 * [credentials] and [sealed]. Credentials are KMS-encrypted at rest; a
 * [sealed] key was encrypted on the device and is stored as it came.
 * Settings are NON-SECRET per-tool config stored in the clear (e.g.
 * WEB_SEARCH's "max_searches_per_turn") and may be saved without any
 * credentials — a customer on the platform search key can still tune limits.
 * Omitted fields leave their stored counterpart untouched, so saving a key
 * never clobbers settings and vice versa.
 *
 * [addresses] are where a connector's key may be sent, each `https://` + host
 * and the port unless it is 443, exactly (KeyAddress): the engine sends it
 * nowhere else. They come with the key's value and replace those of the one
 * before it, so nobody without the value can add one.
 *
 * [knownSavedAt] is in the request for every kind of key: the `savedAt` of the stored key the sender
 * knew when this one was typed, as the server gave it, or "none" when it knew of none. If another key
 * is stored by now, that one stays. Without the field the new key replaces whatever is stored.
 */
@Serializable
data class StoreToolCredentialsRequest(
    val toolType: String,
    val authType: String,
    val credentials: Map<String, String>? = null,
    val settings: Map<String, String>? = null,
    val sealed: SealedCredential? = null,
    val addresses: List<String>? = null,
    val knownSavedAt: String? = null,
)

/**
 * A credential map sealed on the device (P-UA-41, sealed key v1): AES-256-GCM over the JSON map
 * with the AAD `gfy-tool-credential:v1\n{customerId}\n{toolType}`, the 16-byte tag at the end of
 * [ciphertext], and the AES key wrapped with RSAES_OAEP_SHA_256 by the KMS key [keyId] names.
 * Every field but [v] and [keyId] is standard base64. The proxy checks shapes and sizes and never
 * decrypts; only the retrieval server can open it.
 */
@Serializable
data class SealedCredential(
    val v: Int,
    val keyId: String,
    val wrappedKey: String,
    val iv: String,
    val ciphertext: String,
) {
    companion object {
        const val VERSION = 1
        /** What a sealed value is stored as in CustomerToolCredentials.credentials: this, then base64 of its JSON. */
        const val STORED_PREFIX = "sealed:v1:"
        /** An RSA-4096 OAEP output. */
        const val WRAPPED_KEY_BYTES = 512
        const val IV_BYTES = 12
        /** One byte of plaintext and the tag, up to 8 KiB in all. */
        val CIPHERTEXT_BYTES = 17..8192
    }
}

/** `GET /api/v1/tool-credentials/sealing-key`: the public key every app seals with. */
@Serializable
data class SealingKeyResponse(
    val keyId: String,
    val algorithm: String,
    /** Base64 of the SubjectPublicKeyInfo DER. */
    val publicKey: String,
    /** Whether [StoreToolCredentialsRequest.addresses] is taken here. A server that doesn't know the field refuses the request that has it. */
    val takesAddresses: Boolean,
    /** Whether `knownSavedAt` is taken here, with every kind of key; as for [takesAddresses]. */
    val takesKnownSavedAt: Boolean,
)
