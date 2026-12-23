package com.genflowly.repository

import com.genflowly.DynamoDBConstants.SYSTEM_API_KEYS_KIND_INDEX
import com.genflowly.DynamoDBConstants.SYSTEM_API_KEYS_TABLE
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.CancellationReason
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.Update
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

private val logger = KotlinLogging.logger {}

/**
 * A status change asked of [SystemApiKeysRepository.transition]: the row
 * must be in one of [from]; it moves to [to] with [set] (strings) and
 * [setNumbers] attributes written and [remove] attributes dropped. With
 * [requireNoAssignedCustomers], the row must also have no assigned
 * customers (a VECTOR_DB cluster leaving service), so the change and an
 * assignment, which needs the cluster ACTIVE, never both succeed.
 */
data class SystemKeyTransition(
    val from: Set<SystemKeyStatus>,
    val to: SystemKeyStatus,
    val set: Map<String, String> = emptyMap(),
    val remove: Set<String> = emptySet(),
    val setNumbers: Map<String, Long> = emptyMap(),
    val requireNoAssignedCustomers: Boolean = false,
)

/**
 * Data access for SystemApiKeys, the platform key store: PK keyId; GSI
 * kindIndex PK kind, SK kindSort "<vendor>#<status>#<keyId>" (projection
 * ALL). Every status change rewrites kindSort with the status. Status
 * changes are conditional on the status the caller read, so two admins (or
 * an admin and the vendor's 401) never overwrite each other. Plaintext keys
 * never reach this class: encryptedKey is the KMS ciphertext. VECTOR_DB rows
 * also carry encryptedEndpoint (ciphertext), endpointHint, assignedCustomers
 * (kept with ADD by the encoding library's assignment and by
 * [PlatformVectorDbAssignmentRepository]) and the heartbeat's
 * collectionCount, rowCount and capacityCheckedAt.
 */
class SystemApiKeysRepository(private val dynamoDbClient: DynamoDbClient) {

    /**
     * Every row of one [kind]: one Query on kindIndex (PK kind), paged until
     * done, projected to the row attributes. Eventually consistent, as GSI
     * reads are. The key pool loads with one call per kind.
     */
    suspend fun queryKind(kind: SystemKeyKind): List<SystemApiKey> = withContext(Dispatchers.IO) {
        queryIndex(kind, projection = ROW_ATTRIBUTES).mapNotNull(::toRow)
    }

    /**
     * The keyId and migratedFrom of every row of [kind]: one Query on
     * kindIndex (PK kind), projected to those two attributes. The boot
     * migration's check for keys an admin stored.
     */
    suspend fun queryKindOrigins(kind: SystemKeyKind): List<Pair<String, String?>> = withContext(Dispatchers.IO) {
        queryIndex(kind, projection = listOf(KEY_ID, MIGRATED_FROM)).mapNotNull { item ->
            item[KEY_ID]?.s()?.let { it to item[MIGRATED_FROM]?.s() }
        }
    }

    /**
     * The keyId and aiVendor of [kind]'s RETIRING rows whose retireAt is at
     * or before [nowIso]: one Query on kindIndex (PK kind) with a filter on
     * status and retireAt, projected to those two attributes. For the daily
     * retirement sweep.
     */
    suspend fun queryRetiringDue(kind: SystemKeyKind, nowIso: String): List<Pair<String, String>> =
        withContext(Dispatchers.IO) {
            queryIndex(
                kind,
                projection = listOf(KEY_ID, AI_VENDOR),
                filter = "#fStatus = :retiring AND #fRetireAt <= :now",
                filterNames = mapOf("#fStatus" to STATUS, "#fRetireAt" to RETIRE_AT),
                filterValues = mapOf(":retiring" to s(SystemKeyStatus.RETIRING.name), ":now" to s(nowIso)),
            ).mapNotNull { item ->
                val keyId = item[KEY_ID]?.s() ?: return@mapNotNull null
                val vendor = item[AI_VENDOR]?.s() ?: return@mapNotNull null
                keyId to vendor
            }
        }

