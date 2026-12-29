package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import java.security.MessageDigest
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/** One page of [CustomerCredentialsRepository.scanToolCredentials]. */
data class ToolCredentialsPage(val rows: List<Map<String, AttributeValue>>, val nextKey: Map<String, AttributeValue>?)

/**
 * A key row's `keyAddresses`: where the credentials stored beside it may be sent. It names those
 * credentials by [key], their SHA-256, so a writer that replaces them and doesn't know of the list
 * leaves the new ones without a list, never with the old one's.
 */
@Serializable
data class KeyAddressList(val key: String, val addresses: List<String>) {
    companion object {
        fun of(stored: String, addresses: List<String>): String = Json.encodeToString(KeyAddressList(hash(stored), addresses))

        /** The addresses the row lists for the credentials it holds; none for a list that can't be read, null without one. */
        fun read(row: Map<String, AttributeValue>): List<String>? {
            val stored = row[DynamoDBConstants.TOOL_CREDENTIALS_KEY]?.s() ?: return null
            val text = row[DynamoDBConstants.TOOL_KEY_ADDRESSES_KEY]?.s()?.takeIf { it.isNotBlank() } ?: return null
            val listed = runCatching { Json.decodeFromString<KeyAddressList>(text) }.getOrNull() ?: return emptyList()
            return listed.addresses.takeIf { listed.key == hash(stored) }
        }

        private fun hash(stored: String): String =
            MessageDigest.getInstance("SHA-256").digest(stored.toByteArray()).joinToString("") { "%02x".format(it) }
    }
}
