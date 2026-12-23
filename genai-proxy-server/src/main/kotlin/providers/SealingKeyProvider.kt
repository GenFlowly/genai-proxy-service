package com.genflowly.providers

import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.KeyMessage
import com.genflowly.messages.ServerMessage
import java.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import mu.KotlinLogging
import software.amazon.awssdk.services.kms.KmsClient
import software.amazon.awssdk.services.kms.model.EncryptionAlgorithmSpec
import software.amazon.awssdk.services.kms.model.GetPublicKeyRequest
import software.amazon.awssdk.services.kms.model.KeySpec

private val logger = KotlinLogging.logger {}

/** The public half of the key that seals connector keys, as the apps read it. [publicKey] is base64 SPKI DER. */
data class SealingKey(val keyId: String, val algorithm: String, val publicKey: String)

/** No sealing key is configured, or KMS couldn't be read; routes answer it with 503. */
class SealingUnavailableException(cause: Throwable? = null) :
    RuntimeException(KeyMessage.KEY_SEALING_UNAVAILABLE.english, cause), HasServerMessage {
    override val serverMessage: ServerMessage get() = KeyMessage.KEY_SEALING_UNAVAILABLE
    override val params: Map<String, String> get() = emptyMap()
}

/**
 * The KMS key that seals connector keys on the device (P-UA-41): an app wraps a one-off AES key
 * with its public half, and only the retrieval server may decrypt. The proxy reads the public key
 * once per process (GetPublicKey); an asymmetric key's public half never changes, and a new key
 * is a new SEALING_KMS_KEY_ID and a restart. A failed read isn't kept, so the next call tries again.
 */
class SealingKeyProvider(
    private val kmsClient: KmsClient,
    private val keyId: String?,
) {
    @Volatile
    private var cached: SealingKey? = null
    private val lock = Mutex()

    /** @throws SealingUnavailableException when no key is configured, KMS fails, or the key isn't an RSA_4096 OAEP key. */
    suspend fun current(): SealingKey {
        cached?.let { return it }
        return lock.withLock { cached ?: load().also { cached = it } }
    }

    private suspend fun load(): SealingKey {
        val id = keyId ?: throw SealingUnavailableException()
        val response = try {
            withContext(Dispatchers.IO) { kmsClient.getPublicKey(GetPublicKeyRequest.builder().keyId(id).build()) }
        } catch (e: Exception) {
            logger.error(e) { "Failed to read the sealing key's public key from KMS" }
            throw SealingUnavailableException(e)
        }
        if (response.keySpec() != KeySpec.RSA_4096 || EncryptionAlgorithmSpec.RSAES_OAEP_SHA_256 !in response.encryptionAlgorithms()) {
            logger.error { "The sealing key is ${response.keySpecAsString()} for ${response.encryptionAlgorithmsAsStrings()}, not RSA_4096 for $ALGORITHM" }
            throw SealingUnavailableException()
        }
        return SealingKey(response.keyId(), ALGORITHM, Base64.getEncoder().encodeToString(response.publicKey().asByteArray()))
    }

    companion object {
        const val ALGORITHM = "RSAES_OAEP_SHA_256"
    }
}
