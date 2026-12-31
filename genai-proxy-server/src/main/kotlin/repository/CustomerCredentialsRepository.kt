package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_API_KEY_TABLE
import com.genflowly.DynamoDBConstants.HELD_FOR_DELETION_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE
import com.genflowly.DynamoDBConstants.KEY_SET_ON
import com.genflowly.DynamoDBConstants.KEY_SET_ON_WEBSITE
import com.genflowly.DynamoDBConstants.VENDOR_KEY
import com.genflowly.models.AIVendor
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.core.exception.SdkException
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.Delete
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/**
 * Data access for the customer secret-config tables: CustomerVendorApiKeys,
 * CustomerVectorDBConfig and CustomerToolCredentials.
 * All secret values arrive already KMS-encrypted — this class never touches
 * plaintext or KMS.
 */
class CustomerCredentialsRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger
) {
    private val storedKeys = StoredKeys(dynamoDbClient)

    suspend fun getCustomerApiKey(aiVendor: String, customerId: String): String? =
        withContext(Dispatchers.IO) {
        val key = mapOf(
            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId)
                .build(),
            AI_VENDOR_KEY to AttributeValue.builder().s(aiVendor).build()
        )

        val request =
            GetItemRequest.builder().tableName(CUSTOMER_API_KEY_TABLE).key(key)
                .consistentRead(true)
                .build()

        val response = dynamoDbClient.getItem(request)
            return@withContext response.item()?.takeUnless(::isHeld)?.get("apiKey")?.s()
    }

    /** A key kept only until its account is deleted ([PurgeRepository.holdEmbeddingKeys]) is nobody's key any more. */
    private fun isHeld(row: Map<String, AttributeValue>): Boolean = row[HELD_FOR_DELETION_KEY]?.bool() == true

    /**
     * Stores the key of an AI or embedding provider; [known] as in [StoredKeys]. The model and the priority on the row stay.
     */
    suspend fun saveCustomerApiKey(
        customerId: String,
        aiVendor: String,
        encryptedKey: String,
        setOn: String = KEY_SET_ON_WEBSITE,
        known: String? = null,
    ): KeySave = storedKeys.save(
        KeyPlace.VENDOR, customerId, aiVendor, listOf(encryptedKey), known, setOn, beside = VALID_KEY,
    ).also { logger.info("Key of $aiVendor for $customerId: ${outcome(it)}") }

    /** For the log, which never shows a row. */
    private fun outcome(save: KeySave): String = if (save is KeySave.Saved) "saved" else "not saved, $save"

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()

    private fun bool(value: Boolean): AttributeValue = AttributeValue.builder().bool(value).build()

    /**
     * Store the customer's selected model and failover priority (1 = primary)
     * for a vendor. Conditional on a stored key — config for a keyless vendor
     * is meaningless, so the caller gets ConditionalCheckFailedException.
     * The key's version ([KeyPlace.savedAt]) stays as it is.
     */
    suspend fun updateCustomerVendorConfig(
        customerId: String,
        aiVendor: String,
        selectedModel: String,
        priority: Int,
        /** Default reasoning effort; null/blank clears back to the vendor default. */
        thinkingLevel: String? = null
    ) = withContext(Dispatchers.IO) {
        val clearThinking = thinkingLevel.isNullOrBlank()
        val values = mutableMapOf(
            ":m" to AttributeValue.builder().s(selectedModel).build(),
            ":p" to AttributeValue.builder().n(priority.toString()).build(),
        )
        val update = if (clearThinking) {
            "SET selectedModel = :m, #p = :p REMOVE thinkingLevel"
        } else {
            values[":t"] = AttributeValue.builder().s(thinkingLevel).build()
            "SET selectedModel = :m, #p = :p, thinkingLevel = :t"
        }
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(CUSTOMER_API_KEY_TABLE)
                .key(mapOf(
                    CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    AI_VENDOR_KEY to AttributeValue.builder().s(aiVendor).build()
                ))
                .updateExpression(update)
                .conditionExpression("attribute_exists($AI_VENDOR_KEY) AND attribute_exists(apiKey)")
                .expressionAttributeNames(mapOf("#p" to "priority"))
                .expressionAttributeValues(values)
                .build()
        )
        logger.info("Saved vendor config for $customerId/$aiVendor: model=$selectedModel priority=$priority thinking=${thinkingLevel ?: "default"}")
    }

    /**
     * Raw CustomerVendorApiKeys items for one customer (encrypted keys included). A key under validation sits in its staging item;
     * it is no vendor row yet.
     */
    suspend fun getCustomerVendorItems(customerId: String): List<Map<String, AttributeValue>> =
        vendorItemsAndStaged(customerId).filterNot { it[AI_VENDOR_KEY]?.s().orEmpty().endsWith(STAGED_SUFFIX) || isHeld(it) }

    /** A Query on the table key (PK customerId), which sees every write before it. */
    private suspend fun vendorItemsAndStaged(customerId: String): List<Map<String, AttributeValue>> =
        withContext(Dispatchers.IO) {
            val request = QueryRequest.builder()
                .tableName(CUSTOMER_API_KEY_TABLE)
                .keyConditionExpression("#cid = :cid")
                .expressionAttributeNames(mapOf("#cid" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                .consistentRead(true)
                .build()
            dynamoDbClient.queryAll(request)
        }

    /**
     * A key the customer is saving, encrypted, under the vendor's staging
     * item (`<vendor>#PENDING`) while the retrieval server checks it with the
     * vendor by id (UA-507). Nothing reads a staging item as a key: the
     * vendor row keeps serving until [promoteStagedApiKey].
     */
    suspend fun saveStagedApiKey(customerId: String, aiVendor: String, encryptedKey: String) =
        withContext(Dispatchers.IO) {
            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(CUSTOMER_API_KEY_TABLE)
                    .item(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        AI_VENDOR_KEY to AttributeValue.builder().s(aiVendor + STAGED_SUFFIX).build(),
                        "apiKey" to AttributeValue.builder().s(encryptedKey).build(),
                        // A filter can't name the sort key, so "has a key" skips staging items by this flag.
                        STAGED_FLAG to AttributeValue.builder().bool(true).build(),
                        "stagedAt" to AttributeValue.builder().s(java.time.Instant.now().toString()).build(),
                    ))
                    .build()
            )
            logger.info("Staged API key for $customerId / $aiVendor")
        }

    /**
     * [encryptedKey] becomes the vendor's key, as [saveCustomerApiKey] stores one, and its staging item goes: one transaction, so a
     * key removed at the same moment is gone afterwards whichever comes first. The staging item goes too when the key isn't stored.
     * Null when that item holds another key by now, or none: saves of one vendor's key at once share it, and the check was about
     * whichever was in it.
     */
    suspend fun promoteStagedApiKey(
        customerId: String, aiVendor: String, encryptedKey: String, setOn: String = KEY_SET_ON_WEBSITE, known: String? = null,
    ): KeySave? {
        val saved = try {
            storedKeys.saveFrom(
                stagedApiKey(customerId, aiVendor, encryptedKey), KeyPlace.VENDOR, customerId, aiVendor, listOf(encryptedKey), known, setOn,
                beside = VALID_KEY,
            )
        } catch (e: SdkException) {
            // A write given up may still arrive: without its staging item it stores nothing after the sender was told it failed.
            runCatching { deleteStagedApiKey(customerId, aiVendor, encryptedKey) }.onFailure { logger.warn(it) { "Staged key of $aiVendor for $customerId stays" } }
            throw e
        }
        logger.info("Checked key of $aiVendor for $customerId: ${saved?.let(::outcome) ?: "not waiting any more"}")
        if (saved == null || saved is KeySave.Saved) return saved
        return if (deleteStagedApiKey(customerId, aiVendor, encryptedKey)) saved else null
    }

    /** Takes the vendor's staging item away while it holds [encryptedKey]. */
    private fun stagedApiKey(customerId: String, aiVendor: String, encryptedKey: String): Delete = Delete.builder()
        .tableName(CUSTOMER_API_KEY_TABLE)
        .key(mapOf(CUSTOMER_ID_KEY to s(customerId), AI_VENDOR_KEY to s(aiVendor + STAGED_SUFFIX)))
        .conditionExpression("apiKey = :staged")
        .expressionAttributeValues(mapOf(":staged" to s(encryptedKey)))
        .build()

    /** When the vendor's key was saved ([KeyPlace.savedAt]) if it is [encryptedKey]; null when another one is stored, or none. */
    suspend fun savedAtOfApiKey(customerId: String, aiVendor: String, encryptedKey: String): String? =
        storedKeys.savedAt(KeyPlace.VENDOR, customerId, aiVendor, listOf(encryptedKey))

    /** Removes the vendor's staging item while it holds [encryptedKey]: one DeleteItem by the table key. Whether it did. */
    suspend fun deleteStagedApiKey(customerId: String, aiVendor: String, encryptedKey: String): Boolean = withContext(Dispatchers.IO) {
        try {
            val staged = stagedApiKey(customerId, aiVendor, encryptedKey)
            dynamoDbClient.deleteItem(
                DeleteItemRequest.builder().tableName(staged.tableName()).key(staged.key())
                    .conditionExpression(staged.conditionExpression()).expressionAttributeValues(staged.expressionAttributeValues())
                    .overrideConfiguration { it.apiCallTimeout(StoredKeys.WRITTEN_WITHIN) }
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /**
     * Whether the customer stored a key for any vendor, LLM or embedding:
     * Query on the table key (PK customerId) with a filter on a non-empty
     * apiKey, projected to aiVendor only, so no ciphertext is read. The
     * placeholder rows onboarding writes hold no apiKey and never count.
     * Pages on until a match, since a filter applies after each page.
     */
    suspend fun hasStoredVendorKey(customerId: String): Boolean =
        anyRowWithSecret(CUSTOMER_API_KEY_TABLE, customerId, "apiKey", AI_VENDOR_KEY, excludeFlagged = listOf(STAGED_FLAG, HELD_FOR_DELETION_KEY))

    /**
     * Whether the customer stored credentials for the tool [toolType]: Query
     * on the table key (PK customerId, SK toolType = [toolType]) with a
     * filter on non-empty credentials, projected to toolType only.
     */
    suspend fun hasToolCredentials(customerId: String, toolType: String): Boolean =
        anyRowWithSecret(
            DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE, customerId,
            DynamoDBConstants.TOOL_CREDENTIALS_KEY, DynamoDBConstants.TOOL_TYPE_KEY, sortKeyEquals = toolType
        )

    private suspend fun anyRowWithSecret(
        table: String,
        customerId: String,
        secretAttribute: String,
        sortKey: String,
        sortKeyEquals: String? = null,
        excludeFlagged: List<String> = emptyList(),
    ): Boolean = withContext(Dispatchers.IO) {
        val values = mutableMapOf(
            ":cid" to AttributeValue.builder().s(customerId).build(),
            ":zero" to AttributeValue.builder().n("0").build()
        )
        var keyCondition = "#cid = :cid"
        if (sortKeyEquals != null) {
            keyCondition += " AND #sk = :sk"
            values[":sk"] = AttributeValue.builder().s(sortKeyEquals).build()
        }
        val names = mutableMapOf("#cid" to CUSTOMER_ID_KEY, "#sk" to sortKey, "#secret" to secretAttribute)
        var filter = "attribute_exists(#secret) AND size(#secret) > :zero"
        excludeFlagged.forEachIndexed { i, flag ->
            filter += " AND attribute_not_exists(#flag$i)"
            names["#flag$i"] = flag
        }
        var startKey: Map<String, AttributeValue>? = null
        do {
            val request = QueryRequest.builder()
                .tableName(table)
                .keyConditionExpression(keyCondition)
                .filterExpression(filter)
                .projectionExpression("#sk")
                .expressionAttributeNames(names)
                .expressionAttributeValues(values)
                .consistentRead(true)
            if (!startKey.isNullOrEmpty()) request.exclusiveStartKey(startKey)
            val response = dynamoDbClient.query(request.build())
            if (response.count() > 0) return@withContext true
            startKey = response.lastEvaluatedKey().takeIf { response.hasLastEvaluatedKey() && it.isNotEmpty() }
        } while (startKey != null)
        false
    }

    /**
     * Deletes the vendor's key, and before it one that is being checked: [promoteStagedApiKey] would store that afterwards.
     * Two DeleteItems by the table key.
     */
    suspend fun deleteCustomerApiKey(customerId: String, aiVendor: String) =
        withContext(Dispatchers.IO) {
            try {
                for (row in listOf(aiVendor + STAGED_SUFFIX, aiVendor)) {
                    dynamoDbClient.deleteItem(
                        DeleteItemRequest.builder()
                            .tableName(CUSTOMER_API_KEY_TABLE)
                            .key(mapOf(CUSTOMER_ID_KEY to s(customerId), AI_VENDOR_KEY to s(row)))
                            .build()
                    )
                }
                logger.info("Deleted API key for $customerId / $aiVendor")
            } catch (e: Exception) {
                logger.error("Failed to delete API key for $customerId / $aiVendor", e)
                throw e
            }
        }

    /** Removes the row [name] of a key that nobody checks first, unless it holds another key than the one of version [known] ([StoredKeys.remove]). */
    suspend fun removeKnownKey(place: KeyPlace, customerId: String, name: String, known: String): Boolean =
        storedKeys.remove(place, customerId, name, known).also { logger.info("Key of $name for $customerId: ${if (it) "removed" else "another one is stored"}") }

    /**
     * Deletes every key row of the customer: AI vendors and the embedding
     * rows (VOYAGE, HUGGINGFACE), and every key that is being checked.
     * Returns how many vendor rows held a key.
     */
    suspend fun deleteAllCustomerApiKeys(customerId: String): Int {
        val (staged, rows) = vendorItemsAndStaged(customerId).partition { it[AI_VENDOR_KEY]?.s().orEmpty().endsWith(STAGED_SUFFIX) }
        (staged + rows).mapNotNull { it[AI_VENDOR_KEY]?.s()?.removeSuffix(STAGED_SUFFIX) }.distinct().forEach { deleteCustomerApiKey(customerId, it) }
        return rows.count { !it["apiKey"]?.s().isNullOrBlank() }
    }

    /**
     * Deletes the customer's own vector DB connection. Returns true when
     * there was one. A DeleteItem on the table key (customerId), conditional
     * on the row holding no platform cluster assignment; a row that holds
     * one keeps it (the customer's PAYGO vectors live there) and loses only
     * the connection, with one UpdateItem.
     */
    suspend fun deleteCustomerVectorDBConfig(customerId: String): Boolean = withContext(Dispatchers.IO) {
        val key = mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build())
        try {
            dynamoDbClient.deleteItem(
                DeleteItemRequest.builder()
                    .tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE)
                    .key(key)
                    .conditionExpression("attribute_not_exists(#cluster)")
                    .expressionAttributeNames(mapOf("#cluster" to PlatformVectorDbAssignmentRepository.PLATFORM_CLUSTER_ID))
                    .returnValues(ReturnValue.ALL_OLD)
                    .build()
            ).attributes().isNotEmpty()
        } catch (e: ConditionalCheckFailedException) {
            val old = dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE)
                    .key(key)
                    .updateExpression("REMOVE #endpoint, #token, #vendor, #valid, #setOn")
                    .conditionExpression("attribute_exists(#cid)")
                    .expressionAttributeNames(mapOf(
                        "#endpoint" to VECTOR_DB_ENDPOINT, "#token" to VECTOR_DB_TOKEN,
                        "#vendor" to VENDOR_KEY, "#valid" to VECTOR_DB_CONFIG_VALID, "#setOn" to KEY_SET_ON, "#cid" to CUSTOMER_ID_KEY,
                    ))
                    .returnValues(ReturnValue.UPDATED_OLD)
                    .build()
            ).attributes()
            !old[VECTOR_DB_ENDPOINT]?.s().isNullOrBlank()
        }
    }

    suspend fun initCustomerApiKey(
        customerId: String,
        aiVendor: String
    ) = withContext(Dispatchers.IO) {
        try {
            // Initial state: Valid = false, no apiKey
            val item = withTimestamps(mapOf(
                CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                AI_VENDOR_KEY to AttributeValue.builder().s(aiVendor).build(),
                "isAPIKeyValid" to AttributeValue.builder().bool(false).build()
            ))

            val putReq = PutItemRequest.builder()
                .tableName(CUSTOMER_API_KEY_TABLE)
                .item(item)
                .build()

            dynamoDbClient.putItem(putReq)
            logger.info("Initialized API key status for $customerId vendor $aiVendor")
        } catch (e: Exception) {
            logger.error("Failed to init API key status", e)
            // Non-blocking error for onboarding — logging is safer than throwing.
        }
    }

    suspend fun getCustomerApiKeys(customerId: String): List<com.genflowly.models.AIVendorAPIKeyStatus> =
        withContext(Dispatchers.IO) {
            getCustomerVendorItems(customerId).mapNotNull { item ->
                val vendorStr = item[AI_VENDOR_KEY]?.s() ?: return@mapNotNull null
                // Skips embedding-only rows (VOYAGE); any other vendor id is valid
                val aiVendor = AIVendor.fromStoredNameOrNull(vendorStr) ?: return@mapNotNull null

                // Check explicitly stored validation status AND presence of actual key
                val isStoredValid = item["isAPIKeyValid"]?.bool() ?: false
                val hasKey = !item["apiKey"]?.s().isNullOrBlank()

                // Legacy items may lack the flag: assume valid when a key exists.
                // A TRUE flag with a MISSING key still reads as invalid.
                val isValid = if (item.containsKey("isAPIKeyValid")) {
                    isStoredValid && hasKey
                } else {
                    hasKey
                }

                val status = if (!hasKey) {
                    com.genflowly.models.APIKeyStatus.NOT_SET
                } else if (isValid) {
                    com.genflowly.models.APIKeyStatus.VALID
                } else {
                    com.genflowly.models.APIKeyStatus.INVALID
                }

                com.genflowly.models.AIVendorAPIKeyStatus(
                    aiVendor = aiVendor,
                    isAPIKeyValid = isValid,
                    status = status,
                    selectedModel = item["selectedModel"]?.s(),
                    priority = item["priority"]?.n()?.toIntOrNull(),
                    thinkingLevel = item["thinkingLevel"]?.s(),
                    savedAt = KeyPlace.VENDOR.savedAt(item),
                )
            }
        }

    // ─── Vector DB config ─────────────────────────────────────────────────────

    /**
     * Stores the customer's own vector DB connection; [known] as in [StoredKeys]. A platform cluster
     * assignment on the row stays: the vectors the customer wrote while on PAYGO stay there until deleted.
     */
    suspend fun saveCustomerVectorDBConfig(
        customerId: String,
        vendor: String,
        encryptedEndpoint: String,
        /** Null for a connection sealed on the device: the whole document sits in the endpoint attribute. */
        encryptedToken: String?,
        setOn: String = KEY_SET_ON_WEBSITE,
        known: String? = null,
    ): KeySave = storedKeys.save(
        KeyPlace.VECTOR_DB, customerId, null, listOf(encryptedEndpoint, encryptedToken), known, setOn,
        beside = mapOf(VENDOR_KEY to s(vendor), VECTOR_DB_CONFIG_VALID to bool(true)),
    ).also { logger.info("Vector DB connection for $customerId: ${outcome(it)}") }

    /**
     * The customer's vector DB row as stored (vendor, encrypted endpoint and token, updatedAt,
     * setOn), or null without one holding an endpoint: a platform cluster assignment alone is none.
     */
    suspend fun getCustomerVectorDBConfigItem(customerId: String): Map<String, AttributeValue>? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()))
                .consistentRead(true)
                .build()
        ).item()
        item?.takeIf { !it[VECTOR_DB_ENDPOINT]?.s().isNullOrBlank() }
    }

    /**
     * Whether the customer has a vector DB connection of their own: one
     * GetItem on the table key (customerId), projected to the endpoint. A
     * row holding only a platform cluster assignment is not one.
     */
    suspend fun hasVectorDBConfig(customerId: String): Boolean = withContext(Dispatchers.IO) {
        val response = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()))
                .projectionExpression("#endpoint")
                .expressionAttributeNames(mapOf("#endpoint" to VECTOR_DB_ENDPOINT))
                .consistentRead(true)
                .build()
        )
        response.hasItem() && !response.item()[VECTOR_DB_ENDPOINT]?.s().isNullOrBlank()
    }

    /** The state of the customer's own vector DB connection, or no item without one. A read that fails throws: it says nothing of the connection. */
    suspend fun getCustomerVectorDBConfigStatusList(customerId: String): List<com.genflowly.models.VectorDBConfigStatus> {
        val item = getCustomerVectorDBConfigItem(customerId) ?: return emptyList()
        val valid = item["isConfigValid"]?.bool() == true
        return listOf(
            com.genflowly.models.VectorDBConfigStatus(
                vendor = item[VENDOR_KEY]?.s() ?: "Zilliz",
                isConfigValid = valid,
                status = if (valid) com.genflowly.models.VectorDBConfigStatusValue.PRESENT else com.genflowly.models.VectorDBConfigStatusValue.NOT_SET,
                updateSuccessful = true,
                savedAt = KeyPlace.VECTOR_DB.savedAt(item),
            )
        )
    }

    // ─── Tool credentials ─────────────────────────────────────────────────────

    /**
     * Stores the tool's key with where it may be sent ([addresses], or no list), its settings, or both; what is null stays as it is.
     * A key's list goes with it: with [unlessListed] a key without one replaces none that has one. [knownSavedAt] is [StoredKeys]'
     * `known`.
     */
    suspend fun saveCustomerToolCredentials(
        customerId: String,
        toolType: String,
        authType: String,
        encryptedCredentials: String?,
        settingsJson: String? = null,
        setOn: String = KEY_SET_ON_WEBSITE,
        addresses: List<String>? = null,
        unlessListed: Boolean = false,
        knownSavedAt: String? = null,
    ): KeySave {
        if (encryptedCredentials == null) return KeySave.Saved(saveToolSettings(customerId, toolType, checkNotNull(settingsJson)))
        val beside = mapOf(
            DynamoDBConstants.TOOL_AUTH_TYPE_KEY to s(authType),
            DynamoDBConstants.TOOL_KEY_ADDRESSES_KEY to addresses?.let { s(KeyAddressList.of(encryptedCredentials, it)) },
        ) + (settingsJson?.let { mapOf(DynamoDBConstants.TOOL_SETTINGS_KEY to s(it)) } ?: emptyMap())
        return storedKeys.save(
            KeyPlace.TOOL, customerId, toolType, listOf(encryptedCredentials), knownSavedAt, setOn, beside, unlessListed,
        ).also { logger.info("Key of $toolType for $customerId: ${outcome(it)}") }
    }

    /** The tool's row with [settingsJson]: one UpdateItem by the table key. It sets no time: every time on the row is the key's. */
    private suspend fun saveToolSettings(customerId: String, toolType: String, settingsJson: String): Map<String, AttributeValue> =
        withContext(Dispatchers.IO) {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE)
                    .key(mapOf(CUSTOMER_ID_KEY to s(customerId), DynamoDBConstants.TOOL_TYPE_KEY to s(toolType)))
                    .updateExpression("SET #settings = :settings")
                    .expressionAttributeNames(mapOf("#settings" to DynamoDBConstants.TOOL_SETTINGS_KEY))
                    .expressionAttributeValues(mapOf(":settings" to s(settingsJson)))
                    .returnValues(ReturnValue.ALL_NEW)
                    .build()
            ).attributes().also { logger.info("Saved tool settings for $customerId / $toolType") }
        }

    /**
     * Gives the key in [row] its list of [addresses], if the row still holds that key and nobody gave
     * it a list since it was read: one conditional UpdateItem by the table key. Whether it was written.
     */
    suspend fun listToolKeyAddresses(customerId: String, row: Map<String, AttributeValue>, addresses: List<String>): Boolean =
        withContext(Dispatchers.IO) {
            val stored = row[DynamoDBConstants.TOOL_CREDENTIALS_KEY]?.s() ?: return@withContext false
            val toolType = row[DynamoDBConstants.TOOL_TYPE_KEY]?.s() ?: return@withContext false
            val before = row[DynamoDBConstants.TOOL_KEY_ADDRESSES_KEY]
            val values = mutableMapOf(
                ":stored" to AttributeValue.builder().s(stored).build(),
                ":addresses" to AttributeValue.builder().s(KeyAddressList.of(stored, addresses)).build(),
            )
            if (before != null) values[":before"] = before
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE)
                        .key(mapOf(
                            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                            DynamoDBConstants.TOOL_TYPE_KEY to AttributeValue.builder().s(toolType).build(),
                        ))
                        .updateExpression("SET #addresses = :addresses")
                        .conditionExpression(
                            "#credentials = :stored AND " + if (before == null) "attribute_not_exists(#addresses)" else "#addresses = :before"
                        )
                        .expressionAttributeNames(mapOf(
                            "#credentials" to DynamoDBConstants.TOOL_CREDENTIALS_KEY,
                            "#addresses" to DynamoDBConstants.TOOL_KEY_ADDRESSES_KEY,
                        ))
                        .expressionAttributeValues(values)
                        .build()
                )
                true
            } catch (_: ConditionalCheckFailedException) {
                false
            }
        }

    /** One page of every customer's key rows. A Scan: only the one-time KeyAddressMigration calls it, never a request. */
    suspend fun scanToolCredentials(startKey: Map<String, AttributeValue>?): ToolCredentialsPage = withContext(Dispatchers.IO) {
        val request = ScanRequest.builder().tableName(DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE).limit(KEY_SCAN_PAGE_SIZE)
        if (!startKey.isNullOrEmpty()) request.exclusiveStartKey(startKey)
        val response = dynamoDbClient.scan(request.build())
        ToolCredentialsPage(response.items(), response.lastEvaluatedKey().takeIf { response.hasLastEvaluatedKey() && it.isNotEmpty() })
    }

    private val keyAddressMigrationKey = mapOf(
        CUSTOMER_ID_KEY to AttributeValue.builder().s(DynamoDBConstants.KEY_ADDRESS_MIGRATION_ITEM_ID).build(),
        DynamoDBConstants.TOOL_TYPE_KEY to AttributeValue.builder().s(DynamoDBConstants.KEY_ADDRESS_MIGRATION_SORT_KEY).build(),
    )

    /** Whether every connector key has its list, so that one without is sent nowhere: one GetItem of the marker. */
    suspend fun isKeyAddressMigrationDone(): Boolean = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE).key(keyAddressMigrationKey).build()
        ).item()?.get("completedAt") != null
    }

    suspend fun markKeyAddressMigrationDone(): Unit = withContext(Dispatchers.IO) {
        dynamoDbClient.putItem(
            PutItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE)
                .item(keyAddressMigrationKey + ("completedAt" to AttributeValue.builder().s(java.time.Instant.now().toString()).build()))
                .build()
        )
    }

    suspend fun getCustomerToolCredentials(
        customerId: String,
        toolType: String,
    ): Map<String, AttributeValue>? = withContext(Dispatchers.IO) {
        val response = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE)
                .key(mapOf(
                    CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    DynamoDBConstants.TOOL_TYPE_KEY to AttributeValue.builder().s(toolType).build(),
                ))
                .consistentRead(true)
                .build()
        )
        response.item()?.takeIf { it.isNotEmpty() }
    }

    /** Every tool credential row of the customer: a Query on the table key (PK customerId). */
    suspend fun listCustomerToolCredentials(customerId: String): List<Map<String, AttributeValue>> =
        withContext(Dispatchers.IO) {
            dynamoDbClient.queryAll(
                QueryRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE)
                    .keyConditionExpression("#cid = :cid")
                    .expressionAttributeNames(mapOf("#cid" to CUSTOMER_ID_KEY))
                    .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                    .consistentRead(true)
                    .build()
            )
        }

    suspend fun deleteCustomerToolCredentials(customerId: String, toolType: String) =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.deleteItem(
                    DeleteItemRequest.builder()
                        .tableName(DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE)
                        .key(mapOf(
                            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                            DynamoDBConstants.TOOL_TYPE_KEY to AttributeValue.builder().s(toolType).build(),
                        ))
                        .build()
                )
                logger.info("Deleted tool credentials for $customerId / $toolType")
            } catch (e: Exception) {
                logger.error("Failed to delete tool credentials for $customerId / $toolType", e)
                throw e
            }
        }

    /**
     * Removes the credentials from every tool row of the customer, connectors'
     * included. A row that also holds non-secret settings keeps them; any
     * other row is deleted. Returns how many rows held credentials.
     */
    suspend fun removeAllToolCredentials(customerId: String): Int {
        var removed = 0
        for (row in listCustomerToolCredentials(customerId)) {
            val toolType = row[DynamoDBConstants.TOOL_TYPE_KEY]?.s() ?: continue
            val hadCredentials = !row[DynamoDBConstants.TOOL_CREDENTIALS_KEY]?.s().isNullOrBlank()
            if (row.containsKey(DynamoDBConstants.TOOL_SETTINGS_KEY)) {
                if (hadCredentials) removeToolCredentialsKeepingSettings(customerId, toolType)
            } else {
                deleteCustomerToolCredentials(customerId, toolType)
            }
            if (hadCredentials) removed++
        }
        return removed
    }

    private suspend fun removeToolCredentialsKeepingSettings(customerId: String, toolType: String) =
        withContext(Dispatchers.IO) {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        DynamoDBConstants.TOOL_TYPE_KEY to AttributeValue.builder().s(toolType).build(),
                    ))
                    .updateExpression("REMOVE #credentials, #authType, #addresses")
                    .expressionAttributeNames(mapOf(
                        "#credentials" to DynamoDBConstants.TOOL_CREDENTIALS_KEY,
                        "#authType" to DynamoDBConstants.TOOL_AUTH_TYPE_KEY,
                        "#addresses" to DynamoDBConstants.TOOL_KEY_ADDRESSES_KEY,
                    ))
                    .build()
            )
            logger.info("Removed tool credentials for $customerId / $toolType, kept its settings")
        }

    companion object {
        private const val KEY_SCAN_PAGE_SIZE = 100
        /** Sort-key suffix of a key's staging item while the vendor checks it (UA-507). */
        private const val STAGED_SUFFIX = "#PENDING"
        private const val STAGED_FLAG = "staged"
        private val VALID_KEY = mapOf("isAPIKeyValid" to AttributeValue.builder().bool(true).build())
        const val VECTOR_DB_ENDPOINT = "endpoint"
        const val VECTOR_DB_TOKEN = "token"
        private const val VECTOR_DB_CONFIG_VALID = "isConfigValid"
    }
}
