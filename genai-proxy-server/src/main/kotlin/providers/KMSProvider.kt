package com.genflowly.providers

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.core.SdkBytes
import software.amazon.awssdk.services.kms.KmsClient
import software.amazon.awssdk.services.kms.model.EncryptRequest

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

    suspend fun encrypt(plainText: String): String =
        withContext(Dispatchers.IO) {
            try {
                val request = EncryptRequest.builder()
                    .keyId(keyId)
                    .plaintext(SdkBytes.fromUtf8String(plainText))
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