    /** One GetItem on the table key (keyId). [consistent] when a conditional write on the row follows. */
    suspend fun get(keyId: String, consistent: Boolean = true): SystemApiKey? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(SYSTEM_API_KEYS_TABLE)
                .key(key(keyId))
                .consistentRead(consistent)
                .build()
        ).item()
        if (item.isNullOrEmpty()) null else toRow(item)
    }

    /**
     * PutItem of a new row, conditional on attribute_not_exists(keyId).
     * False when a row with that keyId exists already (a racing boot
     * migration, or an id collision), and nothing is written.
     */
    suspend fun putIfAbsent(row: SystemApiKey): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(SYSTEM_API_KEYS_TABLE)
                    .item(toItem(row))
                    .conditionExpression("attribute_not_exists($KEY_ID)")
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /**
     * UpdateItem on the table key (keyId) moving the row from one of
     * [SystemKeyTransition.from] to [SystemKeyTransition.to], with kindSort
     * rewritten for the new status. Returns the row after the write; null
     * when the row is missing or in another status.
     */
    suspend fun transition(keyId: String, aiVendor: String, change: SystemKeyTransition): SystemApiKey? =
        update(keyId, aiVendor, change)

    /**
     * Rotation in one TransactWriteItems: a PutItem of [newRow]
     * (attribute_not_exists(keyId)) and an UpdateItem moving [oldKeyId] by
     * [oldChange] (conditional on its status). Both happen or neither does.
     * False when a condition failed.
     */
    suspend fun rotate(newRow: SystemApiKey, oldKeyId: String, oldVendor: String, oldChange: SystemKeyTransition): Boolean =
        withContext(Dispatchers.IO) {
            val update = updateParts(oldKeyId, oldVendor, oldChange)
            try {
                dynamoDbClient.transactWriteItems(
                    TransactWriteItemsRequest.builder().transactItems(
                        TransactWriteItem.builder().put(
                            Put.builder()
                                .tableName(SYSTEM_API_KEYS_TABLE)
                                .item(toItem(newRow))
                                .conditionExpression("attribute_not_exists($KEY_ID)")
                                .build()
                        ).build(),
                        TransactWriteItem.builder().update(
                            Update.builder()
                                .tableName(SYSTEM_API_KEYS_TABLE)
                                .key(key(oldKeyId))
                                .updateExpression(update.expression)
                                .conditionExpression(update.condition)
                                .expressionAttributeNames(update.names)
                                .expressionAttributeValues(update.values)
                                .build()
                        ).build(),
                    ).build()
                )
                true
            } catch (e: TransactionCanceledException) {
                if (e.cancellationReasons().orEmpty().none { it.isConditionalFailure() }) throw e
                false
            }
        }

    /**
     * A new key's activation and the old key's retirement in one
     * TransactWriteItems (UA-507): the new row, stored as STANDBY while the
     * retrieval server checked it with the vendor, moves by [activation],
     * and [oldKeyId] moves by [oldChange]. Both happen or neither does. False
     * when a condition failed.
     */
    suspend fun activateAndRetire(
        newKeyId: String, newVendor: String, activation: SystemKeyTransition,
        oldKeyId: String, oldVendor: String, oldChange: SystemKeyTransition,
    ): Boolean = withContext(Dispatchers.IO) {
        val activate = updateParts(newKeyId, newVendor, activation)
        val retire = updateParts(oldKeyId, oldVendor, oldChange)
        try {
            dynamoDbClient.transactWriteItems(
                TransactWriteItemsRequest.builder().transactItems(
                    TransactWriteItem.builder().update(
                        Update.builder()
                            .tableName(SYSTEM_API_KEYS_TABLE)
                            .key(key(newKeyId))
                            .updateExpression(activate.expression)
                            .conditionExpression(activate.condition)
                            .expressionAttributeNames(activate.names)
                            .expressionAttributeValues(activate.values)
                            .build()
                    ).build(),
                    TransactWriteItem.builder().update(
                        Update.builder()
                            .tableName(SYSTEM_API_KEYS_TABLE)
                            .key(key(oldKeyId))
                            .updateExpression(retire.expression)
                            .conditionExpression(retire.condition)
                            .expressionAttributeNames(retire.names)
                            .expressionAttributeValues(retire.values)
                            .build()
                    ).build(),
                ).build()
            )
            true
        } catch (e: TransactionCanceledException) {
            if (e.cancellationReasons().orEmpty().none { it.isConditionalFailure() }) throw e
            false
        }
    }

    /** DeleteItem on the table key: a key the vendor refused before it ever served (UA-507). */
    suspend fun delete(keyId: String): Unit = withContext(Dispatchers.IO) {
        dynamoDbClient.deleteItem(
            DeleteItemRequest.builder().tableName(SYSTEM_API_KEYS_TABLE).key(key(keyId)).build()
        )
    }

    /**
     * UpdateItem on the table key (keyId) setting lastUsedAt, conditional on
     * the row existing. Best-effort bookkeeping: a missing row is ignored.
     */
    suspend fun touchLastUsed(keyId: String, atIso: String): Unit = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(SYSTEM_API_KEYS_TABLE)
                    .key(key(keyId))
                    .updateExpression("SET #lastUsedAt = :at")
                    .conditionExpression("attribute_exists($KEY_ID)")
                    .expressionAttributeNames(mapOf("#lastUsedAt" to LAST_USED_AT))
                    .expressionAttributeValues(mapOf(":at" to s(atIso)))
                    .build()
            )
        } catch (e: ConditionalCheckFailedException) {
            logger.debug { "lastUsedAt not written: key $keyId is gone" }
        }
    }

    private suspend fun update(keyId: String, aiVendor: String, change: SystemKeyTransition): SystemApiKey? =
        withContext(Dispatchers.IO) {
        val parts = updateParts(keyId, aiVendor, change)
        try {
            val response = dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(SYSTEM_API_KEYS_TABLE)
                    .key(key(keyId))
                    .updateExpression(parts.expression)
                    .conditionExpression(parts.condition)
                    .expressionAttributeNames(parts.names)
                    .expressionAttributeValues(parts.values)
                    .returnValues(ReturnValue.ALL_NEW)
                    .build()
            )
            toRow(response.attributes())
        } catch (e: ConditionalCheckFailedException) {
            null
        }
    }

    private data class UpdateParts(
        val expression: String,
        val condition: String,
        val names: Map<String, String>,
        val values: Map<String, AttributeValue>,
    )

    private fun updateParts(keyId: String, aiVendor: String, change: SystemKeyTransition): UpdateParts {
        val from = change.from
        val newStatus = change.to
        require(from.isNotEmpty()) { "a conditional update needs at least one expected status" }
        val names = mutableMapOf("#status" to STATUS, "#keyId" to KEY_ID)
        val values = mutableMapOf<String, AttributeValue>()
        val sets = mutableListOf<String>()
        val allSet = change.set + mapOf(
            STATUS to newStatus.name,
            KIND_SORT to SystemApiKey.kindSortOf(aiVendor, newStatus, keyId),
        )
        allSet.entries.forEachIndexed { i, (attribute, value) ->
            names["#s$i"] = attribute
            values[":s$i"] = s(value)
            sets += "#s$i = :s$i"
        }
        change.setNumbers.filterKeys { it !in allSet }.entries.forEachIndexed { i, (attribute, value) ->
            names["#n$i"] = attribute
            values[":n$i"] = AttributeValue.builder().n(value.toString()).build()
            sets += "#n$i = :n$i"
        }
        val removes = change.remove.filter { it !in allSet && it !in change.setNumbers }.mapIndexed { i, attribute ->
            names["#r$i"] = attribute
            "#r$i"
        }
        val statusValues = from.mapIndexed { i, status ->
            values[":from$i"] = s(status.name)
            ":from$i"
        }
        var condition = "attribute_exists(#keyId) AND #status IN (${statusValues.joinToString(", ")})"
        if (change.requireNoAssignedCustomers) {
            names["#assigned"] = ASSIGNED_CUSTOMERS
            values[":noneAssigned"] = AttributeValue.builder().n("0").build()
            condition += " AND (attribute_not_exists(#assigned) OR #assigned <= :noneAssigned)"
        }
        val expression = buildString {
            if (sets.isNotEmpty()) append("SET ").append(sets.joinToString(", "))
            if (removes.isNotEmpty()) append(" REMOVE ").append(removes.joinToString(", "))
        }.trim()
        return UpdateParts(expression = expression, condition = condition, names = names, values = values)
    }

    private fun queryIndex(
        kind: SystemKeyKind,
        projection: List<String>,
        filter: String? = null,
        filterNames: Map<String, String> = emptyMap(),
        filterValues: Map<String, AttributeValue> = emptyMap(),
    ): List<Map<String, AttributeValue>> {
        val projected = projection.mapIndexed { i, attribute -> "#p$i" to attribute }.toMap()
        val items = mutableListOf<Map<String, AttributeValue>>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder()
                .tableName(SYSTEM_API_KEYS_TABLE)
                .indexName(SYSTEM_API_KEYS_KIND_INDEX)
                .keyConditionExpression("#kind = :kind")
                .projectionExpression(projected.keys.joinToString(", "))
                .expressionAttributeNames(projected + filterNames + ("#kind" to KIND))
                .expressionAttributeValues(mapOf(":kind" to s(kind.name)) + filterValues)
            filter?.let { builder.filterExpression(it) }
            if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
            val response = dynamoDbClient.query(builder.build())
            items += response.items()
            startKey = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey() else null
        } while (!startKey.isNullOrEmpty())
        return items
    }

    private fun toRow(item: Map<String, AttributeValue>): SystemApiKey? {
        fun str(name: String) = item[name]?.s()?.takeIf { it.isNotEmpty() }
        val keyId = str(KEY_ID) ?: return null
        val kind = str(KIND)?.let(SystemKeyKind::parse)
        val status = str(STATUS)?.let { runCatching { SystemKeyStatus.valueOf(it) }.getOrNull() }
        val tier = str(TIER)?.let(SystemKeyTier::parse)
        val vendor = str(AI_VENDOR)
        val encrypted = str(ENCRYPTED_KEY)
        if (kind == null || status == null || tier == null || vendor == null || encrypted == null) {
            logger.warn { "Skipping SystemApiKeys row $keyId: kind, status, tier, vendor or key missing or unknown" }
            return null
        }
        fun num(name: String) = item[name]?.n()?.toDoubleOrNull()?.toLong()
        return SystemApiKey(
            keyId = keyId,
            kind = kind,
            aiVendor = vendor,
            label = str(LABEL) ?: keyId,
            keyLast4 = str(KEY_LAST4).orEmpty(),
            encryptedKey = encrypted,
            tier = tier,
            status = status,
            retireAt = str(RETIRE_AT),
            lockedModel = str(LOCKED_MODEL),
            validatedAt = str(VALIDATED_AT),
            lastUsedAt = str(LAST_USED_AT),
            invalidAt = str(INVALID_AT),
            invalidReason = str(INVALID_REASON),
            migratedFrom = str(MIGRATED_FROM),
            createdAt = str(CREATED_AT),
            createdBy = str(CREATED_BY),
            updatedAt = str(UPDATED_AT),
            updatedBy = str(UPDATED_BY),
            encryptedEndpoint = str(ENCRYPTED_ENDPOINT),
            endpointHint = str(ENDPOINT_HINT),
            stagedEncryptedKey = str(STAGED_ENCRYPTED_KEY),
            assignedCustomers = num(ASSIGNED_CUSTOMERS) ?: 0,
            collectionCount = num(COLLECTION_COUNT),
            rowCount = num(ROW_COUNT),
            capacityCheckedAt = str(CAPACITY_CHECKED_AT),
        )
    }

    private fun toItem(row: SystemApiKey): Map<String, AttributeValue> = buildMap {
        put(KEY_ID, s(row.keyId))
        put(KIND, s(row.kind.name))
        put(KIND_SORT, s(row.kindSort))
        put(AI_VENDOR, s(row.aiVendor))
        put(LABEL, s(row.label))
        put(KEY_LAST4, s(row.keyLast4))
        put(ENCRYPTED_KEY, s(row.encryptedKey))
        put(TIER, s(row.tier.name))
        put(STATUS, s(row.status.name))
        row.retireAt?.let { put(RETIRE_AT, s(it)) }
        row.lockedModel?.let { put(LOCKED_MODEL, s(it)) }
        row.validatedAt?.let { put(VALIDATED_AT, s(it)) }
        row.lastUsedAt?.let { put(LAST_USED_AT, s(it)) }
        row.invalidAt?.let { put(INVALID_AT, s(it)) }
        row.invalidReason?.let { put(INVALID_REASON, s(it)) }
        row.migratedFrom?.let { put(MIGRATED_FROM, s(it)) }
        row.createdAt?.let { put(CREATED_AT, s(it)) }
        row.createdBy?.let { put(CREATED_BY, s(it)) }
        row.updatedAt?.let { put(UPDATED_AT, s(it)) }
        row.updatedBy?.let { put(UPDATED_BY, s(it)) }
        row.encryptedEndpoint?.let { put(ENCRYPTED_ENDPOINT, s(it)) }
        row.endpointHint?.let { put(ENDPOINT_HINT, s(it)) }
        row.stagedEncryptedKey?.let { put(STAGED_ENCRYPTED_KEY, s(it)) }
        row.collectionCount?.let { put(COLLECTION_COUNT, AttributeValue.builder().n(it.toString()).build()) }
    }

    private fun CancellationReason.isConditionalFailure() = code() == "ConditionalCheckFailed"

    private fun key(keyId: String) = mapOf(KEY_ID to s(keyId))

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()

    companion object {
        const val KEY_ID = "keyId"
        const val KIND = "kind"
        const val KIND_SORT = "kindSort"
        const val AI_VENDOR = "aiVendor"
        const val LABEL = "label"
        const val KEY_LAST4 = "keyLast4"
        const val ENCRYPTED_KEY = "encryptedKey"
        const val TIER = "tier"
        const val STATUS = "status"
        const val RETIRE_AT = "retireAt"
        const val LOCKED_MODEL = "lockedModel"
        const val VALIDATED_AT = "validatedAt"
        const val LAST_USED_AT = "lastUsedAt"
        const val INVALID_AT = "invalidAt"
        const val INVALID_REASON = "invalidReason"
        const val MIGRATED_FROM = "migratedFrom"
        const val CREATED_AT = "createdAt"
        const val CREATED_BY = "createdBy"
        const val UPDATED_AT = "updatedAt"
        const val UPDATED_BY = "updatedBy"
        const val ENCRYPTED_ENDPOINT = "encryptedEndpoint"
        const val ENDPOINT_HINT = "endpointHint"
        const val STAGED_ENCRYPTED_KEY = "stagedEncryptedKey"
        const val ASSIGNED_CUSTOMERS = "assignedCustomers"
        const val COLLECTION_COUNT = "collectionCount"
        const val ROW_COUNT = "rowCount"
        const val CAPACITY_CHECKED_AT = "capacityCheckedAt"

        private val ROW_ATTRIBUTES = listOf(
            KEY_ID, KIND, AI_VENDOR, LABEL, KEY_LAST4, ENCRYPTED_KEY, TIER, STATUS, RETIRE_AT, LOCKED_MODEL,
            VALIDATED_AT, LAST_USED_AT, INVALID_AT, INVALID_REASON, MIGRATED_FROM, CREATED_AT, CREATED_BY,
            UPDATED_AT, UPDATED_BY, ENCRYPTED_ENDPOINT, ENDPOINT_HINT, STAGED_ENCRYPTED_KEY, ASSIGNED_CUSTOMERS,
            COLLECTION_COUNT, ROW_COUNT, CAPACITY_CHECKED_AT,
        )
    }
}
