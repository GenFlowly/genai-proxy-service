package com.genflowly.repository

import com.genflowly.DynamoDBConstants.AGENT_TEST_RUNS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.RUN_KEY
import com.genflowly.models.api.SavedTestRun
import com.genflowly.models.api.SavedTestRunDetail
import com.genflowly.providers.S3Provider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest

/**
 * The agent editor's saved test runs, kept until deleted: a row per run in
 * AgentTestRuns (what the list shows) and its record, the response with every
 * step's output, in the attachments bucket (it can outgrow a DynamoDB item).
 */
class AgentTestRunRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val s3: S3Provider,
    private val logger: KLogger,
    /**
     * Starts deleting the coding records of a run being deleted (its jobs' audit records and the
     * retrieval server's copies), retried until done:
     * [com.genflowly.service.ContentDeletionService.requestTestRunDeletion]. Throws if it can't.
     */
    private val deleteCodingRecords: (suspend (customerId: String, runId: String) -> Unit)? = null,
) {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    /** Saves [detail] as one of [customerId]'s runs of its agent; the record first, so a listed run always has one. */
    suspend fun save(customerId: String, detail: SavedTestRunDetail) {
        val run = detail.run
        s3.putText(recordKey(customerId, run.graphId, run.id), json.encodeToString(SavedTestRunDetail.serializer(), detail))
        withContext(Dispatchers.IO) {
            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(AGENT_TEST_RUNS_TABLE)
                    .item(
                        mapOf(
                            CUSTOMER_ID_KEY to s(customerId),
                            RUN_KEY to s(runKey(run.graphId, run.id)),
                            RUN to s(json.encodeToString(SavedTestRun.serializer(), run)),
                        )
                    )
                    .build()
            )
        }
        logger.info { "Saved test run ${run.id} of agent ${run.graphId} for $customerId" }
    }

    /** [customerId]'s runs of [graphId], newest first. */
    suspend fun list(customerId: String, graphId: String): List<SavedTestRun> = withContext(Dispatchers.IO) {
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(AGENT_TEST_RUNS_TABLE)
                .keyConditionExpression("#c = :c AND begins_with(#k, :p)")
                .expressionAttributeNames(mapOf("#c" to CUSTOMER_ID_KEY, "#k" to RUN_KEY))
                .expressionAttributeValues(mapOf(":c" to s(customerId), ":p" to s("$graphId#")))
                .scanIndexForward(false)
                .build()
        ).items().mapNotNull { item -> item[RUN]?.s()?.let { runCatching { json.decodeFromString(SavedTestRun.serializer(), it) }.getOrNull() } }
    }

    /** One run with its record; null when it isn't [customerId]'s. */
    suspend fun get(customerId: String, graphId: String, id: String): SavedTestRunDetail? {
        val listed = withContext(Dispatchers.IO) {
            dynamoDbClient.getItem(
                GetItemRequest.builder().tableName(AGENT_TEST_RUNS_TABLE).key(key(customerId, graphId, id)).build()
            ).item()?.takeIf { it.isNotEmpty() }
        } ?: return null
        val record = s3.getText(recordKey(customerId, graphId, id)) ?: return null
        return runCatching { json.decodeFromString(SavedTestRunDetail.serializer(), record) }
            .onFailure { logger.warn { "Test run $id of $graphId can't be read: ${it.message}" } }
            .getOrNull()
            ?.takeIf { listed[RUN] != null }
    }

    /**
     * Deletes one run; false when there was none. Its coding records' deletion is recorded first,
     * so when that fails nothing is deleted and the caller can try again.
     */
    suspend fun delete(customerId: String, graphId: String, id: String): Boolean {
        if (deleteCodingRecords != null && exists(customerId, graphId, id)) requestCodingDeletion(customerId, listOf(id))
        val existed = withContext(Dispatchers.IO) {
            dynamoDbClient.deleteItem(
                DeleteItemRequest.builder()
                    .tableName(AGENT_TEST_RUNS_TABLE)
                    .key(key(customerId, graphId, id))
                    .returnValues("ALL_OLD")
                    .build()
            ).attributes()?.isNotEmpty() == true
        }
        if (s3.isConfigured) s3.deleteObjects(listOf(recordKey(customerId, graphId, id)))
        return existed
    }

    /** Deletes every run [customerId] has of [graphId], coding records first as for one run; how many there were. */
    suspend fun deleteAll(customerId: String, graphId: String): Int {
        val ids = list(customerId, graphId).map { it.id }
        requestCodingDeletion(customerId, ids)
        ids.forEach { id ->
            withContext(Dispatchers.IO) {
                dynamoDbClient.deleteItem(
                    DeleteItemRequest.builder().tableName(AGENT_TEST_RUNS_TABLE).key(key(customerId, graphId, id)).build()
                )
            }
        }
        if (s3.isConfigured) s3.deleteObjects(s3.listKeys(recordPrefix(customerId, graphId)))
        return ids.size
    }

    private suspend fun exists(customerId: String, graphId: String, id: String): Boolean = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(AGENT_TEST_RUNS_TABLE).key(key(customerId, graphId, id))
                .projectionExpression("#k").expressionAttributeNames(mapOf("#k" to RUN_KEY)).build()
        ).item()?.isNotEmpty() == true
    }

    /** A run's id is "<startedAt>#<runId>"; its coding jobs are found by the run. */
    private suspend fun requestCodingDeletion(customerId: String, ids: List<String>) {
        val request = deleteCodingRecords ?: return
        ids.map { it.substringAfter('#') }.filter { it.isNotBlank() }.distinct().forEach { runId -> request(customerId, runId) }
    }

    private fun key(customerId: String, graphId: String, id: String) =
        mapOf(CUSTOMER_ID_KEY to s(customerId), RUN_KEY to s(runKey(graphId, id)))

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    companion object {
        private const val RUN = "run"

        fun runKey(graphId: String, id: String) = "$graphId#$id"

        fun recordPrefix(customerId: String, graphId: String) = "customers/$customerId/agent-runs/$graphId/"

        /** The run's record; [id] is "<startedAt>#<runId>", so its run id names the file. */
        fun recordKey(customerId: String, graphId: String, id: String) =
            "${recordPrefix(customerId, graphId)}${id.substringAfterLast('#')}.json"
    }
}
