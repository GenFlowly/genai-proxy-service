package com.genflowly.repository

import com.genflowly.DynamoDBConstants.ARCHIVED_AT_KEY
import com.genflowly.DynamoDBConstants.CODING_ITEM_KEY
import com.genflowly.DynamoDBConstants.CODING_JOBS_CONVERSATION_INDEX
import com.genflowly.DynamoDBConstants.CODING_JOBS_RUN_INDEX
import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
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
import software.amazon.awssdk.services.dynamodb.model.ConditionCheck
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DeleteRequest
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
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
 *
 * Only the job's item leads to the job's events, diff and calls, so none is stored without it: each
 * is written in a transaction that checks the item, and a deletion closes the item before it
 * removes them.
 *
 * Accounts may have jobs by the same id: what CodingJobEvents holds is kept per account and job
 * ([itemsId]), never found or written by the job id alone.
 */
class CodingAuditRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    /** The account a conversation belongs to, by its id alone, for the account that asks; null when no account has one by it. */
    private val ownerOfConversation: suspend (conversationId: String, askedBy: String) -> String?,
    private val now: () -> Instant = Instant::now,
) {

    /**
     * The runner took the job: what the step asked for. Written once; a repeat changes nothing, and
     * neither does a job whose conversation was deleted, its owner's account with it or not: it is
     * kept nowhere, whoever ran it.
     */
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
        putNewJob(customerId, item, LIVE_CONVERSATION)
    }

    /**
     * Stores the new job [item] unless its id is taken or its conversation's row, on its owner's
     * account, isn't as [conversationIs] says, all in one transaction, so no record outlives its
     * conversation's deletion. True when it stored it.
     */
    private suspend fun putNewJob(customerId: String, item: Map<String, AttributeValue>, conversationIs: String): Boolean {
        val put = Put.builder().tableName(CODING_JOBS_TABLE).item(item)
            .conditionExpression("attribute_not_exists(#j)")
            .expressionAttributeNames(mapOf("#j" to CODING_JOB_ID_KEY))
            .build()
        val conversation = item[CONVERSATION_ID_KEY]?.s()?.let { conversationId ->
            // The index that names the owner may not know a conversation that was just started: it's the caller's own.
            val owner = ownerOfConversation(conversationId, customerId) ?: customerId
            ConditionCheck.builder().tableName(CONVERSATION_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to s(owner), CONVERSATION_ID_KEY to s(conversationId)))
                .conditionExpression(conversationIs)
                .expressionAttributeNames(CONVERSATION_NAMES.filterKeys { it in conversationIs })
                .build()
        }
        return refusedOf(
            listOfNotNull(
                TransactWriteItem.builder().put(put).build(),
                conversation?.let { TransactWriteItem.builder().conditionCheck(it).build() },
            )
        ).isEmpty()
    }

    /** Makes [writes] in one transaction: none, or the places of those whose condition refused, and then nothing is written. */
    private fun refusedOf(writes: List<TransactWriteItem>): Set<Int> = try {
        dynamoDbClient.transactWriteItems(TransactWriteItemsRequest.builder().transactItems(writes).build())
        emptySet()
    } catch (e: TransactionCanceledException) {
        e.cancellationReasons().withIndex().filter { it.value.code() == "ConditionalCheckFailed" }.map { it.index }.toSet().ifEmpty { throw e }
    }

    /**
     * Stores [items] under the job, by the key its item says ([itemsId]), while that item is there and
     * open, and taken by [runnerId] when one is given; null, and nothing more is stored, once it isn't.
     * With [once] an item that is already there stays as it is; with [whole] too, one too large to store
     * takes those stored before it back. The items it stored.
     */
    private fun putUnderJob(
        customerId: String, jobId: String, items: List<Map<String, AttributeValue>>, once: Boolean, whole: Boolean = false, runnerId: String? = null,
    ): List<Map<String, AttributeValue>>? {
        val job = itemsMark(customerId, jobId).ifEmpty { return null }
        val itemsId = s(itemsId(customerId, jobId, job))
        // The item still says what it said of the key: one deleted and pushed again since may not.
        val sameKey = if (OWN_ITEMS in job) "$OWN_ITEMS = :own" else "attribute_not_exists($OWN_ITEMS)"
        val values = listOfNotNull(job[OWN_ITEMS]?.let { ":own" to it }, runnerId?.let { ":r" to s(it) }).toMap()
        val open = TransactWriteItem.builder().conditionCheck(
            ConditionCheck.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                .conditionExpression(listOfNotNull(OPEN_JOB, sameKey, runnerId?.let { "runnerId = :r" }).joinToString(" AND "))
                .expressionAttributeNames(OPEN_JOB_NAMES)
                .apply { if (values.isNotEmpty()) expressionAttributeValues(values) }
                .build()
        ).build()
        val stored = mutableListOf<Map<String, AttributeValue>>()
        try {
            for (batch in transactions(items.map { it + (CODING_JOB_ID_KEY to itemsId) })) {
                var left = batch
                do {
                    val refused = refusedOf(listOf(open) + left.map { put(it, once) })
                    if (0 in refused) return null
                    if (refused.isEmpty()) stored += left
                    left = if (refused.isEmpty()) emptyList() else left.filterIndexed { i, _ -> i + 1 !in refused }
                } while (left.isNotEmpty())
            }
        } catch (e: DynamoDbException) {
            if (whole && e.isTooLargeForDynamoDb()) deleteItems(itemsId.s(), stored.map { it.getValue(CODING_ITEM_KEY) })
            throw e
        }
        return stored
    }

    private fun put(item: Map<String, AttributeValue>, once: Boolean): TransactWriteItem = TransactWriteItem.builder().put(
        Put.builder().tableName(CODING_JOB_EVENTS_TABLE).item(item)
            .apply { if (once) conditionExpression("attribute_not_exists(#k)").expressionAttributeNames(mapOf("#k" to CODING_ITEM_KEY)) }
            .build()
    ).build()

    /** [items] in order, cut where one transaction would hold too many or, all of them being in one partition, too much. */
    private fun transactions(items: List<Map<String, AttributeValue>>): List<List<Map<String, AttributeValue>>> {
        val cut = mutableListOf<MutableList<Map<String, AttributeValue>>>()
        var bytes = 0
        for (item in items) {
            val size = item.values.sumOf { (it.s()?.toByteArray(Charsets.UTF_8)?.size ?: 0) + (it.b()?.asByteArrayUnsafe()?.size ?: 0) }
            if (cut.isEmpty() || cut.last().size == TRANSACTION_ITEMS || bytes + size > TRANSACTION_BYTES) {
                cut += mutableListOf<Map<String, AttributeValue>>()
                bytes = 0
            }
            cut.last() += item
            bytes += size
        }
        return cut
    }

    /** The items [events] are kept as, each sequence number once. */
    private fun eventItems(events: List<JsonObject>): List<Map<String, AttributeValue>> =
        events.mapNotNull { event -> (event["seq"] as? JsonPrimitive)?.intOrNull?.let { it to event } }.distinctBy { it.first }
            .map { (seq, event) -> mapOf(CODING_ITEM_KEY to eventItemKey(seq), "seq" to n(seq), "event" to s(event.toString())) }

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
        val names = OPEN_JOB_NAMES + mapOf("#runner" to "runnerId") +
            sets.mapNotNull { set -> set.substringBefore(" =").takeIf { it.startsWith("#") }?.let { it to it.removePrefix("#") } }
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                    .updateExpression("SET ${sets.joinToString(", ")}")
                    .conditionExpression("$OPEN_JOB AND #runner = :r")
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
     * account's own job, taken by this runner: null, with nothing stored, for anyone else's and for
     * one whose record was deleted.
     */
    suspend fun putEvents(customerId: String, runnerId: String, jobId: String, events: List<JsonObject>): Int? = withContext(Dispatchers.IO) {
        putUnderJob(customerId, jobId, eventItems(events), once = true, runnerId = runnerId)?.size
    }

    /**
     * The job ended: finished with its result and diff, failed with its code, or stopped. An
     * ended job stays as it ended, and a job without a record gets none: a result on its own
     * names no conversation, so its deletion would never find it. An end too large to store leaves
     * the job running, without a diff.
     */
    suspend fun recordEnd(
        customerId: String,
        jobId: String,
        status: String,
        result: JsonObject? = null,
        code: String? = null,
        params: JsonElement? = null,
    ): Unit = withContext(Dispatchers.IO) {
        val job = getJob(customerId, jobId) ?: return@withContext
        val values = mutableMapOf(":s" to s(status), ":t" to s(now().toString()), ":running" to s(RUNNING))
        val sets = mutableListOf("#status = :s", "endedAt = :t")
        fun set(name: String, value: AttributeValue) {
            values[":$name"] = value
            sets.add("#$name = :$name")
        }
        code?.let { set("errorCode", s(it)) }
        params?.let { set("errorParams", s(it.toString())) }
        var diffChunks = 0
        if (result != null) {
            result.str("finalAnswer")?.let { set("finalAnswer", s(it)) }
            (result["exitStatus"] as? JsonPrimitive)?.intOrNull?.let { set("exitStatus", n(it)) }
            for (key in listOf("usage", "git", "filesChanged")) result[key]?.let { set(key, s(it.toString())) }
            (result["diffTruncated"] as? JsonPrimitive)?.content?.let { set("diffTruncated", bool(it == "true")) }
            val diff = result.str("diff").orEmpty()
            diffChunks = putDiff(customerId, jobId, diff) ?: return@withContext
            set("diffBytes", n(diff.toByteArray(Charsets.UTF_8).size))
            set("diffChunks", n(diffChunks))
        }
        val names = mapOf("#status" to "status") + sets.drop(2).associate { set -> set.substringBefore(" =").let { it to it.removePrefix("#") } }
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                    .updateExpression("SET ${sets.joinToString(", ")}")
                    .conditionExpression("attribute_exists(#j) AND (attribute_not_exists(#status) OR #status = :running)")
                    .expressionAttributeNames(names + ("#j" to CODING_JOB_ID_KEY))
                    .expressionAttributeValues(values)
                    .build()
            )
            logger.info("Coding job $jobId of $customerId ended $status")
        } catch (_: ConditionalCheckFailedException) {
        } catch (e: DynamoDbException) {
            if (e.isTooLargeForDynamoDb()) deleteItems(itemsId(job), (0 until diffChunks).map { diffItemKey(it) })
            throw e
        }
    }

    // ─── Mac-run jobs, mirrored by the Build sync ────────────────────────────

    /**
     * The record of a job that ran on the Mac without the server (source "mac"), as the Mac
     * pushes it: written once under the account, with no claim before it; a jobId already
     * present changes nothing (false), and neither does a job of a conversation its owner deleted;
     * one the server doesn't know may still come. The record's own fields are kept as they come,
     * apart from the ones the server sets itself ([SERVER_OWNED]) and a value the table can't hold
     * (a number out of its range, an indexed id that isn't text), which is left out.
     */
    suspend fun putLocalJob(customerId: String, record: JsonObject): Boolean = withContext(Dispatchers.IO) {
        val jobId = record.str("jobId") ?: return@withContext false
        val item = buildMap {
            for ((key, value) in record) {
                if (key.isEmpty() || key in SERVER_OWNED) continue
                if (value !is JsonPrimitive) {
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
        putNewJob(customerId, item, UNDELETED_CONVERSATION).also { if (it) logger.info("Coding job $jobId of $customerId mirrored from the Mac") }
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
                .projectionExpression("#s, lastSeq").expressionAttributeNames(mapOf("#s" to "source")).consistentRead(true).build()
        ).item()
        if (job.isNullOrEmpty() || job["source"]?.s() != SOURCE_MAC) return@withContext LocalEventsResult.NotFound
        val lastSeq = job["lastSeq"]?.n()?.toIntOrNull() ?: 0
        val seqs = events.mapNotNull { (it["seq"] as? JsonPrimitive)?.intOrNull }.sorted()
        if (seqs.isEmpty()) return@withContext LocalEventsResult.Stored(emptyList())
        if (seqs.first() > lastSeq + 1) return@withContext LocalEventsResult.Gap(lastSeq + 1)
        var expected = seqs.first()
        for (seq in seqs) {
            if (seq > expected) return@withContext LocalEventsResult.Gap(expected)
            if (seq == expected) expected++
        }
        val new = eventItems(events).filter { it.getValue("seq").n().toInt() > lastSeq }.sortedBy { it.getValue("seq").n().toInt() }
        val stored = putUnderJob(customerId, jobId, new, once = true, whole = true) ?: return@withContext LocalEventsResult.NotFound
        val newLast = seqs.last()
        if (newLast > lastSeq) {
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                        .updateExpression("SET lastSeq = :l")
                        .conditionExpression("$OPEN_JOB AND (attribute_not_exists(lastSeq) OR lastSeq < :l)")
                        .expressionAttributeNames(OPEN_JOB_NAMES)
                        .expressionAttributeValues(mapOf(":l" to n(newLast)))
                        .build()
                )
            } catch (_: ConditionalCheckFailedException) {
            }
        }
        LocalEventsResult.Stored(stored.map { it.getValue("seq").n().toInt() })
    }

    /**
     * Takes back what a refused push stored of a Mac-run job: the events numbered [seqs] and, when the push
     * made the job ([before] is null), the job; else the job counts the events it had [before].
     */
    suspend fun takeBackLocal(customerId: String, jobId: String, seqs: List<Int>, before: CodingJobRecord?): Unit = withContext(NonCancellable + Dispatchers.IO) {
        deleteItems(if (before == null) ownItemsId(customerId, jobId) else itemsId(before), seqs.map { eventItemKey(it) })
        if (before == null) {
            dynamoDbClient.deleteItem { it.tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId)) }
        } else if (seqs.isNotEmpty()) {
            try {
                dynamoDbClient.updateItem {
                    it.tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId)).updateExpression("SET lastSeq = :l")
                        .conditionExpression(OPEN_JOB).expressionAttributeNames(OPEN_JOB_NAMES)
                        .expressionAttributeValues(mapOf(":l" to (before.fields["lastSeq"] ?: n(0))))
                }
            } catch (_: ConditionalCheckFailedException) {
            }
        }
    }

    /**
     * Stores a Mac-run job's diff, sent as [chunks] in order, once: a job whose diff is already
     * stored keeps it (false). One that ended before its diff came counts no chunks until then. The
     * count goes after the chunks, so a diff stored halfway is none yet, and the next push of it
     * stores it whole. Only for the account's own Mac-run job.
     */
    suspend fun putLocalDiff(customerId: String, jobId: String, chunks: List<String>): Boolean = withContext(Dispatchers.IO) {
        val job = getLocalJob(customerId, jobId)?.fields
        if (job == null || (job["diffChunks"]?.n() ?: "0") != "0") return@withContext false
        val diff = chunks.joinToString("")
        val stored = putDiff(customerId, jobId, diff) ?: return@withContext false
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                    .updateExpression("SET diffBytes = :b, diffChunks = :c")
                    .conditionExpression("$OPEN_JOB AND #s = :mac AND (attribute_not_exists(diffChunks) OR diffChunks = :none)")
                    .expressionAttributeNames(OPEN_JOB_NAMES + ("#s" to "source"))
                    .expressionAttributeValues(mapOf(
                        ":b" to n(diff.toByteArray(Charsets.UTF_8).size), ":c" to n(stored), ":mac" to s(SOURCE_MAC), ":none" to n(0),
                    ))
                    .build()
            )
            true
        } catch (_: ConditionalCheckFailedException) {
            false
        }
    }

    /** Stores the diff in chunks under the item limit; how many, or null when the job has no record any more. */
    internal fun putDiff(customerId: String, jobId: String, diff: String): Int? {
        val bytes = diff.toByteArray(Charsets.UTF_8)
        val chunks = (bytes.indices step DIFF_CHUNK_BYTES).mapIndexed { i, from ->
            mapOf(
                CODING_ITEM_KEY to diffItemKey(i),
                "data" to AttributeValue.builder().b(SdkBytes.fromByteArray(bytes.copyOfRange(from, minOf(from + DIFF_CHUNK_BYTES, bytes.size)))).build(),
            )
        }
        return putUnderJob(customerId, jobId, chunks, once = false)?.size
    }

    /**
     * Takes the job's next connector call number, or null when it has made [max] calls or has no
     * record. The count is on the job's item, so two calls at once can't both take the last one.
     */
    suspend fun reserveMcpCall(customerId: String, jobId: String, max: Int): Int? = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                    .updateExpression("ADD mcpCalls :one")
                    .conditionExpression("$OPEN_JOB AND (attribute_not_exists(mcpCalls) OR mcpCalls < :max)")
                    .expressionAttributeNames(OPEN_JOB_NAMES)
                    .expressionAttributeValues(mapOf(":one" to n(1), ":max" to n(max)))
                    .returnValues(ReturnValue.UPDATED_NEW)
                    .build()
            ).attributes()["mcpCalls"]?.n()?.toInt()
        } catch (_: ConditionalCheckFailedException) {
            null
        }
    }

    /**
     * Keeps connector call [call] as it stands: written before the call is made, and again with how
     * it went. False, and it isn't kept, when the job has no record any more.
     */
    suspend fun putMcpCall(customerId: String, jobId: String, call: Int, record: JsonObject): Boolean = withContext(Dispatchers.IO) {
        val item = mapOf(
            CODING_ITEM_KEY to s(MCP_CALL_PREFIX + call.toString().padStart(4, '0')),
            "call" to n(call), "record" to s(record.toString()),
        )
        putUnderJob(customerId, jobId, listOf(item), once = false) != null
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

    /** The job's record, or null when this account has none by that id, or one being deleted. */
    suspend fun getJob(customerId: String, jobId: String): CodingJobRecord? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId)).consistentRead(true).build()
        ).item()
        if (item.isNullOrEmpty() || item.containsKey(DELETED_AT)) null else CodingJobRecord(item)
    }

    /** Up to [limit] events of [job] after sequence number [after], oldest first, as the runner sent them. */
    suspend fun events(job: CodingJobRecord, after: Int = 0, limit: Int = 500): CodingEventPage = withContext(Dispatchers.IO) {
        val events = mutableListOf<Pair<Int, String>>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder().tableName(CODING_JOB_EVENTS_TABLE)
                .keyConditionExpression("#j = :j AND #k BETWEEN :from AND :to")
                .expressionAttributeNames(mapOf("#j" to CODING_JOB_ID_KEY, "#k" to CODING_ITEM_KEY))
                .expressionAttributeValues(mapOf(":j" to s(itemsId(job)), ":from" to eventItemKey(after + 1), ":to" to s("$EVENT_PREFIX~")))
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

    /**
     * Deletes the account's job and every event, diff chunk and call of it; false, with nothing
     * deleted, when the account has none by that id. Its item is closed first, so nothing more is
     * stored under it, and goes last, so a deletion that stops halfway is found again.
     */
    suspend fun deleteJob(customerId: String, jobId: String): Boolean = withContext(Dispatchers.IO) {
        val job = try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
                    .updateExpression("SET #closed = :t").conditionExpression("attribute_exists(#j)")
                    .expressionAttributeNames(OPEN_JOB_NAMES)
                    .expressionAttributeValues(mapOf(":t" to s(now().toString())))
                    .returnValues(ReturnValue.ALL_NEW)
                    .build()
            ).attributes()
        } catch (_: ConditionalCheckFailedException) {
            return@withContext false
        }
        val itemsId = itemsId(customerId, jobId, job)
        val keys = mutableListOf<Map<String, AttributeValue>>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder().tableName(CODING_JOB_EVENTS_TABLE)
                .keyConditionExpression("#j = :j")
                .expressionAttributeNames(mapOf("#j" to CODING_JOB_ID_KEY, "#k" to CODING_ITEM_KEY))
                .expressionAttributeValues(mapOf(":j" to s(itemsId)))
                .projectionExpression("#j, #k")
                .consistentRead(true)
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

    /** Deletes the items [keys] of what CodingJobEvents holds under [itemsId]. */
    private fun deleteItems(itemsId: String, keys: List<AttributeValue>) =
        deleteKeys(CODING_JOB_EVENTS_TABLE, keys.map { mapOf(CODING_JOB_ID_KEY to s(itemsId), CODING_ITEM_KEY to it) })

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
     * one account's key is never another's, nor a bare id. [job] is the account's row.
     */
    private fun itemsId(customerId: String, jobId: String, job: Map<String, AttributeValue>): String =
        if (job[OWN_ITEMS]?.bool() == true) ownItemsId(customerId, jobId) else jobId

    /** The [itemsId] of every job this server stores. */
    private fun ownItemsId(customerId: String, jobId: String) = "$customerId#$jobId"

    private fun itemsId(job: CodingJobRecord): String =
        itemsId(job.fields.getValue(CUSTOMER_ID_KEY).s(), job.fields.getValue(CODING_JOB_ID_KEY).s(), job.fields)

    /** What [itemsId] needs of the account's row; empty when it has no job by that id. */
    private fun itemsMark(customerId: String, jobId: String): Map<String, AttributeValue> = dynamoDbClient.getItem(
        GetItemRequest.builder().tableName(CODING_JOBS_TABLE).key(jobKey(customerId, jobId))
            .projectionExpression("$CODING_JOB_ID_KEY, $OWN_ITEMS").consistentRead(true).build()
    ).item().orEmpty()

    private fun eventItemKey(seq: Int) = s(EVENT_PREFIX + seq.toString().padStart(10, '0'))

    private fun diffItemKey(chunk: Int) = s(DIFF_PREFIX + chunk.toString().padStart(4, '0'))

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
        private val SERVER_OWNED = setOf(CUSTOMER_ID_KEY, CODING_JOB_ID_KEY, OWN_ITEMS, "source", "lastSeq", "mcpCalls", "diffBytes", "diffChunks", DELETED_AT)
        /** The record fields a table index is keyed by, which are text or absent. */
        private val INDEXED = setOf("conversationId", "runId")
        /** Set on a job's item once its deletion has begun; the item goes when everything under it is gone. */
        private const val DELETED_AT = "deletedAt"
        private const val OPEN_JOB = "attribute_exists(#j) AND attribute_not_exists(#closed)"
        private val OPEN_JOB_NAMES = mapOf("#j" to CODING_JOB_ID_KEY, "#closed" to DELETED_AT)

        /** What a new job asks of its conversation's row: a run starts in one the server has, a Mac may push the job of one it hasn't. */
        private const val UNDELETED_CONVERSATION = "attribute_not_exists(#aa)"
        private const val LIVE_CONVERSATION = "attribute_exists(#cid) AND $UNDELETED_CONVERSATION"
        private val CONVERSATION_NAMES = mapOf("#cid" to CONVERSATION_ID_KEY, "#aa" to ARCHIVED_AT_KEY)

        /** DynamoDB takes 100 writes in a transaction, the check of the job's item among them. */
        private const val TRANSACTION_ITEMS = 99
        /** Under the 1,000 write units a second one partition takes, at two for each KB. */
        private const val TRANSACTION_BYTES = 400 * 1024

        const val EVENT_PREFIX = "e#"
        const val DIFF_PREFIX = "diff#"
        const val MCP_CALL_PREFIX = "mcp#"

        /** Each diff chunk: 399 KiB of the diff, which with its keys stays under the 400 KB item limit. */
        const val DIFF_CHUNK_BYTES = 399 * 1024
    }
}
