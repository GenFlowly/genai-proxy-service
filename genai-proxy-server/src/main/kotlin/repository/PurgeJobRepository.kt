package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.Update
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

enum class PurgeJobType {
    ACCOUNT, CONVERSATION, NOTE, TEST_RUN,
    /** What still shows or finds one deleted memory ([com.genflowly.service.MemoryCleanup]). */
    MEMORY,
    /** The rest of "forget everything", asked for at the time its itemId is: the runs up to then. */
    MEMORY_RUNS,
    /** The vectors of all of an account's deleted memories ([PurgeJob.memoryIds]) whose vector DB couldn't be reached: one job for them all. */
    MEMORY_VECTORS,
    /**
     * People still to be told that an instruction or a part changed ([com.genflowly.service.ItemReaders]). Its
     * itemId is the item's id, "#" and when it changed; its customerId whom to tell, or System for everyone who has it.
     */
    READERS,
    /** One event the index-events queue doesn't have yet ([com.genflowly.service.IndexEvents]); its itemId is the event's subject. Its row goes once it is sent. */
    INDEX_EVENT,
}

/**
 * One deletion in progress, as a PurgeJobs row: a whole account, or one
 * conversation, note, test run or memory ([itemId] is its conversationId, noteKey,
 * run id or memory id). It holds ids only, never a text of the customer's. [stage]
 * is the last stage that completed. Account jobs also carry the login and
 * username to remove ([sub], [client], [username]), and a conversation job
 * carries the conversation it was forked from ([parentId]): its row is gone
 * by the time its files are deleted, and files are shared along forks.
 * [keptFileKeys] are the files it kept because another conversation still
 * used them, for the final sweep to check again. The login and username are
 * dropped from the row once the job finishes.
 */
data class PurgeJob(
    val type: PurgeJobType,
    val customerId: String,
    val itemId: String? = null,
    val requestedAt: Instant,
    val stage: Int = 0,
    val attempts: Int = 0,
    /** When the job may next be claimed; null once it is done. */
    val dueAt: String? = null,
    val sub: String? = null,
    val client: String? = null,
    val username: String? = null,
    val parentId: String? = null,
    val keptFileKeys: Set<String> = emptySet(),
    /**
     * Steps done out of the order the recorded [stage] counts (the account
     * purge's files, login and credentials, before the vectors), so the
     * stage still means what code from before that order reads it as.
     */
    val steps: Set<String> = emptySet(),
    /** An admin waived the vectors: the vector DB holding them is gone for good, so the job ends without them. */
    val vectorsWaived: Boolean = false,
    /** Where a deleted memory was shown: its history names them, and goes before the job's last look. */
    val conversationIds: Set<String> = emptySet(),
    val runIds: Set<String> = emptySet(),
    /** What a [PurgeJobType.MEMORY_VECTORS] job has left to do. */
    val memoryIds: Set<String> = emptySet(),
) {
    val jobKey: String get() = PurgeJobRepository.jobKey(type, customerId, itemId)
}

/** The job was asked for again while an attempt ran: what is there now is the new request's, and that attempt ends. */
class PurgeJobReplacedException(jobKey: String) : Exception("Deletion job $jobKey was asked for again")

/**
 * Deletion jobs in the PurgeJobs table. What an attempt records is conditional on the request it runs
 * ([PurgeJob.requestedAt]); @throws PurgeJobReplacedException when that is no longer the row's. Pending jobs carry the constant
 * pendingShard attribute, so the sparse pending-purge-index holds exactly the
 * jobs still to run, ordered by dueAt.
 */
class PurgeJobRepository(private val dynamoDbClient: DynamoDbClient) {

    /** Stores [job] unless one already exists under its key. Returns true when it stored it. */
    suspend fun createIfAbsent(job: PurgeJob, dueAt: Instant): Boolean = create(job, dueAt, restartFinished = false)

