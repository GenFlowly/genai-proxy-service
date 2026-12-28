package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CODING_ITEM_KEY
import com.genflowly.DynamoDBConstants.CODING_JOBS_CONVERSATION_INDEX
import com.genflowly.DynamoDBConstants.CODING_JOBS_RUN_INDEX
import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import mu.KLogger
import software.amazon.awssdk.core.SdkBytes
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DeleteRequest
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.WriteRequest
import java.time.Instant

/** A coding job's audit record, as its owner reads it. */
data class CodingJobRecord(val fields: Map<String, AttributeValue>)

/** A page of a job's events, oldest first, and the sequence number to read on from. */
data class CodingEventPage(val events: List<String>, val nextAfter: Int?)

/** What storing a Mac-run job's events found. */
sealed class LocalEventsResult {
    /** The numbers of the batch's events that were new. */
    data class Stored(val seqs: List<Int>) : LocalEventsResult()
    /** The batch skips numbers: the Mac sends again from [expectedSeq]. */
    data class Gap(val expectedSeq: Int) : LocalEventsResult()
    /** The account has no Mac-run job by that id. */
    data object NotFound : LocalEventsResult()
}

/**
 * The audit record of every coding job: the CodingJobs item (what ran, where, at which level, how
 * it ended) and, in CodingJobEvents, every event the runner sent, unshortened, the diff in
 * chunks, and every connector call the job made through the MCP bridge. The activity log keeps only excerpts, and the live buffer is cleared after the run.
 *
 * Every read carries the account, so another account (or a shared chat's viewer) finds nothing.
 * Accounts may have jobs by the same id: what CodingJobEvents holds is kept per account and job
 * ([itemsId]), never found or written by the job id alone.
 */
class CodingAuditRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    private val now: () -> Instant = Instant::now,
) {

    /** The runner took the job: what the step asked for. Written once; a repeat changes nothing. */
    suspend fun recordClaim(customerId: String, runnerId: String, job: JsonObject) = withContext(Dispatchers.IO) {
        val jobId = job.str("jobId") ?: return@withContext
        val settings = job["settings"] as? JsonObject
        val preferences = job["preferences"] as? JsonObject
        val item = buildMap {
            put(CUSTOMER_ID_KEY, s(customerId))
            put(CODING_JOB_ID_KEY, s(jobId))
            put(OWN_ITEMS, bool(true))
            put("runnerId", s(runnerId))
            put("status", s(RUNNING))
            put("claimedAt", s(now().toString()))
            job.str("runId")?.let { put("runId", s(it)) }
            job.str("nodeId")?.let { put("nodeId", s(it)) }
            job.str("prompt")?.let { put("prompt", s(it)) }
            for (key in listOf("agent", "model", "workspace", "maxLevel", "stepName", "agentName")) {
                settings?.str(key)?.let { put(key, s(it)) }
            }
            settings?.get("timeLimitMinutes")?.let { (it as? JsonPrimitive)?.intOrNull?.let { n -> put("timeLimitMinutes", n(n)) } }
            for (key in listOf("conversationId", "projectId", "agentId")) {
                preferences?.str(key)?.let { put(key, s(it)) }
            }
            preferences?.str("level")?.let { put("resolvedLevel", s(it)) }
            preferences?.str("source")?.let { put("resolvedFrom", s(it)) }
        }
        try {
            dynamoDbClient.putItem(
                PutItemRequest.builder().tableName(CODING_JOBS_TABLE).item(item)
                    .conditionExpression("attribute_not_exists(#j)")
                    .expressionAttributeNames(mapOf("#j" to CODING_JOB_ID_KEY))
                    .build()
            )
        } catch (_: ConditionalCheckFailedException) {
        }
    }

    /**
     * The runner is about to start the CLI: where (the local folder), which CLI version, and the
     * level it runs at with how it was approved. Only the runner that took the job writes it.
     */
    suspend fun recordStart(customerId: String, runnerId: String, jobId: String, start: JsonObject): Boolean = withContext(Dispatchers.IO) {
        val values = mutableMapOf(":r" to s(runnerId), ":t" to s(now().toString()))
        val sets = mutableListOf("startedAt = :t")
        for (key in listOf("folder", "agentVersion", "level", "model")) {
            start.str(key)?.let { values[":$key"] = s(it); sets.add("#$key = :$key") }
        }
        (start["approval"] as? JsonObject)?.let { values[":approval"] = s(it.toString()); sets.add("#approval = :approval") }
        val names = mapOf("#j" to CODING_JOB_ID_KEY, "#runner" to "runnerId") +
            sets.mapNotNull { set -> set.substringBefore(" =").takeIf { it.startsWith("#") }?.let { it to it.removePrefix("#") } }
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                    .updateExpression("SET ${sets.joinToString(", ")}")
                    .conditionExpression("attribute_exists(#j) AND #runner = :r")
                    .expressionAttributeNames(names)
                    .expressionAttributeValues(values)
                    .build()
            )
            true
        } catch (_: ConditionalCheckFailedException) {
            false
        }
    }

    /**
     * Stores each event once (a retried batch stores nothing twice); how many were new. Only for the
     * account's own job, taken by this runner: null, with nothing stored, for anyone else's.
     */
    suspend fun putEvents(customerId: String, runnerId: String, jobId: String, events: List<JsonObject>): Int? = withContext(Dispatchers.IO) {
        val job = dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                .projectionExpression("runnerId, $OWN_ITEMS").consistentRead(true).build()
        ).item()
        if (job.isNullOrEmpty() || job["runnerId"]?.s() != runnerId) return@withContext null
        val itemsId = itemsId(customerId, jobId, job)
        var stored = 0
        for (event in events) {
            val seq = (event["seq"] as? JsonPrimitive)?.intOrNull ?: continue
            try {
                dynamoDbClient.putItem(
                    PutItemRequest.builder().tableName(CODING_JOB_EVENTS_TABLE)
                        .item(eventKey(itemsId, seq) + mapOf("seq" to n(seq), "event" to s(event.toString())))
                        .conditionExpression("attribute_not_exists(#k)")
                        .expressionAttributeNames(mapOf("#k" to CODING_ITEM_KEY))
                        .build()
                )
                stored++
            } catch (_: ConditionalCheckFailedException) {
            }
        }
        stored
    }

    /**
     * The job ended: finished with its result and diff, failed with its code, or stopped. An
     * ended job stays as it ended. An end too large to store leaves the job running, without a diff.
     */
    suspend fun recordEnd(
        customerId: String,
        jobId: String,
        status: String,
        result: JsonObject? = null,
        code: String? = null,
        params: JsonElement? = null,
    ) = withContext(Dispatchers.IO) {
        val values = mutableMapOf(":s" to s(status), ":t" to s(now().toString()), ":running" to s(RUNNING))
        val sets = mutableListOf("#status = :s", "endedAt = :t")
        fun set(name: String, value: AttributeValue) {
            values[":$name"] = value
            sets.add("#$name = :$name")
        }
        code?.let { set("errorCode", s(it)) }
        params?.let { set("errorParams", s(it.toString())) }
        val job = itemsMark(customerId, jobId)
        val itemsId = itemsId(customerId, jobId, job)
        if (itemsId != jobId) set(OWN_ITEMS, bool(true))
        var diffChunks = 0
        if (result != null) {
            result.str("finalAnswer")?.let { set("finalAnswer", s(it)) }
            (result["exitStatus"] as? JsonPrimitive)?.intOrNull?.let { set("exitStatus", n(it)) }
            for (key in listOf("usage", "git", "filesChanged")) result[key]?.let { set(key, s(it.toString())) }
            (result["diffTruncated"] as? JsonPrimitive)?.content?.let { set("diffTruncated", bool(it == "true")) }
            val diff = result.str("diff").orEmpty()
            diffChunks = putDiff(itemsId, diff)
            set("diffBytes", n(diff.toByteArray(Charsets.UTF_8).size))
            set("diffChunks", n(diffChunks))
        }
        val names = mapOf("#status" to "status") + sets.drop(2).associate { set -> set.substringBefore(" =").let { it to it.removePrefix("#") } }
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                    .updateExpression("SET ${sets.joinToString(", ")}")
                    .conditionExpression("attribute_not_exists(#status) OR #status = :running")
                    .expressionAttributeNames(names)
                    .expressionAttributeValues(values)
                    .build()
            )
            logger.info("Coding job $jobId of $customerId ended $status")
        } catch (_: ConditionalCheckFailedException) {
        } catch (e: DynamoDbException) {
            if (e.isTooLargeForDynamoDb()) deleteKeys(CODING_JOB_EVENTS_TABLE, (0 until diffChunks).map { diffKey(itemsId, it) })
            throw e
        }
    }

    // ─── Mac-run jobs, mirrored by the Build sync ────────────────────────────

    /**
     * The record of a job that ran on the Mac without the server (source "mac"), as the Mac
     * pushes it: written once under the account, with no claim before it; a jobId already
     * present changes nothing (false). The record's own fields are kept as they come, apart from
     * the ones the server sets itself ([SERVER_OWNED]) and a value the table can't hold (a number
     * out of its range, an indexed id that isn't text), which is left out.
     */
    suspend fun putLocalJob(customerId: String, record: JsonObject): Boolean = withContext(Dispatchers.IO) {
        val jobId = record.str("jobId") ?: return@withContext false
        val item = buildMap {
            for ((key, value) in record) {
                if (key.isEmpty()) continue
                if (key in SERVER_OWNED || value !is JsonPrimitive) {
                    if (value is JsonObject || value is kotlinx.serialization.json.JsonArray) put(key, s(value.toString()))
                    continue
                }
                when {
                    value.isString -> value.content.takeIf { it.isNotBlank() }?.let { put(key, s(it)) }
                    key in INDEXED -> Unit
                    value.booleanOrNull != null -> put(key, bool(value.boolean))
                    else -> dynamoNumber(value.content)?.let { put(key, AttributeValue.builder().n(it.toString()).build()) }
                }
            }
            put(CUSTOMER_ID_KEY, s(customerId))
            put(CODING_JOB_ID_KEY, s(jobId))
            put(OWN_ITEMS, bool(true))
            put("source", s(SOURCE_MAC))
            put("lastSeq", n(0))
            if (record.str("status") == null) put("status", s(RUNNING))
            if (record.str("claimedAt") == null) put("claimedAt", s(record.str("startedAt") ?: now().toString()))
        }
        try {
            dynamoDbClient.putItem(
                PutItemRequest.builder().tableName(CODING_JOBS_TABLE).item(item)
                    .conditionExpression("attribute_not_exists(#j)")
                    .expressionAttributeNames(mapOf("#j" to CODING_JOB_ID_KEY))
                    .build()
            )
            logger.info("Coding job $jobId of $customerId mirrored from the Mac")
            true
        } catch (_: ConditionalCheckFailedException) {
            false
        }
    }

    /** The account's job [jobId] when the Mac ran it (source "mac"); null for any other job or account. */
    suspend fun getLocalJob(customerId: String, jobId: String): CodingJobRecord? =
        getJob(customerId, jobId)?.takeIf { it.fields["source"]?.s() == SOURCE_MAC }

    /**
     * Stores a Mac-run job's events, continuing from the ones already stored: the batch may
     * repeat stored events (a retry) but not skip past the next expected number. Each event is
     * stored once, and the job's lastSeq follows. One too large to store fails the batch, and none
     * of it stays.
     */
    suspend fun putLocalEvents(customerId: String, jobId: String, events: List<JsonObject>): LocalEventsResult = withContext(Dispatchers.IO) {
        val job = dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                .projectionExpression("#s, lastSeq, $OWN_ITEMS").expressionAttributeNames(mapOf("#s" to "source")).consistentRead(true).build()
        ).item()
        if (job.isNullOrEmpty() || job["source"]?.s() != SOURCE_MAC) return@withContext LocalEventsResult.NotFound
        val itemsId = itemsId(customerId, jobId, job)
        val lastSeq = job["lastSeq"]?.n()?.toIntOrNull() ?: 0
        val seqs = events.mapNotNull { (it["seq"] as? JsonPrimitive)?.intOrNull }.sorted()
        if (seqs.isEmpty()) return@withContext LocalEventsResult.Stored(emptyList())
        if (seqs.first() > lastSeq + 1) return@withContext LocalEventsResult.Gap(lastSeq + 1)
        var expected = seqs.first()
        for (seq in seqs) {
            if (seq > expected) return@withContext LocalEventsResult.Gap(expected)
            if (seq == expected) expected++
        }
        val stored = mutableListOf<Int>()
        for (event in events.sortedBy { (it["seq"] as? JsonPrimitive)?.intOrNull ?: 0 }) {
            val seq = (event["seq"] as? JsonPrimitive)?.intOrNull ?: continue
            if (seq <= lastSeq) continue
            try {
                dynamoDbClient.putItem(
                    PutItemRequest.builder().tableName(CODING_JOB_EVENTS_TABLE)
                        .item(eventKey(itemsId, seq) + mapOf("seq" to n(seq), "event" to s(event.toString())))
                        .conditionExpression("attribute_not_exists(#k)")
                        .expressionAttributeNames(mapOf("#k" to CODING_ITEM_KEY))
                        .build()
                )
                stored += seq
            } catch (_: ConditionalCheckFailedException) {
            } catch (e: DynamoDbException) {
                if (e.isTooLargeForDynamoDb()) deleteKeys(CODING_JOB_EVENTS_TABLE, stored.map { eventKey(itemsId, it) })
                throw e
            }
        }
        val newLast = seqs.last()
        val own = itemsId != jobId
        if (newLast > lastSeq) {
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                        .updateExpression(if (own) "SET lastSeq = :l, $OWN_ITEMS = :own" else "SET lastSeq = :l")
                        .conditionExpression("attribute_not_exists(lastSeq) OR lastSeq < :l")
                        .expressionAttributeValues(mapOf(":l" to n(newLast)) + if (own) mapOf(":own" to bool(true)) else emptyMap())
                        .build()
                )
            } catch (_: ConditionalCheckFailedException) {
            }
        }
        LocalEventsResult.Stored(stored)
    }

    /**
     * Takes back what a refused push stored of a Mac-run job: the events numbered [seqs] and, when the push
     * made the job ([before] is null), the job; else the job counts the events it had [before].
     */
    suspend fun takeBackLocal(customerId: String, jobId: String, seqs: List<Int>, before: CodingJobRecord?): Unit = withContext(NonCancellable + Dispatchers.IO) {
        val itemsId = itemsId(customerId, jobId, before?.fields.orEmpty())
        deleteKeys(CODING_JOB_EVENTS_TABLE, seqs.map { eventKey(itemsId, it) })
        if (before == null) {
            dynamoDbClient.deleteItem { it.tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId)) }
        } else if (seqs.isNotEmpty()) {
            dynamoDbClient.updateItem {
                it.tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId)).updateExpression("SET lastSeq = :l")
                    .conditionExpression("attribute_exists(#j)").expressionAttributeNames(mapOf("#j" to CODING_JOB_ID_KEY))
                    .expressionAttributeValues(mapOf(":l" to (before.fields["lastSeq"] ?: n(0))))
            }
        }
    }

    /**
     * Stores a Mac-run job's diff, sent as [chunks] in order, once: a job whose diff is already
     * stored keeps it (false). Only for the account's own Mac-run job.
     */
    suspend fun putLocalDiff(customerId: String, jobId: String, chunks: List<String>): Boolean = withContext(Dispatchers.IO) {
        val diff = chunks.joinToString("")
        val job = try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                    .updateExpression("SET diffBytes = :b, diffChunks = :c")
                    .conditionExpression("attribute_exists(#j) AND #s = :mac AND attribute_not_exists(diffChunks)")
                    .expressionAttributeNames(mapOf("#j" to CODING_JOB_ID_KEY, "#s" to "source"))
                    .expressionAttributeValues(mapOf(
                        ":b" to n(diff.toByteArray(Charsets.UTF_8).size), ":c" to n(if (diff.isEmpty()) 0 else (diff.toByteArray(Charsets.UTF_8).size + DIFF_CHUNK_BYTES - 1) / DIFF_CHUNK_BYTES),
                        ":mac" to s(SOURCE_MAC),
                    ))
                    .returnValues(ReturnValue.ALL_NEW)
                    .build()
            ).attributes()
        } catch (_: ConditionalCheckFailedException) {
            return@withContext false
        }
        putDiff(itemsId(customerId, jobId, job), diff)
        true
    }

    /** Stores the diff in chunks under the item limit; how many. */
    private fun putDiff(itemsId: String, diff: String): Int {
        val bytes = diff.toByteArray(Charsets.UTF_8)
        if (bytes.isEmpty()) return 0
        val chunks = (bytes.indices step DIFF_CHUNK_BYTES).map { bytes.copyOfRange(it, minOf(it + DIFF_CHUNK_BYTES, bytes.size)) }
        chunks.forEachIndexed { i, chunk ->
            dynamoDbClient.putItem(
                PutItemRequest.builder().tableName(CODING_JOB_EVENTS_TABLE)
                    .item(diffKey(itemsId, i) + ("data" to AttributeValue.builder().b(SdkBytes.fromByteArray(chunk)).build()))
                    .build()
            )
        }
        return chunks.size
    }

    /**
     * Takes the job's next connector call number, or null when it has made [max] calls. The count
     * is on the job's item, so two calls at once can't both take the last one.
     */
    suspend fun reserveMcpCall(customerId: String, jobId: String, max: Int): Int? = withContext(Dispatchers.IO) {
        val own = itemsId(customerId, jobId, itemsMark(customerId, jobId)) != jobId
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                    .updateExpression(if (own) "SET $OWN_ITEMS = :own ADD mcpCalls :one" else "ADD mcpCalls :one")
                    .conditionExpression("attribute_not_exists(mcpCalls) OR mcpCalls < :max")
                    .expressionAttributeValues(mapOf(":one" to n(1), ":max" to n(max)) + if (own) mapOf(":own" to bool(true)) else emptyMap())
                    .returnValues(ReturnValue.UPDATED_NEW)
                    .build()
            ).attributes()["mcpCalls"]?.n()?.toInt()
        } catch (_: ConditionalCheckFailedException) {
            null
        }
    }

    /** Keeps connector call [call] as it stands: written before the call is made, and again with how it went. */
    suspend fun putMcpCall(customerId: String, jobId: String, call: Int, record: JsonObject): Unit = withContext(Dispatchers.IO) {
        val itemsId = itemsId(customerId, jobId, itemsMark(customerId, jobId))
        dynamoDbClient.putItem(
            PutItemRequest.builder().tableName(CODING_JOB_EVENTS_TABLE)
                .item(mapOf(CODING_JOB_ID_KEY to s(itemsId), CODING_ITEM_KEY to s(MCP_CALL_PREFIX + call.toString().padStart(4, '0')),
                    "call" to n(call), "record" to s(record.toString())))
                .build()
        )
        Unit
    }

    /** The connector calls of [job], in the order they were made. */
    suspend fun mcpCalls(job: CodingJobRecord): List<String> = withContext(Dispatchers.IO) {
        val calls = mutableListOf<String>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder().tableName(CODING_JOB_EVENTS_TABLE)
                .keyConditionExpression("#j = :j AND begins_with(#k, :m)")
                .expressionAttributeNames(mapOf("#j" to CODING_JOB_ID_KEY, "#k" to CODING_ITEM_KEY))
                .expressionAttributeValues(mapOf(":j" to s(itemsId(job)), ":m" to s(MCP_CALL_PREFIX)))
            if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
            val page = dynamoDbClient.query(builder.build())
            page.items().forEach { calls.add(it.getValue("record").s()) }
            startKey = if (page.hasLastEvaluatedKey()) page.lastEvaluatedKey() else null
        } while (!startKey.isNullOrEmpty())
        calls
    }

    /** The job's record, or null when this account has none by that id. */
    suspend fun getJob(customerId: String, jobId: String): CodingJobRecord? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId)).consistentRead(true).build()
        ).item()
        if (item.isNullOrEmpty()) null else CodingJobRecord(item)
    }

    /** Up to [limit] events of [job] after sequence number [after], oldest first, as the runner sent them. */
    suspend fun events(job: CodingJobRecord, after: Int = 0, limit: Int = 500): CodingEventPage = withContext(Dispatchers.IO) {
        val events = mutableListOf<Pair<Int, String>>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder().tableName(CODING_JOB_EVENTS_TABLE)
                .keyConditionExpression("#j = :j AND #k BETWEEN :from AND :to")
                .expressionAttributeNames(mapOf("#j" to CODING_JOB_ID_KEY, "#k" to CODING_ITEM_KEY))
                .expressionAttributeValues(mapOf(":j" to s(itemsId(job)), ":from" to eventKey(itemsId(job), after + 1).getValue(CODING_ITEM_KEY), ":to" to s("$EVENT_PREFIX~")))
                .limit(limit - events.size)
            if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
            val page = dynamoDbClient.query(builder.build())
            page.items().forEach { events.add(it.getValue("seq").n().toInt() to it.getValue("event").s()) }
            startKey = if (page.hasLastEvaluatedKey()) page.lastEvaluatedKey() else null
        } while (!startKey.isNullOrEmpty() && events.size < limit)
        CodingEventPage(events.map { it.second }, if (events.size >= limit) events.last().first else null)
    }

    /** The diff of [job], byte for byte as the runner sent it ("" when it sent none). */
    suspend fun diff(job: CodingJobRecord): String = withContext(Dispatchers.IO) {
        val out = java.io.ByteArrayOutputStream()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder().tableName(CODING_JOB_EVENTS_TABLE)
                .keyConditionExpression("#j = :j AND begins_with(#k, :d)")
                .expressionAttributeNames(mapOf("#j" to CODING_JOB_ID_KEY, "#k" to CODING_ITEM_KEY))
                .expressionAttributeValues(mapOf(":j" to s(itemsId(job)), ":d" to s(DIFF_PREFIX)))
            if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
            val page = dynamoDbClient.query(builder.build())
            page.items().forEach { out.write(it.getValue("data").b().asByteArray()) }
            startKey = if (page.hasLastEvaluatedKey()) page.lastEvaluatedKey() else null
        } while (!startKey.isNullOrEmpty())
        out.toString(Charsets.UTF_8)
    }

    /** Deletes the account's job with its events, diff and connector calls; true when there was a job. */
    suspend fun deleteJob(customerId: String, jobId: String): Boolean = withContext(Dispatchers.IO) {
        val itemsId = itemsId(customerId, jobId, itemsMark(customerId, jobId))
        val keys = mutableListOf<Map<String, AttributeValue>>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder().tableName(CODING_JOB_EVENTS_TABLE)
                .keyConditionExpression("#j = :j")
                .expressionAttributeNames(mapOf("#j" to CODING_JOB_ID_KEY, "#k" to CODING_ITEM_KEY))
                .expressionAttributeValues(mapOf(":j" to s(itemsId)))
                .projectionExpression("#j, #k")
            if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
            val page = dynamoDbClient.query(builder.build())
            keys.addAll(page.items())
            startKey = if (page.hasLastEvaluatedKey()) page.lastEvaluatedKey() else null
        } while (!startKey.isNullOrEmpty())
        deleteKeys(CODING_JOB_EVENTS_TABLE, keys)
        val old = dynamoDbClient.deleteItem { it.tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId)).returnValues("ALL_OLD") }.attributes()
        !old.isNullOrEmpty()
    }

    /**
     * Deletes the jobs a conversation's runs made, for its owner's deletion; how many. Every
     * account's: someone the chat was shared with to edit keeps their runs' records under their
     * own account. Conversation ids are ours, and a chat's runs start only for someone who may
     * edit it, so the id names only that chat's jobs.
     */
    suspend fun deleteJobsOfConversation(conversationId: String): Int =
        deleteJobsByIndex(null, CODING_JOBS_CONVERSATION_INDEX, "conversationId", conversationId)

    /** Deletes [customerId]'s jobs of a run (a Try it run's); how many. */
    suspend fun deleteJobsOfRun(customerId: String, runId: String): Int =
        deleteJobsByIndex(customerId, CODING_JOBS_RUN_INDEX, "runId", runId)

    /** Deletes every job of the account, for the account purge; how many. */
    suspend fun deleteAll(customerId: String): Int {
        val ids = withContext(Dispatchers.IO) {
            val ids = mutableListOf<String>()
            var startKey: Map<String, AttributeValue>? = null
            do {
                val builder = QueryRequest.builder().tableName(CODING_JOBS_TABLE)
                    .keyConditionExpression("#c = :c")
                    .expressionAttributeNames(mapOf("#c" to CUSTOMER_ID_KEY, "#j" to CODING_JOB_ID_KEY))
                    .expressionAttributeValues(mapOf(":c" to s(customerId)))
                    .projectionExpression("#j")
                if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
                val page = dynamoDbClient.query(builder.build())
                page.items().forEach { ids.add(it.getValue(CODING_JOB_ID_KEY).s()) }
                startKey = if (page.hasLastEvaluatedKey()) page.lastEvaluatedKey() else null
            } while (!startKey.isNullOrEmpty())
            ids
        }
        ids.forEach { deleteJob(customerId, it) }
        return ids.size
    }

    /** Deletes the jobs the index finds under [value]: [customerId]'s, or every account's when null. */
    private suspend fun deleteJobsByIndex(customerId: String?, index: String, attribute: String, value: String): Int {
        val jobs = withContext(Dispatchers.IO) {
            val jobs = mutableListOf<Pair<String, String>>()
            var startKey: Map<String, AttributeValue>? = null
            do {
                val builder = QueryRequest.builder().tableName(CODING_JOBS_TABLE).indexName(index)
                    .keyConditionExpression("#a = :v")
                    .expressionAttributeNames(mapOf("#a" to attribute))
                    .expressionAttributeValues(mapOf(":v" to s(value)))
                if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
                val page = dynamoDbClient.query(builder.build())
                page.items().forEach { item ->
                    val owner = item[CUSTOMER_ID_KEY]?.s() ?: return@forEach
                    if (customerId == null || owner == customerId) jobs.add(owner to item.getValue(CODING_JOB_ID_KEY).s())
                }
                startKey = if (page.hasLastEvaluatedKey()) page.lastEvaluatedKey() else null
            } while (!startKey.isNullOrEmpty())
            jobs
        }
        jobs.forEach { (owner, jobId) -> deleteJob(owner, jobId) }
        if (jobs.isNotEmpty()) logger.info("Deleted ${jobs.size} coding job(s) of $attribute $value for ${customerId ?: "every account"}")
        return jobs.size
    }

    private fun deleteKeys(table: String, keys: List<Map<String, AttributeValue>>) {
        keys.chunked(25).forEach { batch ->
            var pending: Map<String, List<WriteRequest>> = mapOf(table to batch.map { WriteRequest.builder().deleteRequest(DeleteRequest.builder().key(it).build()).build() })
            while (pending.isNotEmpty()) {
                pending = dynamoDbClient.batchWriteItem(BatchWriteItemRequest.builder().requestItems(pending).build()).unprocessedItems()
            }
        }
    }

    private fun jobKey(customerId: String, jobId: String) = mapOf(CUSTOMER_ID_KEY to s(customerId), CODING_JOB_ID_KEY to s(jobId))

    /**
     * The CodingJobEvents key of the job's events, diff and connector calls: the account's own.
     * Only a job stored without [OWN_ITEMS] has them by the bare job id. A job id holds no "#", so
     * one account's key is never another's, nor a bare id. [job] is the account's row, empty when
     * it has none yet.
     */
    private fun itemsId(customerId: String, jobId: String, job: Map<String, AttributeValue>): String =
        if (job.isEmpty() || job[OWN_ITEMS]?.bool() == true) "$customerId#$jobId" else jobId

    private fun itemsId(job: CodingJobRecord): String =
        itemsId(job.fields.getValue(CUSTOMER_ID_KEY).s(), job.fields.getValue(CODING_JOB_ID_KEY).s(), job.fields)

    /**
     * What [itemsId] needs of the account's row; empty when it has no job by that id. A write that can
     * create the row (the row may be deleted meanwhile) sets [OWN_ITEMS] on it, unless the job has its
     * items by the bare id.
     */
    private fun itemsMark(customerId: String, jobId: String): Map<String, AttributeValue> = dynamoDbClient.getItem(
        GetItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
            .projectionExpression("$CODING_JOB_ID_KEY, $OWN_ITEMS").consistentRead(true).build()
    ).item().orEmpty()

    private fun eventKey(itemsId: String, seq: Int) =
        mapOf(CODING_JOB_ID_KEY to s(itemsId), CODING_ITEM_KEY to s(EVENT_PREFIX + seq.toString().padStart(10, '0')))

    private fun diffKey(itemsId: String, chunk: Int) =
        mapOf(CODING_JOB_ID_KEY to s(itemsId), CODING_ITEM_KEY to s(DIFF_PREFIX + chunk.toString().padStart(4, '0')))

    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Int) = AttributeValue.builder().n(value.toString()).build()
    private fun bool(value: Boolean) = AttributeValue.builder().bool(value).build()

    companion object {
        const val RUNNING = "running"
        /** The source of a job the Mac ran without the server, mirrored by the Build sync. */
        const val SOURCE_MAC = "mac"
        /** Marks a job whose events, diff and connector calls are kept under the account's own key. */
        const val OWN_ITEMS = "ownItems"
        /** Record fields the server sets itself on a mirrored job. */
        private val SERVER_OWNED = setOf(CUSTOMER_ID_KEY, CODING_JOB_ID_KEY, OWN_ITEMS, "source", "lastSeq", "mcpCalls", "diffBytes", "diffChunks")
        /** The record fields a table index is keyed by, which are text or absent. */
        private val INDEXED = setOf("conversationId", "runId")
        const val EVENT_PREFIX = "e#"
        const val DIFF_PREFIX = "diff#"
        const val MCP_CALL_PREFIX = "mcp#"

        /** Each diff chunk: 399 KiB of the diff, which with its keys stays under the 400 KB item limit. */
        const val DIFF_CHUNK_BYTES = 399 * 1024
    }
}
