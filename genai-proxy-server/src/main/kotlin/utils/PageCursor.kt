package com.genflowly.utils

import com.genflowly.messages.ServerMessage
import com.genflowly.messages.invalidInput
import java.util.Base64
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/**
 * Pagination for list endpoints: an opaque token that is the base64url of a
 * Query's LastEvaluatedKey (string attributes only), `?cursor=` on the next
 * call. Pages hold [DEFAULT_LIMIT] rows unless `?limit=` asks otherwise, and
 * never more than [MAX_LIMIT].
 */
object PageCursor {
    const val DEFAULT_LIMIT = 50
    const val MAX_LIMIT = 200

    private val serializer = MapSerializer(String.serializer(), String.serializer())

    /** `?limit=` clamped to 1..[MAX_LIMIT]; [DEFAULT_LIMIT] when absent or not a number. */
    fun limit(requested: String?, default: Int = DEFAULT_LIMIT): Int =
        (requested?.trim()?.toIntOrNull() ?: default).coerceIn(1, MAX_LIMIT)

    /** The token for the page after a Query that returned [lastEvaluatedKey]; null when it was the last page. */
    fun encode(lastEvaluatedKey: Map<String, AttributeValue>?): String? {
        if (lastEvaluatedKey.isNullOrEmpty()) return null
        val values = lastEvaluatedKey.mapValues { (name, value) ->
            value.s() ?: error("Page cursors hold string keys only; $name is not one")
        }
        return Base64.getUrlEncoder().withoutPadding().encodeToString(Json.encodeToString(serializer, values).toByteArray())
    }

    /**
     * The ExclusiveStartKey [cursor] stands for; null when there is none.
     * [expected] names key attributes the cursor must carry with exactly
     * these values (the partition key of this query), so a token from
     * another query can't move this one elsewhere. Throws [invalid] as a
     * 400 when the token is not one of ours.
     */
    fun decode(
        cursor: String?,
        invalid: ServerMessage,
        expected: Map<String, String> = emptyMap(),
    ): Map<String, AttributeValue>? {
        if (cursor.isNullOrBlank()) return null
        val values = try {
            Json.decodeFromString(serializer, String(Base64.getUrlDecoder().decode(cursor.trim())))
        } catch (e: Exception) {
            invalidInput(invalid)
        }
        if (values.isEmpty() || expected.any { (name, value) -> values[name] != value }) invalidInput(invalid)
        return values.mapValues { AttributeValue.builder().s(it.value).build() }
    }
}