    /**
     * Stores [job] unless one still to finish exists under its key; it replaces a finished one, so
     * whatever came back since is deleted too. One conditional write: of any requests at once, on
     * any instance, one gets true and starts the job. Vectors an admin waived of a conversation stay
     * waived: it gets no new ones once it was deleted, and the vector DB that held them is still gone.
     */
    suspend fun createOrRestart(job: PurgeJob, dueAt: Instant): Boolean = create(job, dueAt, restartFinished = true)

    private suspend fun create(job: PurgeJob, dueAt: Instant, restartFinished: Boolean): Boolean = withContext(Dispatchers.IO) {
        val finished = if (restartFinished) row(job.jobKey) else null
        if (finished != null && finished[STATE]?.s() != STATE_DONE) return@withContext false
        val item = buildMap {
            if (job.type == PurgeJobType.CONVERSATION) putAll(finished.orEmpty().filterKeys { it in WAIVER })
            putAll(newRow(job, dueAt))
        }
        try {
            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(TABLE)
                    .item(item)
                    .apply {
                        if (restartFinished) {
                            conditionExpression("attribute_not_exists($JOB_KEY) OR #state = :done")
                            expressionAttributeNames(mapOf("#state" to STATE))
                            expressionAttributeValues(mapOf(":done" to s(STATE_DONE)))
                        } else conditionExpression("attribute_not_exists($JOB_KEY)")
                    }
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /** Stores [job], in the place of one of the same key. */
    suspend fun store(job: PurgeJob, dueAt: Instant): Unit = withContext(Dispatchers.IO) {
        dynamoDbClient.transactWriteItems { it.transactItems(put(job, dueAt)) }
    }

    /** [store] in one write with [together]; false when a condition of that refuses it, and then nothing is stored. */
    suspend fun storeWith(job: PurgeJob, dueAt: Instant, together: TransactWriteItem): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.transactWriteItems { it.transactItems(put(job, dueAt), together) }
            true
        } catch (e: TransactionCanceledException) {
            if (e.cancellationReasons().any { it.code() == "ConditionalCheckFailed" }) false else throw e
        }
    }

    suspend fun get(type: PurgeJobType, customerId: String, itemId: String? = null): PurgeJob? =
        withContext(Dispatchers.IO) {
            row(jobKey(type, customerId, itemId))?.let(::toJob)
        }

    private fun row(jobKey: String): Map<String, AttributeValue>? = dynamoDbClient.getItem(
        GetItemRequest.builder()
            .tableName(TABLE)
            .key(mapOf(JOB_KEY to s(jobKey)))
            .consistentRead(true)
            .build()
    ).item()?.takeIf { it.isNotEmpty() }

