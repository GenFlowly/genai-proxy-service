package com.genflowly.repository

import com.genflowly.providers.S3Provider
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import mu.KLogger

/**
 * The full texts of a reply's llm steps (system message, prompt, response),
 * one record per message in the attachments bucket, beside the activity log
 * that only carries excerpts. Kept under the author's prefix: the texts can
 * hold the author's memories and instructions, so only the author reads them.
 */
class ActivityDetailRepository(
    private val s3: S3Provider,
    private val logger: KLogger,
) {
    private val json = Json { ignoreUnknownKeys = true }

    /** Stores [record] for [messageId]; false when the bucket isn't configured or an id can't name a key. */
    suspend fun save(customerId: String, conversationId: String, messageId: String, record: JsonObject): Boolean {
        if (!s3.isConfigured) return false
        val key = key(customerId, conversationId, messageId) ?: return false
        s3.putText(key, record.toString())
        return true
    }

    /** The record of [messageId], or null when there is none. */
    suspend fun get(customerId: String, conversationId: String, messageId: String): JsonObject? {
        if (!s3.isConfigured) return null
        val text = s3.getText(key(customerId, conversationId, messageId) ?: return null) ?: return null
        return runCatching { json.parseToJsonElement(text) as JsonObject }
            .onFailure { logger.warn { "Activity detail of message $messageId can't be read: ${it.message}" } }
            .getOrNull()
    }

    companion object {
        private val ID = Regex("^[A-Za-z0-9_-]{1,128}$")

        /** True when [id] can name a key part without widening a prefix. */
        fun isSafeId(id: String): Boolean = ID.matches(id)

        /** Every record of [conversationId] that [customerId] authored; null for ids that can't name a prefix. */
        fun conversationPrefix(customerId: String, conversationId: String): String? =
            if (isSafeId(customerId) && isSafeId(conversationId)) "customers/$customerId/activity/$conversationId/" else null

        fun key(customerId: String, conversationId: String, messageId: String): String? =
            conversationPrefix(customerId, conversationId)?.takeIf { isSafeId(messageId) }?.let { "$it$messageId.json" }
    }
}
