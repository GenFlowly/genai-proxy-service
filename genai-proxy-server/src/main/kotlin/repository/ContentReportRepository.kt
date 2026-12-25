package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CONTENT_REPORTS_STATUS_GSI
import com.genflowly.DynamoDBConstants.CONTENT_REPORTS_TABLE
import com.genflowly.DynamoDBConstants.CREATED_AT_KEY
import com.genflowly.DynamoDBConstants.ENTITY_ID_KEY
import com.genflowly.DynamoDBConstants.REPORTER_CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.REPORT_STATUS_KEY
import com.genflowly.messages.ReportMessage
import com.genflowly.models.api.ContentReportResponse
import com.genflowly.models.api.ReportReason
import com.genflowly.models.api.ReportResolution
import com.genflowly.models.api.ReportStatus
import com.genflowly.models.api.ReportedEntityType
import com.genflowly.utils.PageCursor
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.Select
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import java.time.Instant

data class ContentReportPage(val reports: List<ContentReportResponse>, val nextCursor: String?)

class ContentReportRepository(private val dynamoDbClient: DynamoDbClient) {

    /**
     * False when this reporter has already reported this item; the first report stands. The row
     * expires (DynamoDB TTL) at [expiresAt].
     */
    suspend fun createIfAbsent(report: ContentReportResponse, expiresAt: Instant): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(CONTENT_REPORTS_TABLE)
                    .item(toItem(report) + (EXPIRES_AT to n(expiresAt.epochSecond)))
                    .conditionExpression("attribute_not_exists($ENTITY_ID_KEY)")
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    suspend fun exists(entityId: String, reporterCustomerId: String): Boolean = get(entityId, reporterCustomerId) != null

