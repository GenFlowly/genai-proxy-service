package com.genflowly.service

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import com.genflowly.DynamoDBConstants.KEY_SET_ON
import com.genflowly.DynamoDBConstants.KEY_SET_ON_WEBSITE
import com.genflowly.DynamoDBConstants.VENDOR_KEY
import com.genflowly.models.api.DeviceKey
import com.genflowly.models.EmbeddingVendor
import com.genflowly.models.api.GetDeviceKeysResponse
import com.genflowly.providers.EngineKeysClient
import com.genflowly.providers.KeyContext
import com.genflowly.providers.RewrapKey
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerDeviceRepository
import com.genflowly.repository.DeviceRecord
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Instant

/** The engine couldn't re-wrap the keys: it was unreachable or refused the call. */
class KeyDeliveryUnavailableException : RuntimeException("The engine did not re-wrap the keys")

/**
 * The account's keys for one Mac (UA-634, "keys come down"). Every key row the website or another
 * Mac set after `since` (LLM and embedding keys in CustomerVendorApiKeys, the vector DB row, the
 * web-search credential) goes to the engine in one call with the Mac's registered device key, and
 * comes back encrypted for that Mac alone; one audit row per key handed over. Connectors' keys stay
 * where they were typed (P-UA-41) and are never delivered. A row never stamped (before UA-634) counts
 * as set when it was created, or at the epoch, and on the website.
 */
class DeviceKeyDeliveryService(
    private val credentials: CustomerCredentialsRepository,
    private val devices: CustomerDeviceRepository,
    private val engine: EngineKeysClient,
    private val logger: KLogger,
    private val clock: () -> Instant = Instant::now,
) {
    /** @throws KeyDeliveryUnavailableException when the engine didn't answer. */
    suspend fun deliver(customerId: String, device: DeviceRecord, since: Instant?): GetDeviceKeysResponse {
        // The clock is read before the rows, so a key set during this call is pulled again next time.
        val now = clock()
        val rows = (vendorRows(customerId) + vectorDbRow(customerId) + searchRow(customerId))
            .filter { since == null || it.updatedAt.isAfter(since) }
        if (rows.isEmpty()) return GetDeviceKeysResponse(emptyList(), now.toString())
        val wrapped = engine.rewrap(customerId, device.device.id, device.publicKey, rows.map { it.key })
            ?: throw KeyDeliveryUnavailableException()
        wrapped.failed.forEach { logger.warn { "Key ${it.kind}/${it.vendor} for $customerId was not re-wrapped: ${it.code}" } }
        val byName = rows.associateBy { it.key.kind to it.key.vendor }
        val keys = wrapped.keys.mapNotNull { blob ->
            val row = byName[blob.kind to blob.vendor] ?: return@mapNotNull null
            devices.recordDelivery(customerId, device.device.id, blob.kind, blob.vendor)
            DeviceKey(blob.kind, blob.vendor, row.updatedAt.toString(), row.setOn, blob.blob)
        }
        logger.info { "Handed ${keys.size} key(s) to device ${device.device.id} of $customerId" }
        return GetDeviceKeysResponse(keys, now.toString())
    }

    private class KeyRow(val key: RewrapKey, val updatedAt: Instant, val setOn: String)

    private suspend fun vendorRows(customerId: String): List<KeyRow> =
        credentials.getCustomerVendorItems(customerId).mapNotNull { item ->
            val vendor = item[AI_VENDOR_KEY]?.s() ?: return@mapNotNull null
            val value = item["apiKey"]?.s()?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val kind = if (vendor in EMBEDDING_ONLY_VENDORS) "embedding" else "llm"
            row(item, RewrapKey(kind, vendor, value, context = KeyContext.customerKey(customerId, vendor)))
        }

    private suspend fun vectorDbRow(customerId: String): List<KeyRow> {
        val item = credentials.getCustomerVectorDBConfigItem(customerId) ?: return emptyList()
        val endpoint = item[CustomerCredentialsRepository.VECTOR_DB_ENDPOINT]?.s()?.takeIf { it.isNotBlank() } ?: return emptyList()
        val vendor = item[VENDOR_KEY]?.s()?.takeIf { it.isNotBlank() } ?: DEFAULT_VECTOR_DB_VENDOR
        val token = item[CustomerCredentialsRepository.VECTOR_DB_TOKEN]?.s()?.takeIf { it.isNotBlank() }
        // A connection sealed on the device has no token attribute: the endpoint holds the whole sealed document.
        val key = if (token == null) RewrapKey("vectordb", vendor, endpoint) else RewrapKey("vectordb", vendor, token, endpoint = endpoint)
        return listOf(row(item, key))
    }

    private suspend fun searchRow(customerId: String): List<KeyRow> {
        val item = credentials.getCustomerToolCredentials(customerId, DynamoDBConstants.WEB_SEARCH_TOOL_TYPE) ?: return emptyList()
        val value = item[DynamoDBConstants.TOOL_CREDENTIALS_KEY]?.s()?.takeIf { it.isNotBlank() } ?: return emptyList()
        return listOf(row(item, RewrapKey("search", DynamoDBConstants.WEB_SEARCH_TOOL_TYPE, value)))
    }

    private fun row(item: Map<String, AttributeValue>, key: RewrapKey) = KeyRow(
        key,
        updatedAt = instant(item["updatedAt"]?.s()) ?: instant(item["createdAt"]?.s()) ?: Instant.EPOCH,
        setOn = item[KEY_SET_ON]?.s()?.takeIf { it.isNotBlank() } ?: KEY_SET_ON_WEBSITE,
    )

    private fun instant(text: String?): Instant? = text?.let { runCatching { Instant.parse(it) }.getOrNull() }

    companion object {
        /** Rows in CustomerVendorApiKeys that are embedding keys, not chat keys: an OPENAI key serves both and is "llm". */
        private val EMBEDDING_ONLY_VENDORS = EmbeddingVendor.entries.filter { it != EmbeddingVendor.OPENAI }.map { it.name }.toSet()
        private const val DEFAULT_VECTOR_DB_VENDOR = "Zilliz"
    }
}
