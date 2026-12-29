package com.genflowly.service

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import com.genflowly.DynamoDBConstants.KEY_SET_ON
import com.genflowly.DynamoDBConstants.KEY_SET_ON_WEBSITE
import com.genflowly.DynamoDBConstants.VENDOR_KEY
import com.genflowly.models.api.DeviceKey
import com.genflowly.models.EmbeddingVendor
import com.genflowly.models.api.GetDeviceKeysResponse
import com.genflowly.models.api.UndeliveredKey
import com.genflowly.providers.EngineKeysClient
import com.genflowly.providers.KeyContext
import com.genflowly.providers.RewrapKey
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerDeviceRepository
import com.genflowly.repository.DeviceRecord
import com.genflowly.repository.KeyPlace
import com.genflowly.repository.StoredKeys
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Duration
import java.time.Instant

/** The engine couldn't re-wrap the keys: it was unreachable or refused the call. */
class KeyDeliveryUnavailableException : RuntimeException("The engine did not re-wrap the keys")

/**
 * The account's keys for one Mac (UA-634, "keys come down"). Every key row the website or another
 * Mac set after `since` (LLM and embedding keys in CustomerVendorApiKeys, the vector DB row, the
 * web-search credential) goes to the engine in one call with the Mac's registered device key, and
 * comes back encrypted for that Mac alone; one audit row per key handed over. Connectors' keys stay
 * where they were typed (P-UA-41) and are never delivered. A row that doesn't say where its key was set
 * (before UA-634) counts as set on the website.
 */
class DeviceKeyDeliveryService(
    private val credentials: CustomerCredentialsRepository,
    private val devices: CustomerDeviceRepository,
    private val engine: EngineKeysClient,
    private val logger: KLogger,
    private val clock: () -> Instant = Instant::now,
) {
    /**
     * The keys set after [since] and those [again] names ("<kind>/<vendor>"): ones the Mac was told of but couldn't be given. Those set
     * up to [SAVE_VISIBLE_WITHIN] before [since] come again: a Mac keeps the key it has when it is given the same one.
     * @throws KeyDeliveryUnavailableException when the engine didn't answer.
     */
    suspend fun deliver(customerId: String, device: DeviceRecord, since: Instant?, again: Set<String> = emptySet()): GetDeviceKeysResponse {
        // The clock is read before the rows, so a key set during this call is pulled again next time. A key's time is taken before
        // its write, by the clock of the server that stored it, so one from before `since` may not have been there to be read then.
        val now = clock()
        val rows = (vendorRows(customerId) + vectorDbRow(customerId) + searchRow(customerId))
            .filter { since == null || it.updatedAt.plus(SAVE_VISIBLE_WITHIN).isAfter(since) || "${it.key.kind}/${it.key.vendor}" in again }
        if (rows.isEmpty()) return GetDeviceKeysResponse(emptyList(), emptyList(), now.toString())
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
        val delivered = keys.map { it.kind to it.vendor }.toSet()
        val undelivered = (byName - delivered).values.map { UndeliveredKey(it.key.kind, it.key.vendor, it.updatedAt.toString()) }
        return GetDeviceKeysResponse(keys, undelivered, now.toString())
    }

    private class KeyRow(val key: RewrapKey, val updatedAt: Instant, val setOn: String)

    private suspend fun vendorRows(customerId: String): List<KeyRow> =
        credentials.getCustomerVendorItems(customerId).mapNotNull { item ->
            val vendor = item[AI_VENDOR_KEY]?.s() ?: return@mapNotNull null
            row(KeyPlace.VENDOR, item) { value ->
                val kind = if (vendor in EMBEDDING_ONLY_VENDORS) "embedding" else "llm"
                RewrapKey(kind, vendor, value, context = KeyContext.customerKey(customerId, vendor))
            }
        }

    private suspend fun vectorDbRow(customerId: String): List<KeyRow> {
        val item = credentials.getCustomerVectorDBConfigItem(customerId) ?: return emptyList()
        val vendor = item[VENDOR_KEY]?.s()?.takeIf { it.isNotBlank() } ?: DEFAULT_VECTOR_DB_VENDOR
        val token = item[CustomerCredentialsRepository.VECTOR_DB_TOKEN]?.s()?.takeIf { it.isNotBlank() }
        // A connection sealed on the device has no token attribute: the endpoint holds the whole sealed document.
        return listOfNotNull(row(KeyPlace.VECTOR_DB, item) { endpoint ->
            if (token == null) RewrapKey("vectordb", vendor, endpoint) else RewrapKey("vectordb", vendor, token, endpoint = endpoint)
        })
    }

    private suspend fun searchRow(customerId: String): List<KeyRow> {
        val item = credentials.getCustomerToolCredentials(customerId, DynamoDBConstants.WEB_SEARCH_TOOL_TYPE) ?: return emptyList()
        return listOfNotNull(row(KeyPlace.TOOL, item) { RewrapKey("search", DynamoDBConstants.WEB_SEARCH_TOOL_TYPE, it) })
    }

    /** The key in [item] with its version ([KeyPlace.savedAt]), which goes to the Mac as `updatedAt`; null without a key. */
    private fun row(place: KeyPlace, item: Map<String, AttributeValue>, key: (String) -> RewrapKey): KeyRow? = place.savedAt(item)?.let {
        KeyRow(key(item.getValue(place.key.first()).s()), Instant.parse(it), item[KEY_SET_ON]?.s()?.takeIf(String::isNotBlank) ?: KEY_SET_ON_WEBSITE)
    }

    companion object {
        /** Rows in CustomerVendorApiKeys that are embedding keys, not chat keys: an OPENAI key serves both and is "llm". */
        private val EMBEDDING_ONLY_VENDORS = EmbeddingVendor.entries.filter { it != EmbeddingVendor.OPENAI }.map { it.name }.toSet()

        /** Longer than [StoredKeys.WRITTEN_WITHIN], by more than the servers' clocks differ. */
        val SAVE_VISIBLE_WITHIN: Duration = Duration.ofMinutes(1)
        private const val DEFAULT_VECTOR_DB_VENDOR = "Zilliz"
    }
}
