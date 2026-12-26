package com.genflowly.service

import com.genflowly.messages.AdminMessage
import com.genflowly.messages.invalidInput
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.AdminAuditPage
import com.genflowly.observability.Metrics
import com.genflowly.repository.AdminAuditLogRepository
import java.security.MessageDigest
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.slf4j.LoggerFactory

/**
 * The admin audit log: one row per admin mutation, written in [scope] after
 * the response has gone out, and read back by admin or by target.
 */
class AdminAuditService(
    private val repository: AdminAuditLogRepository,
    private val scope: CoroutineScope,
    private val clock: () -> Instant = Instant::now,
) {
    private val logger = LoggerFactory.getLogger(AdminAuditService::class.java)

    /**
     * Writes [entry] in the background. A failed write is logged and counted
     * in `admin_audit_write_total{status=error}`, never thrown: it must not
     * change the response, which has already been sent.
     */
    fun record(entry: AdminAuditEntry): Job? = runCatching {
        scope.launch {
            runCatching { repository.put(entry, clock().plus(RETENTION).epochSecond) }
                .onSuccess { Metrics.count("admin_audit_write_total", 1.0, "status" to "ok") }
                .onFailure { e ->
                    Metrics.count("admin_audit_write_total", 1.0, "status" to "error")
                    logger.error(
                        "Admin audit row not written: {} {} by {} (request {})",
                        entry.method, entry.route, entry.adminCustomerId, entry.requestId, e
                    )
                }
        }
    }.onFailure { logger.error("Admin audit write not started for request {}", entry.requestId, it) }.getOrNull()

    /** The current time as the log stores it: ISO-8601 UTC with millis. */
    fun now(): String = timestamp(clock())

    /**
     * A page of the log, newest first: the rows naming [target] (the
     * targetIndex GSI, narrowed to [admin] when both are given), else the
     * rows of [admin], else the rows of [caller]. [from] and [to] are
     * ISO-8601 instants or dates (UTC; a date `to` covers its whole day).
     */
    suspend fun list(
        caller: String,
        admin: String?,
        target: String?,
        from: String?,
        to: String?,
        limit: Int,
        cursor: String?,
    ): AdminAuditPage {
        val fromTs = from?.let { timestamp(parseBound(it, "from", endOfDay = false)) }
        val toTs = to?.let { timestamp(parseBound(it, "to", endOfDay = true)) }
        if (fromTs != null && toTs != null && fromTs > toTs) invalidInput(AdminMessage.ADMIN_AUDIT_RANGE_INVALID)
        return if (target != null) {
            repository.queryByTarget(target, fromTs, toTs, limit, cursor, admin)
        } else {
            repository.queryByAdmin(admin ?: caller, fromTs, toTs, limit, cursor)
        }
    }

    private fun parseBound(value: String, name: String, endOfDay: Boolean): Instant {
        val text = value.trim()
        return try {
            Instant.parse(text)
        } catch (e: DateTimeParseException) {
            try {
                val day = LocalDate.parse(text)
                if (endOfDay) day.plusDays(1).atStartOfDay().toInstant(ZoneOffset.UTC).minusMillis(1)
                else day.atStartOfDay().toInstant(ZoneOffset.UTC)
            } catch (e: DateTimeParseException) {
                invalidInput(AdminMessage.ADMIN_AUDIT_DATE_INVALID, "name" to name)
            }
        }
    }

    companion object {
        /** How long a row is kept: the table's TTL is set this far ahead. HIPAA keeps audit records six years (§164.316(b)(2)(i)); leap days included. */
        val RETENTION: Duration = Duration.ofDays(2192)

        private val TIMESTAMP = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)
        private val SECRET_FIELD = Regex(
            "(api[_-]?key|token|secret|password|passphrase|private[_-]?key|credentials?|authorization)$|^key$|^endpoint$",
            RegexOption.IGNORE_CASE
        )

        fun timestamp(instant: Instant): String = TIMESTAMP.format(instant)

        /** Whether a JSON field named [name] holds a secret and stays out of the body hash. */
        fun isSecretField(name: String): Boolean = SECRET_FIELD.containsMatchIn(name)

        /**
         * SHA-256 (hex) of a JSON request body with every secret field removed,
         * at any depth, and object keys sorted. Null for an empty body or one
         * that isn't a JSON object or array: a body without fields can't have
         * its secrets taken out, so it isn't hashed.
         */
        fun redactedBodyHash(body: ByteArray): String? {
            if (body.isEmpty()) return null
            val element = try {
                Json.parseToJsonElement(body.decodeToString())
            } catch (e: Exception) {
                return null
            }
            if (element !is JsonObject && element !is JsonArray) return null
            val canonical = withoutSecrets(element).toString()
            return MessageDigest.getInstance("SHA-256").digest(canonical.toByteArray())
                .joinToString("") { "%02x".format(it) }
        }

        private fun withoutSecrets(element: JsonElement): JsonElement = when (element) {
            is JsonObject -> JsonObject(
                element.filterKeys { !isSecretField(it) }.toSortedMap().mapValues { withoutSecrets(it.value) }
            )
            is JsonArray -> JsonArray(element.map(::withoutSecrets))
            else -> element
        }
    }
}
