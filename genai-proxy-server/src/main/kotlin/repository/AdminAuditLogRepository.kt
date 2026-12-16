package com.genflowly.repository

import com.genflowly.DynamoDBConstants.ADMIN_AUDIT_LOG_TABLE
import com.genflowly.DynamoDBConstants.ADMIN_AUDIT_LOG_TARGET_INDEX
import com.genflowly.messages.AdminMessage
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.AdminAuditPage
import com.genflowly.utils.PageCursor
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest

/**
 * The AdminAuditLog table: who changed what on the admin API. Written once
 * per mutation, read by admin and by target, newest first. PK
 * adminCustomerId, SK sk "<ts>#<requestId>" (ts ISO-8601 UTC with millis).
 * The targetIndex GSI (PK targetId, SK ts, projection ALL) is sparse: a row
 * without a target is not in it. TTL attribute expiresAt (epoch seconds).
 */
class AdminAuditLogRepository(private val dynamoDbClient: DynamoDbClient) {

    /** PutItem of [entry] under (adminCustomerId, "<ts>#<requestId>"), expiring at [expiresAtEpochSeconds]. */
    suspend fun put(entry: AdminAuditEntry, expiresAtEpochSeconds: Long): Unit = withContext(Dispatchers.IO) {
        val item = buildMap {
            put(ADMIN_AUDIT_ADMIN_KEY, s(entry.adminCustomerId))
            put(ADMIN_AUDIT_SORT_KEY, s("${entry.ts}#${entry.requestId}"))
            put(ADMIN_AUDIT_TS_KEY, s(entry.ts))
            put(REQUEST_ID, s(entry.requestId))
            put(ROUTE, s(entry.route))
            put(METHOD, s(entry.method))
            entry.targetId?.let { put(ADMIN_AUDIT_TARGET_KEY, s(it)) }
            entry.bodySha256?.let { put(BODY_SHA256, s(it)) }
            entry.detail?.let { put(DETAIL, s(it)) }
            put(STATUS, n(entry.status.toLong()))
            put(OUTCOME, s(entry.outcome))
            put(ADMIN_AUDIT_TTL_KEY, n(expiresAtEpochSeconds))
        }
        dynamoDbClient.putItem(PutItemRequest.builder().tableName(ADMIN_AUDIT_LOG_TABLE).item(item).build())
    }

    /**
     * One page of [adminCustomerId]'s rows, newest first: Query on the table
     * key, PK adminCustomerId, SK sk between [from] and [to] (ISO-8601 UTC
     * timestamps, both optional and inclusive). Eventually consistent.
     */
    suspend fun queryByAdmin(
        adminCustomerId: String,
        from: String?,
        to: String?,
        limit: Int,
        cursor: String?,
    ): AdminAuditPage = query(
        index = null,
        partition = ADMIN_AUDIT_ADMIN_KEY to adminCustomerId,
        rangeKey = ADMIN_AUDIT_SORT_KEY,
        // sk is "<ts>#<requestId>": "~" sorts after "#", so every row of the last millisecond is in.
        from = from,
        to = to?.let { "$it~" },
        limit = limit,
        cursor = cursor,
        adminFilter = null,
    )

    /**
     * One page of the rows naming [targetId], newest first: Query on the
     * targetIndex GSI, PK targetId, SK ts between [from] and [to] (both
     * optional and inclusive). [adminCustomerId], when given, narrows it to
     * one admin with a filter on the queried rows.
     */
    suspend fun queryByTarget(
        targetId: String,
        from: String?,
        to: String?,
        limit: Int,
        cursor: String?,
        adminCustomerId: String? = null,
    ): AdminAuditPage = query(
        index = ADMIN_AUDIT_LOG_TARGET_INDEX,
        partition = ADMIN_AUDIT_TARGET_KEY to targetId,
        rangeKey = ADMIN_AUDIT_TS_KEY,
        from = from,
        to = to,
        limit = limit,
        cursor = cursor,
        adminFilter = adminCustomerId,
    )