    /** Pending jobs whose dueAt has passed, oldest first; one of a type this server doesn't know, or that isn't [wanted], takes no other's place. */
    suspend fun dueJobs(now: Instant, limit: Int, wanted: (PurgeJob) -> Boolean = { true }): List<PurgeJob> = withContext(Dispatchers.IO) {
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(TABLE)
                .indexName(INDEX)
                .keyConditionExpression("$PENDING_SHARD = :shard AND $DUE_AT <= :now")
                .expressionAttributeValues(mapOf(":shard" to s(PENDING), ":now" to s(now.toString())))
                .limit(limit)
                .build()
        ).items().asSequence().mapNotNull(::toJob).filter(wanted).take(limit).toList()
    }

    /**
     * Claims the job for one attempt: bumps attempts and moves dueAt to
     * [leaseUntil], so no other instance runs it meanwhile and a crash hands
     * it to the next sweep. Conditional on the dueAt the caller read. Returns
     * the claimed job, or null when another instance claimed it first or it
     * finished.
     */
    suspend fun claim(job: PurgeJob, leaseUntil: Instant): PurgeJob? = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(TABLE)
                    .key(mapOf(JOB_KEY to s(job.jobKey)))
                    .updateExpression("SET $ATTEMPTS = $ATTEMPTS + :one, $DUE_AT = :lease")
                    .conditionExpression("attribute_exists($PENDING_SHARD) AND $DUE_AT = :seen")
                    .expressionAttributeValues(
                        mapOf(":one" to n(1), ":lease" to s(leaseUntil.toString()), ":seen" to s(job.dueAt ?: ""))
                    )
                    .returnValues(ReturnValue.ALL_NEW)
                    .build()
            ).attributes()?.let(::toJob)
        } catch (e: ConditionalCheckFailedException) {
            null
        }
    }

    /** Records that [stage] completed and extends the lease to [leaseUntil]. */
    suspend fun recordStage(job: PurgeJob, stage: Int, leaseUntil: Instant) =
        update(job, "SET $STAGE = :stage, $DUE_AT = :lease", mapOf(":stage" to n(stage), ":lease" to s(leaseUntil.toString())))

    /** Adds [keys] to the files the job kept because another conversation still used them. */
    suspend fun recordKeptFiles(job: PurgeJob, keys: Set<String>) {
        if (keys.isEmpty()) return
        update(job, "ADD $KEPT_FILE_KEYS :k", mapOf(":k" to AttributeValue.builder().ss(keys).build()))
    }

    /** Removes [keys] from the files the job kept, once they are deleted. */
    suspend fun forgetKeptFiles(job: PurgeJob, keys: Set<String>) {
        if (keys.isEmpty()) return
        update(job, "DELETE $KEPT_FILE_KEYS :k", mapOf(":k" to AttributeValue.builder().ss(keys).build()))
    }

    /** Records that [step] is done ([PurgeJob.steps]). */
    suspend fun recordStep(job: PurgeJob, step: String) =
        update(job, "ADD $STEPS :s", mapOf(":s" to AttributeValue.builder().ss(step).build()))

    /** Keeps where the memory was shown ([PurgeJob.conversationIds]). */
    suspend fun recordPlaces(job: PurgeJob, conversationIds: Set<String>, runIds: Set<String>) {
        val sets = mapOf(CONVERSATION_IDS to conversationIds, RUN_IDS to runIds).filterValues { it.isNotEmpty() }
        if (sets.isEmpty()) return
        update(job, "ADD " + sets.keys.joinToString { "$it :$it" }, sets.entries.associate { (name, ids) -> ":$name" to AttributeValue.fromSs(ids.toList()) })
    }

    /**
     * Leaves the vectors of [memoryId] to [customerId]'s one [PurgeJobType.MEMORY_VECTORS] job, due at [now].
     * False when that has [MAX_MEMORY_IDS] already.
     */
    suspend fun leaveVectors(customerId: String, memoryId: String, now: Instant): Boolean = withContext(Dispatchers.IO) {
        val job = PurgeJob(PurgeJobType.MEMORY_VECTORS, customerId, requestedAt = now)
        val id = AttributeValue.fromSs(listOf(memoryId))
        repeat(LEAVE_ATTEMPTS) {
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(TABLE)
                        .key(mapOf(JOB_KEY to s(job.jobKey)))
                        .updateExpression("ADD $MEMORY_IDS :id SET $DUE_AT = :now")
                        .conditionExpression("attribute_exists($PENDING_SHARD) AND (attribute_not_exists($MEMORY_IDS) OR size($MEMORY_IDS) < :max)")
                        .expressionAttributeValues(mapOf(":id" to id, ":now" to s(now.toString()), ":max" to n(MAX_MEMORY_IDS)))
                        .build()
                )
                return@withContext true
            } catch (_: ConditionalCheckFailedException) {
            }
            try {
                dynamoDbClient.putItem(
                    PutItemRequest.builder().tableName(TABLE).item(newRow(job, now) + (MEMORY_IDS to id))
                        .conditionExpression("attribute_not_exists($PENDING_SHARD)").build()
                )
                return@withContext true
            } catch (_: ConditionalCheckFailedException) {
            }
        }
        false
    }

    /** Takes [memoryIds], whose vectors are gone, off a [PurgeJobType.MEMORY_VECTORS] job. */
    suspend fun vectorsGone(job: PurgeJob, memoryIds: Collection<String>) {
        if (memoryIds.isNotEmpty()) update(job, "DELETE $MEMORY_IDS :ids", mapOf(":ids" to AttributeValue.fromSs(memoryIds.toList())))
    }

    /**
     * Waives the vectors of the open job [jobKey] on [adminCustomerId]'s word,
     * with [reason]: only a job flagged with one of [flags] (its vector DB
     * unreachable past the escalation period), and once. Makes it due at [at], so it finishes
     * the rest of its stages. Returns false when there is no such open job,
     * it isn't flagged, or its vectors were waived already.
     */
    suspend fun waiveVectors(jobKey: String, flags: List<String>, adminCustomerId: String, reason: String, at: Instant): Boolean =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(TABLE)
                        .key(mapOf(JOB_KEY to s(jobKey)))
                        .updateExpression("SET $VECTORS_WAIVED_AT = :at, $VECTORS_WAIVED_BY = :by, $VECTORS_WAIVED_REASON = :why, $DUE_AT = :at")
                        .conditionExpression(
                            "attribute_exists($PENDING_SHARD) AND (${flags.indices.joinToString(" OR ") { "contains($WARNINGS, :flag$it)" }}) AND attribute_not_exists($VECTORS_WAIVED_AT)"
                        )
                        .expressionAttributeValues(
                            mapOf(":at" to s(at.toString()), ":by" to s(adminCustomerId), ":why" to s(reason)) +
                                flags.withIndex().associate { (i, flag) -> ":flag$i" to s(flag) }
                        )
                        .build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
        }

    /** Makes the job due again at [at]. */
    suspend fun reschedule(job: PurgeJob, at: Instant) =
        update(job, "SET $DUE_AT = :due", mapOf(":due" to s(at.toString())))

    /** Records a problem that did not stop the job (e.g. a vector DB we could not reach). */
    suspend fun addWarning(job: PurgeJob, warning: String) =
        update(job, "ADD $WARNINGS :w", mapOf(":w" to AttributeValue.builder().ss(warning).build()))

    /**
     * Adds [warning] unless the job already has it. Returns true when this
     * call added it, so whatever follows a first warning (telling support)
     * happens once, whichever instance runs the job.
     */
    suspend fun addWarningOnce(job: PurgeJob, warning: String): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(TABLE)
                    .key(mapOf(JOB_KEY to s(job.jobKey)))
                    .updateExpression("ADD $WARNINGS :w")
                    .conditionExpression("${sameRequest(job)} AND (attribute_not_exists($WARNINGS) OR NOT contains($WARNINGS, :one))")
                    .expressionAttributeValues(mapOf(":w" to AttributeValue.builder().ss(warning).build(), ":one" to s(warning)) + requestOf(job))
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /** Removes [warning], so a first warning whose follow-up failed is first again on the next attempt. */
    suspend fun removeWarning(job: PurgeJob, warning: String) =
        update(job, "DELETE $WARNINGS :w", mapOf(":w" to AttributeValue.builder().ss(warning).build()))

    suspend fun recordError(job: PurgeJob, error: String) =
        update(job, "SET $LAST_ERROR = :e", mapOf(":e" to s(error.take(MAX_ERROR_CHARS))))

    /**
     * Marks the job done: it leaves the pending index, and the login and
     * username it no longer needs are removed from the row. `state` and `sub`
     * are DynamoDB reserved words, so both go through aliases. False, with the
     * job due again at [at], when more was left to it meanwhile ([leaveVectors]).
     */
    suspend fun complete(job: PurgeJob, at: Instant): Boolean {
        try {
            markDone(job, at)
            return true
        } catch (e: PurgeJobReplacedException) {
            reschedule(job, at)
            return false
        }
    }

    private suspend fun markDone(job: PurgeJob, at: Instant) =
        if (job.type == PurgeJobType.INDEX_EVENT) remove(job) else update(
            job,
            "SET #state = :done, $COMPLETED_AT = :at REMOVE $PENDING_SHARD, $DUE_AT, #sub, $CLIENT, $USERNAME, $LAST_ERROR",
            mapOf(":done" to s(STATE_DONE), ":at" to s(at.toString())),
            mapOf("#state" to STATE, "#sub" to SUB),
            condition = " AND attribute_not_exists($MEMORY_IDS)",
        )

    /** Deletes the row of [job], while it is still that request's. */
    private suspend fun remove(job: PurgeJob): Unit = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.deleteItem(
                DeleteItemRequest.builder()
                    .tableName(TABLE)
                    .key(mapOf(JOB_KEY to s(job.jobKey)))
                    .conditionExpression(sameRequest(job))
                    .expressionAttributeValues(requestOf(job).ifEmpty { null })
                    .build()
            )
        } catch (e: ConditionalCheckFailedException) {
            throw PurgeJobReplacedException(job.jobKey)
        }
    }

    private suspend fun update(
        job: PurgeJob,
        expression: String,
        values: Map<String, AttributeValue>,
        names: Map<String, String> = emptyMap(),
        condition: String = "",
    ) = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(TABLE)
                    .key(mapOf(JOB_KEY to s(job.jobKey)))
                    .updateExpression(expression)
                    .conditionExpression(sameRequest(job) + condition)
                    .expressionAttributeValues(values + requestOf(job))
                    .apply { if (names.isNotEmpty()) expressionAttributeNames(names) }
                    .build()
            )
        } catch (e: ConditionalCheckFailedException) {
            throw PurgeJobReplacedException(job.jobKey)
        }
        Unit
    }

    /** The condition that the row is still [job]'s request; one stored without its time is known by having none. */
    private fun sameRequest(job: PurgeJob) =
        if (job.requestedAt == Instant.EPOCH) "attribute_exists($JOB_KEY) AND attribute_not_exists($REQUESTED_AT)" else "$REQUESTED_AT = :request"

    private fun requestOf(job: PurgeJob) = if (job.requestedAt == Instant.EPOCH) emptyMap() else mapOf(":request" to s(job.requestedAt.toString()))

    private fun toJob(item: Map<String, AttributeValue>): PurgeJob? {
        val type = item[TYPE]?.s()?.let { runCatching { PurgeJobType.valueOf(it) }.getOrNull() } ?: return null
        return PurgeJob(
            type = type,
            customerId = item[DynamoDBConstants.CUSTOMER_ID_KEY]?.s() ?: return null,
            itemId = item[ITEM_ID]?.s(),
            requestedAt = item[REQUESTED_AT]?.s()?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: Instant.EPOCH,
            stage = item[STAGE]?.n()?.toIntOrNull() ?: 0,
            attempts = item[ATTEMPTS]?.n()?.toIntOrNull() ?: 0,
            dueAt = item[DUE_AT]?.s(),
            sub = item[SUB]?.s(),
            client = item[CLIENT]?.s(),
            username = item[USERNAME]?.s(),
            parentId = item[PARENT_ID]?.s(),
            keptFileKeys = item[KEPT_FILE_KEYS]?.ss()?.toSet().orEmpty(),
            steps = item[STEPS]?.ss()?.toSet().orEmpty(),
            vectorsWaived = item[VECTORS_WAIVED_AT] != null,
            conversationIds = item[CONVERSATION_IDS]?.ss()?.toSet().orEmpty(),
            runIds = item[RUN_IDS]?.ss()?.toSet().orEmpty(),
            memoryIds = item[MEMORY_IDS]?.ss()?.toSet().orEmpty(),
        )
    }

    companion object {
        /**
         * Stores [job] in the transaction of the change it follows, so neither is ever there without the other.
         * It starts over a job of the same key, and keeps where that one's memory was shown.
         */
        fun put(job: PurgeJob, dueAt: Instant): TransactWriteItem {
            val row = newRow(job, dueAt) - JOB_KEY
            val dropped = WAIVER + setOf(STATE, COMPLETED_AT, STEPS, WARNINGS, LAST_ERROR)
            return TransactWriteItem.builder().update(
                Update.builder()
                    .tableName(TABLE)
                    .key(mapOf(JOB_KEY to s(job.jobKey)))
                    .updateExpression("SET " + row.keys.joinToString { "#$it = :$it" } + " REMOVE " + dropped.joinToString { "#$it" })
                    .expressionAttributeNames((row.keys + dropped).associateBy { "#$it" })
                    .expressionAttributeValues(row.mapKeys { ":${it.key}" })
                    .build()
            ).build()
        }

        private fun newRow(job: PurgeJob, dueAt: Instant): Map<String, AttributeValue> = buildMap {
            put(JOB_KEY, s(job.jobKey))
            put(TYPE, s(job.type.name))
            put(DynamoDBConstants.CUSTOMER_ID_KEY, s(job.customerId))
            job.itemId?.let { put(ITEM_ID, s(it)) }
            job.sub?.let { put(SUB, s(it)) }
            job.client?.let { put(CLIENT, s(it)) }
            job.username?.let { put(USERNAME, s(it)) }
            job.parentId?.let { put(PARENT_ID, s(it)) }
            put(REQUESTED_AT, s(job.requestedAt.toString()))
            put(STAGE, n(job.stage))
            put(ATTEMPTS, n(0))
            put(PENDING_SHARD, s(PENDING))
            put(DUE_AT, s(dueAt.toString()))
        }

        private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()
        private fun n(value: Int): AttributeValue = AttributeValue.builder().n(value.toString()).build()

        private const val TABLE = DynamoDBConstants.PURGE_JOBS_TABLE
        private const val INDEX = DynamoDBConstants.PURGE_JOBS_PENDING_INDEX
        private const val JOB_KEY = "jobKey"
        private const val TYPE = "type"
        private const val ITEM_ID = "itemId"
        private const val SUB = "sub"
        private const val CLIENT = "client"
        private const val USERNAME = "username"
        private const val PARENT_ID = "parentId"
        private const val KEPT_FILE_KEYS = "keptFileKeys"
        private const val REQUESTED_AT = "requestedAt"
        private const val STAGE = "stage"
        private const val ATTEMPTS = "attempts"
        private const val PENDING_SHARD = "pendingShard"
        private const val PENDING = "PENDING"
        private const val DUE_AT = "dueAt"
        private const val WARNINGS = "warnings"
        private const val STEPS = "steps"
        private const val CONVERSATION_IDS = "conversationIds"
        private const val RUN_IDS = "runIds"
        private const val MEMORY_IDS = "memoryIds"
        /** Ids of about 40 bytes: well within the 400 KB a row may have. */
        private const val MAX_MEMORY_IDS = 2_000
        private const val LEAVE_ATTEMPTS = 3
        private const val VECTORS_WAIVED_AT = "vectorsWaivedAt"
        private const val VECTORS_WAIVED_BY = "vectorsWaivedBy"
        private const val VECTORS_WAIVED_REASON = "vectorsWaivedReason"
        private val WAIVER = setOf(VECTORS_WAIVED_AT, VECTORS_WAIVED_BY, VECTORS_WAIVED_REASON)
        private const val LAST_ERROR = "lastError"
        private const val STATE = "state"
        private const val STATE_DONE = "DONE"
        private const val COMPLETED_AT = "completedAt"
        private const val MAX_ERROR_CHARS = 500

        /** "ACCOUNT#{customerId}", or "{TYPE}#{customerId}#{itemId}" for one item. */
        fun jobKey(type: PurgeJobType, customerId: String, itemId: String? = null): String =
            if (itemId == null) "${type.name}#$customerId" else "${type.name}#$customerId#$itemId"
    }
}
