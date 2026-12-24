package com.genflowly.service

import com.genflowly.models.AIVendor
import java.util.UUID

/**
 * The ids a turn's messages get: the same request lands on the same rows, and
 * the per-vendor streams of one turn share the user message. The engine
 * computes the same ids (retrieval-server engine/turn_semantics/ids.py); the
 * turn-semantics fixtures (ids.json) hold the two equal.
 */
object MessageIds {
    fun userMessageId(
        conversationId: String,
        prompt: String,
        previousMessageId: String?,
        attachmentIds: List<String>,
        toolCallIds: List<String>,
    ): String {
        val unique = "$conversationId-$prompt-${previousMessageId ?: ""}-${attachmentIds.joinToString(",")}-${toolCallIds.joinToString(",")}-user"
        return UUID.nameUUIDFromBytes(unique.toByteArray()).toString()
    }

    fun responseMessageId(userMessageId: String, vendor: AIVendor): String =
        UUID.nameUUIDFromBytes("$userMessageId-response-$vendor".toByteArray()).toString()
}