    private suspend fun query(
        index: String?,
        partition: Pair<String, String>,
        rangeKey: String,
        from: String?,
        to: String?,
        limit: Int,
        cursor: String?,
        adminFilter: String?,
    ): AdminAuditPage = withContext(Dispatchers.IO) {
        val startKey = PageCursor.decode(cursor, AdminMessage.ADMIN_PAGE_CURSOR_INVALID, mapOf(partition))
        val names = PROJECTED_NAMES.toMutableMap()
        val values = mutableMapOf(":pk" to s(partition.second))
        names["#pk"] = partition.first
        var condition = "#pk = :pk"
        if (from != null || to != null) {
            names["#rk"] = rangeKey
            condition += when {
                from != null && to != null -> " AND #rk BETWEEN :from AND :to"
                from != null -> " AND #rk >= :from"
                else -> " AND #rk <= :to"
            }
            from?.let { values[":from"] = s(it) }
            to?.let { values[":to"] = s(it) }
        }
        val request = QueryRequest.builder()
            .tableName(ADMIN_AUDIT_LOG_TABLE)
            .apply { if (index != null) indexName(index) }
            .keyConditionExpression(condition)
            .apply {
                if (adminFilter != null) {
                    names["#admin"] = ADMIN_AUDIT_ADMIN_KEY
                    values[":admin"] = s(adminFilter)
                    filterExpression("#admin = :admin")
                }
            }
            .expressionAttributeNames(names)
            .expressionAttributeValues(values)
            .projectionExpression(PROJECTION)
            .scanIndexForward(false)
            .limit(limit)
            .apply { if (startKey != null) exclusiveStartKey(startKey) }
            .build()
        page(request)
    }

    private fun page(request: QueryRequest): AdminAuditPage {
        val response = dynamoDbClient.query(request)
        val next = response.lastEvaluatedKey().takeIf { response.hasLastEvaluatedKey() && it.isNotEmpty() }
        return AdminAuditPage(response.items().mapNotNull(::fromItem), PageCursor.encode(next))
    }

    private fun fromItem(item: Map<String, AttributeValue>): AdminAuditEntry? {
        return AdminAuditEntry(
            adminCustomerId = item[ADMIN_AUDIT_ADMIN_KEY]?.s() ?: return null,
            ts = item[ADMIN_AUDIT_TS_KEY]?.s() ?: return null,
            requestId = item[REQUEST_ID]?.s().orEmpty(),
            route = item[ROUTE]?.s().orEmpty(),
            method = item[METHOD]?.s().orEmpty(),
            targetId = item[ADMIN_AUDIT_TARGET_KEY]?.s(),
            bodySha256 = item[BODY_SHA256]?.s(),
            status = item[STATUS]?.n()?.toIntOrNull() ?: 0,
            outcome = item[OUTCOME]?.s().orEmpty(),
            detail = item[DETAIL]?.s(),
        )
    }

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()
    private fun n(value: Long): AttributeValue = AttributeValue.builder().n(value.toString()).build()

    private companion object {
        const val ADMIN_AUDIT_ADMIN_KEY = "adminCustomerId"
        const val ADMIN_AUDIT_SORT_KEY = "sk"
        const val ADMIN_AUDIT_TARGET_KEY = "targetId"
        const val ADMIN_AUDIT_TS_KEY = "ts"
        const val ADMIN_AUDIT_TTL_KEY = "expiresAt"
        const val REQUEST_ID = "requestId"
        const val ROUTE = "route"
        const val METHOD = "method"
        const val BODY_SHA256 = "bodySha256"
        const val STATUS = "status"
        const val OUTCOME = "outcome"
        const val DETAIL = "detail"

        val PROJECTED_NAMES = listOf(
            ADMIN_AUDIT_ADMIN_KEY, ADMIN_AUDIT_TS_KEY, REQUEST_ID, ROUTE, METHOD,
            ADMIN_AUDIT_TARGET_KEY, BODY_SHA256, STATUS, OUTCOME, DETAIL,
        ).withIndex().associate { (index, name) -> "#a$index" to name }
        val PROJECTION = PROJECTED_NAMES.keys.joinToString(", ")
    }
}
