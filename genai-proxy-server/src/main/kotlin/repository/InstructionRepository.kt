package com.genflowly.repository

import com.genflowly.config.IndexWrite
import com.genflowly.config.indexed
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_CONTENT_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_CREATOR_GSI_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_CREATOR_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_ID_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_NAME_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_VERSION_KEY
import com.genflowly.config.ItemLimits
import com.genflowly.models.FrozenPart
import com.genflowly.models.GeneratedPersona
import com.genflowly.models.InstructionBlocksJson
import com.genflowly.models.TextBlock
import com.genflowly.utils.HeapWeight
import com.genflowly.utils.TextCache
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionCheck
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.Delete
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/**
 * Data access for the Instructions, InstructionUsage and InstructionUsageSeen
 * tables. Instruction (id, version) rows are immutable, which is what makes
 * the read-through item cache here safe (no invalidation needed). The one
 * exception is the persona (icon, colour, category, tags), which
 * [updatePersona] stores after the version was saved: another instance's
 * cached copy may go without it until it restarts. The persona is display
 * only; the text, name, blocks and frozen parts of a version never change.
 */
class InstructionRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    cacheBytes: Long = ItemLimits.DEFAULT_TEXT_CACHE_BYTES,
) {
    // Instruction content cache. A given (id, version) is IMMUTABLE — editing an
    // instruction creates a new version — so cached content never goes stale and
    // needs no invalidation. Positive-only (misses are not cached).
    private val instructionCache = TextCache<com.genflowly.models.Instruction>(cacheBytes, HeapWeight::held)
    private val versions = VersionedRows(
        dynamoDbClient, INSTRUCTION_TABLE, INSTRUCTION_ID_KEY, INSTRUCTION_VERSION_KEY, INSTRUCTION_CREATOR_KEY, INSTRUCTION_CREATOR_GSI_KEY,
    )

    /** The newest version of [id] without its text; null for a blank id too. */
    suspend fun head(id: String, consistent: Boolean = false): ItemHead? = versions.head(id, consistent)

    /** Null for a blank id too: it means "no instruction selected". */
    suspend fun getLatestInstructionVersion(id: String, consistent: Boolean = false): Int? = versions.head(id, consistent)?.version

    /** The newest version of each of [ids] that exists, without its text, in their order. */
    suspend fun heads(ids: Collection<String>, consistent: Boolean = false): List<ItemHead> = versions.heads(ids, consistent)

    /** The newest version of every instruction [creatorId] owns, without its text; [found] as [VersionedRows.headsBy] calls it. */
    suspend fun headsBy(creatorId: String, found: (Int) -> Unit = {}): List<ItemHead> = versions.headsBy(creatorId, found)

    /**
     * The whole version of each of [heads], in their order, about 1 MB of them read at a time. [fresh]
     * reads them all from the table: a cached copy may lack a persona stored since.
     */
    fun rowsOf(heads: List<ItemHead>, fresh: Boolean = false): Flow<com.genflowly.models.Instruction> =
        versions.rowsOf(heads, { if (fresh) null else instructionCache["${it.id}#${it.version}"] }, ::itemToInstruction)
            .onEach { if (!fresh) instructionCache["${it.id}#${it.version ?: 1}"] = it }

    /** Every version of every instruction [creatorId] owns, whole, about 1 MB of them read at a time. */
    fun versionsBy(creatorId: String): Flow<com.genflowly.models.Instruction> = versions.versionsBy(creatorId, ::itemToInstruction)

    /** The newest version named [name] whose text is [text], of any instruction [creatorId] owns. */
    suspend fun findVersion(creatorId: String, name: String, text: String): ItemHead? =
        versions.findBy(creatorId, mapOf(INSTRUCTION_NAME_KEY to name, INSTRUCTION_CONTENT_KEY to text))

    /** The instruction [creatorId] made from the Mac's [clientId]. */
    suspend fun findBySyncClientId(creatorId: String, clientId: String): String? =
        versions.findBy(creatorId, mapOf(DynamoDBConstants.ITEM_SYNC_CLIENT_ID_KEY to clientId))?.id

    /** The Mac's own id of [instructionId], kept on its first version. */
    suspend fun syncClientIdOf(instructionId: String): String? = versions.syncClientIdOf(instructionId)

    /** An instruction's name, null where its row has none, and who made it: whoever shows the name checks that its reader may see it. */
    data class Named(val name: String?, val creator: String)

    /** What [version] of [instructionId], or its newest, is called; its text isn't read. */
    suspend fun nameOf(instructionId: String, version: Int?): Named? {
        version?.let { instructionCache["$instructionId#$it"] }?.let { return Named(it.name, it.creator) }
        val row = versions.attributesOf(instructionId, version, listOf(INSTRUCTION_NAME_KEY, INSTRUCTION_CREATOR_KEY))
        return Named(row[INSTRUCTION_NAME_KEY], row[INSTRUCTION_CREATOR_KEY] ?: return null)
    }

    suspend fun getInstruction(instructionId: String, version: Int, consistent: Boolean = false): com.genflowly.models.Instruction? =
        withContext(Dispatchers.IO) {
            // Guard: DynamoDB rejects an empty string as a key attribute value.
            // A blank instructionId means "no instruction selected" — treat as
            // not-found instead of throwing (was crashing GenerateTextStream).
            if (instructionId.isBlank()) return@withContext null

            // Serve immutable (id, version) content from cache when present.
            val cacheKey = "$instructionId#$version"
            instructionCache[cacheKey]?.let { return@withContext it }

            val key = mapOf(
                INSTRUCTION_ID_KEY to AttributeValue.builder().s(instructionId).build(),
                INSTRUCTION_VERSION_KEY to AttributeValue.builder().n(version.toString()).build()
            )

            val request = GetItemRequest.builder()
                .tableName(INSTRUCTION_TABLE)
                .key(key)
                .consistentRead(consistent)
                .build()

            val response = dynamoDbClient.getItem(request)
            val item = response.item() ?: return@withContext null

            if (item.isEmpty()) return@withContext null

            itemToInstruction(item)?.also { instructionCache[cacheKey] = it }
        }

    /** Every version of [id], oldest first, read consistently. */
    suspend fun listInstructionVersions(id: String): List<com.genflowly.models.Instruction> =
        withContext(Dispatchers.IO) {
            if (id.isBlank()) return@withContext emptyList()
            dynamoDbClient.queryPaginator(
                QueryRequest.builder()
                    .tableName(INSTRUCTION_TABLE)
                    .keyConditionExpression("$INSTRUCTION_ID_KEY = :id")
                    .expressionAttributeValues(mapOf(":id" to AttributeValue.builder().s(id).build()))
                    .consistentRead(true)
                    .build()
            ).items().mapNotNull(::itemToInstruction)
        }

    /**
     * Each of [partIds] as the newest version of [id] that places it rendered it, without those none places.
     * However many they are, the versions are read once, about 1 MB of rows at a time.
     */
    suspend fun lastShown(id: String, partIds: Set<String>): Map<String, FrozenPart> {
        if (id.isBlank() || partIds.isEmpty()) return emptyMap()
        val newestFirst = QueryRequest.builder()
            .tableName(INSTRUCTION_TABLE)
            .keyConditionExpression("$INSTRUCTION_ID_KEY = :id")
            .projectionExpression("#frozen")
            .expressionAttributeNames(mapOf("#frozen" to DynamoDBConstants.INSTRUCTION_FROZEN_KEY))
            .expressionAttributeValues(mapOf(":id" to AttributeValue.builder().s(id).build()))
            .scanIndexForward(false)
            .consistentRead(true)
            .build()
        val shown = mutableMapOf<String, FrozenPart>()
        dynamoDbClient.queryPages(newestFirst).takeWhile { page ->
            page.items().forEach { row ->
                val frozen = row[DynamoDBConstants.INSTRUCTION_FROZEN_KEY]?.s()?.let(InstructionBlocksJson::decodeFrozen).orEmpty()
                frozen.forEach { (partId, part) -> if (partId in partIds) shown.putIfAbsent(partId, part) }
            }
            shown.size < partIds.size
        }.collect()
        return shown
    }

    /** The write that adds [instruction] as a new version; refused when that version exists. */
    fun instructionPut(instruction: com.genflowly.models.Instruction): TransactWriteItem =
        TransactWriteItem.builder().put(
            Put.builder()
                .tableName(INSTRUCTION_TABLE)
                .item(instructionItem(instruction))
                .conditionExpression("attribute_not_exists(#id)")
                .expressionAttributeNames(mapOf("#id" to INSTRUCTION_ID_KEY))
                .build()
        ).build()

    private fun instructionItem(instruction: com.genflowly.models.Instruction): Map<String, AttributeValue> {
        val itemMap = mutableMapOf(
            INSTRUCTION_ID_KEY to AttributeValue.builder().s(instruction.id).build(),
            INSTRUCTION_CREATOR_KEY to AttributeValue.builder().s(instruction.creator).build(),
            INSTRUCTION_NAME_KEY to AttributeValue.builder().s(instruction.name).build(),
            INSTRUCTION_CONTENT_KEY to AttributeValue.builder().s(instruction.instructions).build(),
            INSTRUCTION_VERSION_KEY to AttributeValue.builder().n(instruction.version.toString()).build()
        )
        instruction.icon?.let { itemMap[DynamoDBConstants.INSTRUCTION_ICON_KEY] = AttributeValue.builder().s(it).build() }
        instruction.color?.let { itemMap[DynamoDBConstants.INSTRUCTION_COLOR_KEY] = AttributeValue.builder().s(it).build() }
        instruction.category?.let { itemMap[DynamoDBConstants.INSTRUCTION_CATEGORY_KEY] = AttributeValue.builder().s(it).build() }
        if (!instruction.tags.isNullOrEmpty()) {
            itemMap[DynamoDBConstants.INSTRUCTION_TAGS_KEY] = AttributeValue.builder().l(instruction.tags.map { AttributeValue.builder().s(it).build() }).build()
        }
        instruction.blocks?.takeUnless { it.singleOrNull() is TextBlock }?.let {
            itemMap[DynamoDBConstants.INSTRUCTION_BLOCKS_KEY] = AttributeValue.builder().s(InstructionBlocksJson.encodeBlocks(it)).build()
        }
        if (instruction.frozen.isNotEmpty()) {
            itemMap[DynamoDBConstants.INSTRUCTION_FROZEN_KEY] = AttributeValue.builder().s(InstructionBlocksJson.encodeFrozen(instruction.frozen)).build()
        }
        instruction.syncClientId?.let { itemMap[DynamoDBConstants.ITEM_SYNC_CLIENT_ID_KEY] = AttributeValue.builder().s(it).build() }
        instruction.syncUpdatedAt?.let { itemMap[DynamoDBConstants.SYNC_UPDATED_AT_KEY] = AttributeValue.builder().s(it).build() }
        return withTimestamps(itemMap)
    }

    /**
     * Stores [persona]'s icon, colour, category and tags on [id] v[version],
     * generated after the version was saved; its text is untouched.
     */
    suspend fun updatePersona(id: String, version: Int, persona: GeneratedPersona) = withContext(Dispatchers.IO) {
        val values = buildMap {
            put(DynamoDBConstants.INSTRUCTION_ICON_KEY, AttributeValue.builder().s(persona.icon).build())
            put(DynamoDBConstants.INSTRUCTION_COLOR_KEY, AttributeValue.builder().s(persona.color).build())
            put(DynamoDBConstants.INSTRUCTION_CATEGORY_KEY, AttributeValue.builder().s(persona.category).build())
            if (persona.tags.isNotEmpty()) {
                put(DynamoDBConstants.INSTRUCTION_TAGS_KEY, AttributeValue.builder().l(persona.tags.map { AttributeValue.builder().s(it).build() }).build())
            }
        }
        val names = values.keys.mapIndexed { i, key -> "#a$i" to key }.toMap()
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(INSTRUCTION_TABLE)
                    .key(mapOf(
                        INSTRUCTION_ID_KEY to AttributeValue.builder().s(id).build(),
                        INSTRUCTION_VERSION_KEY to AttributeValue.builder().n(version.toString()).build()
                    ))
                    .updateExpression("SET " + names.keys.joinToString(", ") { "$it = :${it.drop(1)}" })
                    .conditionExpression("attribute_exists(#id)")
                    // Whose it is: the index is told of its new category and tags (IndexedWrites).
                    .returnValues(ReturnValue.ALL_NEW)
                    .expressionAttributeNames(names + ("#id" to INSTRUCTION_ID_KEY))
                    .expressionAttributeValues(names.entries.associate { (alias, key) -> ":${alias.drop(1)}" to values.getValue(key) })
                    .build()
            )
            instructionCache.remove("$id#$version")
        } catch (e: ConditionalCheckFailedException) {
            logger.info("Instruction $id v$version is gone; its persona isn't stored")
        }
    }

    suspend fun saveInstruction(instruction: com.genflowly.models.Instruction) = withContext(Dispatchers.IO) {
        try {
            val item = instructionItem(instruction)

            val putReq = PutItemRequest.builder()
                .tableName(INSTRUCTION_TABLE)
                .item(item)
                .build()

            dynamoDbClient.putItem(putReq)
            logger.info("Saved instruction ${instruction.id} v${instruction.version} for ${instruction.creator}")
        } catch (e: Exception) {
            logger.error("Failed to save instruction", e)
            throw e
        }
    }

    /**
     * The customer's most-recently-used instruction ids ordered by lastUsedAt
     * descending, at most [limit] entries. Backs the "recently used" picker.
     * A Query on the InstructionUsage table key (PK customerId); no index sorts
     * by lastUsedAt, so every row is read before the newest are picked.
     */
    suspend fun getRecentlyUsedInstructionIds(customerId: String, limit: Int): List<String> =
        withContext(Dispatchers.IO) {
            val request = QueryRequest.builder()
                .tableName(DynamoDBConstants.INSTRUCTION_USAGE_TABLE)
                .keyConditionExpression("$CUSTOMER_ID_KEY = :cid")
                .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                .build()

            dynamoDbClient.queryAll(request)
                .sortedByDescending { it[DynamoDBConstants.INSTRUCTION_LAST_USED_KEY]?.s() ?: "" }
                .mapNotNull { it[INSTRUCTION_ID_KEY]?.s() }
                .distinct()
                .take(limit)
        }

    /**
     * Deletes [creator]'s instruction while its first version is its only one, in one write. False, and
     * nothing is deleted, once it has another or isn't theirs.
     */
    suspend fun deleteUnchanged(creator: String, instructionId: String): Boolean = withContext(Dispatchers.IO) {
        fun version(number: Int) = mapOf(
            INSTRUCTION_ID_KEY to AttributeValue.builder().s(instructionId).build(),
            INSTRUCTION_VERSION_KEY to AttributeValue.builder().n(number.toString()).build(),
        )
        val first = Delete.builder().tableName(INSTRUCTION_TABLE).key(version(1))
            .conditionExpression("#c = :c").expressionAttributeNames(mapOf("#c" to INSTRUCTION_CREATOR_KEY))
            .expressionAttributeValues(mapOf(":c" to AttributeValue.builder().s(creator).build())).build()
        val noSecond = ConditionCheck.builder().tableName(INSTRUCTION_TABLE).key(version(2))
            .conditionExpression("attribute_not_exists(#id)").expressionAttributeNames(mapOf("#id" to INSTRUCTION_ID_KEY)).build()
        try {
            dynamoDbClient.transactWriteItems(
                TransactWriteItemsRequest.builder().transactItems(
                    TransactWriteItem.builder().delete(first).build(), TransactWriteItem.builder().conditionCheck(noSecond).build(),
                ).overrideConfiguration { it.indexed(IndexWrite.DeletedByJob) }.build()
            )
            instructionCache.removeAll("$instructionId#")
            true
        } catch (e: TransactionCanceledException) {
            if (e.cancellationReasons().none { it.code() == "ConditionalCheckFailed" }) throw e
            false
        }
    }

    /** Deletes every version of the instruction, for a caller whose job tells the index, read by a Query on the table key (PK instructionId) before the first delete. */
    suspend fun deleteInstruction(instructionId: String) = withContext(Dispatchers.IO) {
        try {
            // Get all versions of this instruction to delete them
            val request = QueryRequest.builder()
                .tableName(INSTRUCTION_TABLE)
                .keyConditionExpression("$INSTRUCTION_ID_KEY = :id")
                .expressionAttributeValues(
                    mapOf(":id" to AttributeValue.builder().s(instructionId).build())
                )
                .projectionExpression("#v")
                .expressionAttributeNames(mapOf("#v" to INSTRUCTION_VERSION_KEY))
                .build()

            val items = dynamoDbClient.queryAll(request)

            for (item in items) {
                val version = item[INSTRUCTION_VERSION_KEY]?.n() ?: continue
                val deleteReq = DeleteItemRequest.builder()
                    .tableName(INSTRUCTION_TABLE)
                    .key(mapOf(
                        INSTRUCTION_ID_KEY to AttributeValue.builder().s(instructionId).build(),
                        INSTRUCTION_VERSION_KEY to AttributeValue.builder().n(version).build()
                    ))
                    .overrideConfiguration { it.indexed(IndexWrite.DeletedByJob) }
                    .build()
                dynamoDbClient.deleteItem(deleteReq)
            }
            instructionCache.removeAll("$instructionId#")
            logger.info("Deleted ${items.size} versions of instruction $instructionId")
        } catch (e: Exception) {
            logger.error("Failed to delete instruction $instructionId", e)
            throw e
        }
    }

    internal fun itemToInstruction(item: Map<String, AttributeValue>): com.genflowly.models.Instruction? {
        return com.genflowly.models.Instruction(
            id = item[INSTRUCTION_ID_KEY]?.s() ?: return null,
            creator = item[INSTRUCTION_CREATOR_KEY]?.s() ?: return null,
            name = item[INSTRUCTION_NAME_KEY]?.s() ?: "",
            instructions = item[INSTRUCTION_CONTENT_KEY]?.s() ?: "",
            version = item[INSTRUCTION_VERSION_KEY]?.n()?.toInt() ?: 1,
            icon = item[DynamoDBConstants.INSTRUCTION_ICON_KEY]?.s(),
            color = item[DynamoDBConstants.INSTRUCTION_COLOR_KEY]?.s(),
            category = item[DynamoDBConstants.INSTRUCTION_CATEGORY_KEY]?.s(),
            tags = item[DynamoDBConstants.INSTRUCTION_TAGS_KEY]?.l()?.mapNotNull { it.s() },
            createdAt = item["createdAt"]?.s(),
            updatedAt = item["updatedAt"]?.s(),
            syncedWithVectorDb = item["is_synced_with_milvus"]?.bool() == true,
            blocks = item[DynamoDBConstants.INSTRUCTION_BLOCKS_KEY]?.s()?.let(InstructionBlocksJson::decodeBlocks),
            frozen = item[DynamoDBConstants.INSTRUCTION_FROZEN_KEY]?.s()?.let(InstructionBlocksJson::decodeFrozen).orEmpty(),
            syncClientId = item[DynamoDBConstants.ITEM_SYNC_CLIENT_ID_KEY]?.s(),
            syncUpdatedAt = item[DynamoDBConstants.SYNC_UPDATED_AT_KEY]?.s(),
        )
    }

    // ─── Usage tracking ───────────────────────────────────────────────────────

    /**
     * Tries to mark the (conversationId, instructionId) pair as "seen" for this customer
     * using a conditional put (attribute_not_exists). Returns true if this is the first
     * time this pair has been seen (i.e. the write succeeded), false if it was already
     * recorded (ConditionalCheckFailedException).
     */
    suspend fun markInstructionUsageSeenIfNew(
        customerId: String,
        conversationId: String,
        instructionId: String
    ): Boolean = withContext(Dispatchers.IO) {
        val convInstKey = "${conversationId}#${instructionId}"
        try {
            val item = mapOf(
                CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                DynamoDBConstants.INSTRUCTION_USAGE_SEEN_SORT_KEY
                    to AttributeValue.builder().s(convInstKey).build(),
                DynamoDBConstants.INSTRUCTION_USAGE_SEEN_AT_KEY
                    to AttributeValue.builder().s(java.time.Instant.now().toString()).build()
            )
            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(DynamoDBConstants.INSTRUCTION_USAGE_SEEN_TABLE)
                    .item(item)
                    .conditionExpression("attribute_not_exists(${CUSTOMER_ID_KEY})")
                    .build()
            )
            true // first occurrence
        } catch (e: ConditionalCheckFailedException) {
            false // already counted
        }
    }

    /**
     * Atomically increments usageCount and updates lastUsedAt for the
     * (customerId, instructionId) pair in the InstructionUsage table.
     * Call this only after [markInstructionUsageSeenIfNew] returns true.
     */
    suspend fun incrementInstructionUsage(
        customerId: String,
        instructionId: String,
        lastUsedAt: String
    ) = withContext(Dispatchers.IO) {
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(DynamoDBConstants.INSTRUCTION_USAGE_TABLE)
                .key(mapOf(
                    CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    INSTRUCTION_ID_KEY to AttributeValue.builder().s(instructionId).build()
                ))
                .updateExpression(
                    "SET ${DynamoDBConstants.INSTRUCTION_LAST_USED_KEY} = :ts " +
                    "ADD ${DynamoDBConstants.INSTRUCTION_USAGE_COUNT_KEY} :one"
                )
                .expressionAttributeValues(mapOf(
                    ":ts"  to AttributeValue.builder().s(lastUsedAt).build(),
                    ":one" to AttributeValue.builder().n("1").build()
                ))
                .build()
        )
        logger.info("Incremented usage count for instruction $instructionId / customer $customerId")
    }

    /** The customer's own use of every instruction they used, by instruction id. */
    suspend fun getInstructionUsages(customerId: String): Map<String, InstructionUsageCount> =
        withContext(Dispatchers.IO) {
            dynamoDbClient.queryPaginator(
                QueryRequest.builder()
                    .tableName(DynamoDBConstants.INSTRUCTION_USAGE_TABLE)
                    .keyConditionExpression("#pk = :cid")
                    .expressionAttributeNames(mapOf("#pk" to CUSTOMER_ID_KEY))
                    .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                    .build()
            ).items().mapNotNull { item ->
                val id = item[INSTRUCTION_ID_KEY]?.s() ?: return@mapNotNull null
                id to InstructionUsageCount(
                    count = item[DynamoDBConstants.INSTRUCTION_USAGE_COUNT_KEY]?.n()?.toIntOrNull() ?: 0,
                    lastUsedAt = item[DynamoDBConstants.INSTRUCTION_LAST_USED_KEY]?.s()
                )
            }.toMap()
        }

    /**
     * The customer's own use of the instruction: how many conversations used it
     * and when it was last used in a new one. Null when they never used it.
     */
    suspend fun getInstructionUsage(customerId: String, instructionId: String): InstructionUsageCount? =
        withContext(Dispatchers.IO) {
            val item = dynamoDbClient.getItem(
                GetItemRequest.builder()
                    .tableName(DynamoDBConstants.INSTRUCTION_USAGE_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        INSTRUCTION_ID_KEY to AttributeValue.builder().s(instructionId).build()
                    ))
                    .build()
            ).item()
            if (item.isNullOrEmpty()) null else InstructionUsageCount(
                count = item[DynamoDBConstants.INSTRUCTION_USAGE_COUNT_KEY]?.n()?.toIntOrNull() ?: 0,
                lastUsedAt = item[DynamoDBConstants.INSTRUCTION_LAST_USED_KEY]?.s()
            )
        }

    /**
     * The customer's conversations that used the instruction, with when each
     * first did (null on rows from before that was kept). The sort key leads
     * with the conversation id, so this reads the customer's whole usage set
     * and keeps this instruction's rows.
     */
    suspend fun getInstructionConversations(customerId: String, instructionId: String): List<InstructionConversationUse> =
        withContext(Dispatchers.IO) {
            val suffix = "#$instructionId"
            dynamoDbClient.queryPaginator(
                QueryRequest.builder()
                    .tableName(DynamoDBConstants.INSTRUCTION_USAGE_SEEN_TABLE)
                    .keyConditionExpression("#pk = :cid")
                    .expressionAttributeNames(mapOf("#pk" to CUSTOMER_ID_KEY))
                    .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                    .build()
            ).items().mapNotNull { item ->
                val key = item[DynamoDBConstants.INSTRUCTION_USAGE_SEEN_SORT_KEY]?.s() ?: return@mapNotNull null
                if (!key.endsWith(suffix)) return@mapNotNull null
                InstructionConversationUse(
                    conversationId = key.removeSuffix(suffix),
                    seenAt = item[DynamoDBConstants.INSTRUCTION_USAGE_SEEN_AT_KEY]?.s()
                )
            }
        }
}

data class InstructionUsageCount(val count: Int, val lastUsedAt: String?)

data class InstructionConversationUse(val conversationId: String, val seenAt: String?)
