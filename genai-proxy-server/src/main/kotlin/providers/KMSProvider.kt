package com.genflowly.providers

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.core.SdkBytes
import software.amazon.awssdk.services.kms.KmsClient
import software.amazon.awssdk.services.kms.model.EncryptRequest

/**
 * The KMS EncryptionContext a stored secret is bound to (UA-510): its row.
 * A ciphertext copied to another row then never decrypts there. The retrieval
 * server and the lambdas read with the same contexts
 * (encoding_library.utils.secrets_cache.customer_key_context and
 * platform_key_context).
 */
object KeyContext {
    private const val STAGED_SUFFIX = "#PENDING"

    /** A customer's key in CustomerVendorApiKeys, its staging item included, under the vendor it is stored as. */
    fun customerKey(customerId: String, vendor: String): Map<String, String> =
        mapOf("customerId" to customerId, "vendor" to vendor.removeSuffix(STAGED_SUFFIX))

    /** A SystemApiKeys row's token, staged token and endpoint. */
    fun platformKey(keyId: String): Map<String, String> = mapOf("keyId" to keyId)

    /** Secrets their readers decrypt without a context: customers' own vector DB configs, tool credentials, developer keys. */
    val UNBOUND: Map<String, String> = emptyMap()
}

/**
 * Encrypts the secrets an admin or customer types (vendor keys, tool
 * credentials, vector DB tokens and endpoints) before they are stored. The
 * proxy has no decrypt: the retrieval server and the lambdas read stored
 * secrets by id (UA-508).
 */
class KMSProvider(
    private val kmsClient: KmsClient,
    private val logger: KLogger,
    private val keyId: String,
) {

    /** [plainText] encrypted under [context] ([KeyContext]): every caller names the row it stores into. */
    suspend fun encrypt(plainText: String, context: Map<String, String>): String =
        withContext(Dispatchers.IO) {
            try {
                val request = EncryptRequest.builder()
                    .keyId(keyId)
                    .plaintext(SdkBytes.fromUtf8String(plainText))
                    .apply { if (context.isNotEmpty()) encryptionContext(context) }
                    .build()

                val result = kmsClient.encrypt(request)
                val cipherTextBytes = result.ciphertextBlob().asByteArray()
                java.util.Base64.getEncoder().encodeToString(cipherTextBytes)
            } catch (e: Exception) {
                logger.error("Failed to encrypt text with KMS", e)
                throw e
            }
        }
}