    suspend fun get(entityId: String, reporterCustomerId: String): ContentReportResponse? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CONTENT_REPORTS_TABLE)
                .key(key(entityId, reporterCustomerId))
                .consistentRead(true)
                .build()
        ).item()
        item.takeIf { it.isNotEmpty() }?.let(::fromItem)
    }

    /** One page of [status], newest first. The cost follows [limit], not the size of the table. */
    suspend fun list(status: ReportStatus, limit: Int, cursor: String?): ContentReportPage = withContext(Dispatchers.IO) {
        val response = dynamoDbClient.query(
            QueryRequest.builder()
                .tableName(CONTENT_REPORTS_TABLE)
                .indexName(CONTENT_REPORTS_STATUS_GSI)
                .keyConditionExpression("#status = :status")
                .expressionAttributeNames(mapOf("#status" to REPORT_STATUS_KEY))
                .expressionAttributeValues(mapOf(":status" to s(status.name)))
                .scanIndexForward(false)
                .limit(limit)
                .apply {
                    PageCursor.decode(cursor, ReportMessage.REPORT_INVALID_CURSOR, mapOf(REPORT_STATUS_KEY to status.name))
                        ?.let { exclusiveStartKey(it) }
                }
                .build()
        )
        val next = response.lastEvaluatedKey().takeIf { response.hasLastEvaluatedKey() && it.isNotEmpty() }
        ContentReportPage(response.items().map(::fromItem), PageCursor.encode(next))
    }

    /** Reads only the open rows, which stay few because resolving a report moves it out of this partition. */
    suspend fun countOpen(): Int = withContext(Dispatchers.IO) {
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(CONTENT_REPORTS_TABLE)
                .indexName(CONTENT_REPORTS_STATUS_GSI)
                .keyConditionExpression("#status = :status")
                .expressionAttributeNames(mapOf("#status" to REPORT_STATUS_KEY))
                .expressionAttributeValues(mapOf(":status" to s(ReportStatus.OPEN.name)))
                .select(Select.COUNT)
                .build()
        ).stream().mapToInt { it.count() }.sum()
    }

    suspend fun reporterIdsFor(entityId: String): List<String> = withContext(Dispatchers.IO) {
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(CONTENT_REPORTS_TABLE)
                .keyConditionExpression("$ENTITY_ID_KEY = :id")
                .expressionAttributeValues(mapOf(":id" to s(entityId)))
                .projectionExpression(REPORTER_CUSTOMER_ID_KEY)
                .build()
        ).items().mapNotNull { it[REPORTER_CUSTOMER_ID_KEY]?.s() }.toList()
    }

    /** False when the report wasn't open any more. The resolved row expires at [expiresAt]. */
    suspend fun resolveIfOpen(
        entityId: String,
        reporterCustomerId: String,
        resolution: ReportResolution,
        note: String?,
        resolvedBy: String,
        resolvedAt: String,
        expiresAt: Instant,
    ): Boolean = withContext(Dispatchers.IO) {
        val values = buildMap {
            put(":open", s(ReportStatus.OPEN.name))
            put(":resolved", s(ReportStatus.RESOLVED.name))
            put(":resolution", s(resolution.name))
            put(":by", s(resolvedBy))
            put(":at", s(resolvedAt))
            put(":expires", n(expiresAt.epochSecond))
            if (note != null) put(":note", s(note))
        }
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CONTENT_REPORTS_TABLE)
                    .key(key(entityId, reporterCustomerId))
                    .updateExpression(
                        "SET #status = :resolved, $RESOLUTION = :resolution, $RESOLVED_BY = :by, $RESOLVED_AT = :at, $EXPIRES_AT = :expires" +
                            if (note != null) ", $RESOLUTION_NOTE = :note" else ""
                    )
                    .conditionExpression("#status = :open")
                    .expressionAttributeNames(mapOf("#status" to REPORT_STATUS_KEY))
                    .expressionAttributeValues(values)
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    private fun toItem(report: ContentReportResponse): Map<String, AttributeValue> = buildMap {
        put(ENTITY_ID_KEY, s(report.entityId))
        put(REPORTER_CUSTOMER_ID_KEY, s(report.reporterCustomerId))
        put(ENTITY_TYPE, s(report.entityType.name))
        put(REASON, s(report.reason.name))
        put(CONTENT_SNAPSHOT, s(report.contentSnapshot))
        put(REPORT_STATUS_KEY, s(report.status.name))
        put(CREATED_AT_KEY, s(report.createdAt))
        report.messageId?.let { put(MESSAGE_ID, s(it)) }
        report.title?.let { put(TITLE, s(it)) }
        report.ownerCustomerId?.let { put(OWNER_ID, s(it)) }
        report.ownerUsername?.let { put(OWNER_USERNAME, s(it)) }
        report.reporterUsername?.let { put(REPORTER_USERNAME, s(it)) }
        report.details?.let { put(DETAILS, s(it)) }
    }

    private fun fromItem(item: Map<String, AttributeValue>): ContentReportResponse =
        ContentReportResponse(
            entityId = item.getValue(ENTITY_ID_KEY).s(),
            entityType = ReportedEntityType.valueOf(item.getValue(ENTITY_TYPE).s()),
            messageId = item[MESSAGE_ID]?.s(),
            title = item[TITLE]?.s(),
            ownerCustomerId = item[OWNER_ID]?.s(),
            ownerUsername = item[OWNER_USERNAME]?.s(),
            reporterCustomerId = item.getValue(REPORTER_CUSTOMER_ID_KEY).s(),
            reporterUsername = item[REPORTER_USERNAME]?.s(),
            reason = ReportReason.valueOf(item.getValue(REASON).s()),
            details = item[DETAILS]?.s(),
            contentSnapshot = item[CONTENT_SNAPSHOT]?.s().orEmpty(),
            status = ReportStatus.valueOf(item.getValue(REPORT_STATUS_KEY).s()),
            createdAt = item[CREATED_AT_KEY]?.s().orEmpty(),
            resolvedAt = item[RESOLVED_AT]?.s(),
            resolvedBy = item[RESOLVED_BY]?.s(),
            resolution = item[RESOLUTION]?.s()?.let(ReportResolution::valueOf),
            resolutionNote = item[RESOLUTION_NOTE]?.s()
        )

    private fun key(entityId: String, reporterCustomerId: String): Map<String, AttributeValue> =
        mapOf(ENTITY_ID_KEY to s(entityId), REPORTER_CUSTOMER_ID_KEY to s(reporterCustomerId))

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()
    private fun n(value: Long): AttributeValue = AttributeValue.builder().n(value.toString()).build()

    companion object {
        /**
         * The reported item's text and names, and the admin's note on it (which
         * can quote it), removed when its owner deletes it; the report's ids,
         * reason and outcome stay.
         */
        val CONTENT_ATTRIBUTES = listOf(CONTENT_SNAPSHOT, TITLE, DETAILS, RESOLUTION_NOTE)
        /** All of the above and the owner's username, removed from the reports about an account being deleted. */
        val OWNER_ATTRIBUTES = CONTENT_ATTRIBUTES + OWNER_USERNAME
        /** The report's owner of the reported item. */
        const val OWNER_ID_ATTRIBUTE = "ownerCustomerId"
        /** What the reporter wrote and their username, removed when their account is deleted. */
        val REPORTER_ATTRIBUTES = listOf(DETAILS, REPORTER_USERNAME)
        /** TTL attribute (epoch seconds) of a report. */
        const val EXPIRES_AT = "expiresAt"

        private const val ENTITY_TYPE = "entityType"
        private const val MESSAGE_ID = "messageId"
        private const val TITLE = "title"
        private const val OWNER_ID = OWNER_ID_ATTRIBUTE
        private const val OWNER_USERNAME = "ownerUsername"
        private const val REPORTER_USERNAME = "reporterUsername"
        private const val REASON = "reason"
        private const val DETAILS = "details"
        private const val CONTENT_SNAPSHOT = "contentSnapshot"
        private const val RESOLVED_AT = "resolvedAt"
        private const val RESOLVED_BY = "resolvedBy"
        private const val RESOLUTION = "resolution"
        private const val RESOLUTION_NOTE = "resolutionNote"
    }
}
