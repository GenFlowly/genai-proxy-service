package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_API_KEY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE
import com.genflowly.DynamoDBConstants.KEY_SET_ON
import com.genflowly.DynamoDBConstants.KEY_SET_ON_WEBSITE
import com.genflowly.DynamoDBConstants.VENDOR_KEY
import com.genflowly.models.AIVendor
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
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

    suspend fun getCustomerApiKey(aiVendor: String, customerId: String): String? =
        withContext(Dispatchers.IO) {
        val key = mapOf(
            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId)
                .build(),
            AI_VENDOR_KEY to AttributeValue.builder().s(aiVendor).build()
        )

        val request =
            GetItemRequest.builder().tableName(CUSTOMER_API_KEY_TABLE).key(key)
                .build()

        val response = dynamoDbClient.getItem(request)
            return@withContext response.item()?.get("apiKey")?.s()
    }

    suspend fun saveCustomerApiKey(
        customerId: String,
        aiVendor: String,
        encryptedKey: String,
        setOn: String = KEY_SET_ON_WEBSITE,
    ) = withContext(Dispatchers.IO) {
        try {
            // UpdateItem (not PutItem) so re-saving a key preserves the
            // customer's selectedModel/priority config on the same item.
            val now = java.time.Instant.now().toString()
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_API_KEY_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        AI_VENDOR_KEY to AttributeValue.builder().s(aiVendor).build()
                    ))
                    .updateExpression(
                        "SET apiKey = :k, isAPIKeyValid = :v, updatedAt = :now, #setOn = :setOn, " +
                                "createdAt = if_not_exists(createdAt, :now)"
                    )
                    .expressionAttributeNames(mapOf("#setOn" to KEY_SET_ON))
                    .expressionAttributeValues(mapOf(
                        ":k" to AttributeValue.builder().s(encryptedKey).build(),
                        ":v" to AttributeValue.builder().bool(true).build(),
                        ":now" to AttributeValue.builder().s(now).build(),
                        ":setOn" to AttributeValue.builder().s(setOn).build(),
                    ))
                    .build()
            )
            logger.info("Saved API key for $customerId to DynamoDB")
        } catch (e: Exception) {
            logger.error("Failed to save API key to DynamoDB", e)
            throw e
        }
    }

    /**
     * Store the customer's selected model and failover priority (1 = primary)
     * for a vendor. Conditional on a stored key — config for a keyless vendor
     * is meaningless, so the caller gets ConditionalCheckFailedException.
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
            ":now" to AttributeValue.builder().s(java.time.Instant.now().toString()).build()
        )
        val update = if (clearThinking) {
            "SET selectedModel = :m, #p = :p, updatedAt = :now REMOVE thinkingLevel"
        } else {
            values[":t"] = AttributeValue.builder().s(thinkingLevel).build()
            "SET selectedModel = :m, #p = :p, thinkingLevel = :t, updatedAt = :now"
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

    /** Raw CustomerVendorApiKeys items for one customer (encrypted keys included): a Query on the table key (PK customerId). */
    suspend fun getCustomerVendorItems(customerId: String): List<Map<String, AttributeValue>> =
        withContext(Dispatchers.IO) {
            val request = QueryRequest.builder()
                .tableName(CUSTOMER_API_KEY_TABLE)
                .keyConditionExpression("#cid = :cid")
                .expressionAttributeNames(mapOf("#cid" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                .build()
            // A key under validation sits in its staging item; it is no vendor row yet.
            dynamoDbClient.queryAll(request).filterNot { it[AI_VENDOR_KEY]?.s().orEmpty().endsWith(STAGED_SUFFIX) }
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
     * The staged key becomes the vendor's key (same ciphertext, through
     * [saveCustomerApiKey] so the customer's model config on the row is
     * kept), and the staging item goes. False when there is nothing staged.
     */
    suspend fun promoteStagedApiKey(customerId: String, aiVendor: String, setOn: String = KEY_SET_ON_WEBSITE): Boolean {
        val encrypted = withContext(Dispatchers.IO) {
            dynamoDbClient.getItem(
                GetItemRequest.builder()
                    .tableName(CUSTOMER_API_KEY_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        AI_VENDOR_KEY to AttributeValue.builder().s(aiVendor + STAGED_SUFFIX).build()
                    ))
                    .consistentRead(true)
                    .build()
            ).item()?.get("apiKey")?.s()
        } ?: return false
        saveCustomerApiKey(customerId, aiVendor, encrypted, setOn)
        deleteStagedApiKey(customerId, aiVendor)
        return true
    }

    suspend fun deleteStagedApiKey(customerId: String, aiVendor: String) =
        deleteCustomerApiKey(customerId, aiVendor + STAGED_SUFFIX)

    /**
     * Whether the customer stored a key for any vendor, LLM or embedding:
     * Query on the table key (PK customerId) with a filter on a non-empty
     * apiKey, projected to aiVendor only, so no ciphertext is read. The
     * placeholder rows onboarding writes hold no apiKey and never count.
     * Pages on until a match, since a filter applies after each page.
     */
    suspend fun hasStoredVendorKey(customerId: String): Boolean =
        anyRowWithSecret(CUSTOMER_API_KEY_TABLE, customerId, "apiKey", AI_VENDOR_KEY, excludeFlagged = STAGED_FLAG)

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
        excludeFlagged: String? = null,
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
        if (excludeFlagged != null) {
            filter += " AND attribute_not_exists(#flag)"
            names["#flag"] = excludeFlagged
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
            if (!startKey.isNullOrEmpty()) request.exclusiveStartKey(startKey)
            val response = dynamoDbClient.query(request.build())
            if (response.count() > 0) return@withContext true
            startKey = response.lastEvaluatedKey().takeIf { response.hasLastEvaluatedKey() && it.isNotEmpty() }
        } while (startKey != null)
        false
    }

    suspend fun deleteCustomerApiKey(customerId: String, aiVendor: String) =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.deleteItem(
                    DeleteItemRequest.builder()
                        .tableName(CUSTOMER_API_KEY_TABLE)
                        .key(mapOf(
                            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                            AI_VENDOR_KEY to AttributeValue.builder().s(aiVendor).build()
                        ))
                        .build()
                )
                logger.info("Deleted API key for $customerId / $aiVendor")
            } catch (e: Exception) {
                logger.error("Failed to delete API key for $customerId / $aiVendor", e)
                throw e
            }
        }

    /**
     * Deletes every key row of the customer: AI vendors and the embedding
     * rows (VOYAGE, HUGGINGFACE). Returns how many of them held a key.
     */
    suspend fun deleteAllCustomerApiKeys(customerId: String): Int {
        val rows = getCustomerVendorItems(customerId)
        rows.mapNotNull { it[AI_VENDOR_KEY]?.s() }.forEach { deleteCustomerApiKey(customerId, it) }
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
                    thinkingLevel = item["thinkingLevel"]?.s()
                )
            }
        }

    // ─── Vector DB config ─────────────────────────────────────────────────────

    /**
     * Stores the customer's own vector DB connection: one UpdateItem on the
     * table key (customerId). UpdateItem, not PutItem, so a platform cluster
     * assignment on the row stays: the vectors the customer wrote while on
     * PAYGO stay there until deleted.
     */
    suspend fun saveCustomerVectorDBConfig(
        customerId: String,
        vendor: String,
        encryptedEndpoint: String,
        /** Null for a connection sealed on the device: the whole document sits in the endpoint attribute. */
        encryptedToken: String?,
        setOn: String = KEY_SET_ON_WEBSITE,
    ) = withContext(Dispatchers.IO) {
        try {
            val now = java.time.Instant.now().toString()
            val values = mutableMapOf(
                ":vendor" to AttributeValue.builder().s(vendor).build(),
                ":endpoint" to AttributeValue.builder().s(encryptedEndpoint).build(),
                ":valid" to AttributeValue.builder().bool(true).build(),
                ":now" to AttributeValue.builder().s(now).build(),
                ":setOn" to AttributeValue.builder().s(setOn).build(),
            )
            val set = "SET #vendor = :vendor, #endpoint = :endpoint, #valid = :valid, updatedAt = :now, #setOn = :setOn, createdAt = if_not_exists(createdAt, :now)"
            val update = if (encryptedToken == null) {
                "$set REMOVE #token"
            } else {
                values[":token"] = AttributeValue.builder().s(encryptedToken).build()
                "$set, #token = :token"
            }
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE)
                    .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()))
                    .updateExpression(update)
                    .expressionAttributeNames(mapOf(
                        "#vendor" to VENDOR_KEY, "#endpoint" to VECTOR_DB_ENDPOINT, "#token" to VECTOR_DB_TOKEN,
                        "#valid" to VECTOR_DB_CONFIG_VALID, "#setOn" to KEY_SET_ON,
                    ))
                    .expressionAttributeValues(values)
                    .build()
            )
            logger.info("Saved Vector DB Config for $customerId to DynamoDB")
        } catch (e: Exception) {
            logger.error("Failed to save Vector DB config to DynamoDB", e)
            throw e
        }
    }

    /**
     * The customer's vector DB row as stored (vendor, encrypted endpoint and token, updatedAt,
     * setOn), or null without one holding an endpoint: a platform cluster assignment alone is none.
     */
    suspend fun getCustomerVectorDBConfigItem(customerId: String): Map<String, AttributeValue>? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()))
                .build()
        ).item()
        item?.takeIf { !it[VECTOR_DB_ENDPOINT]?.s().isNullOrBlank() }
    }

    /**
     * Whether the customer has a vector DB connection of their own: one
     * GetItem on the table key (customerId), projected to the endpoint. A
     * row holding only a platform cluster assignment is not one. Unlike
     * [getCustomerVectorDBConfigStatusList], a DynamoDB failure throws
     * rather than reading as "none".
     */
    suspend fun hasVectorDBConfig(customerId: String): Boolean = withContext(Dispatchers.IO) {
        val response = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()))
                .projectionExpression("#endpoint")
                .expressionAttributeNames(mapOf("#endpoint" to VECTOR_DB_ENDPOINT))
                .build()
        )
        response.hasItem() && !response.item()[VECTOR_DB_ENDPOINT]?.s().isNullOrBlank()
    }

    suspend fun getCustomerVectorDBConfigStatusList(customerId: String): List<com.genflowly.models.VectorDBConfigStatus> = withContext(Dispatchers.IO) {
        try {
            val getReq = GetItemRequest.builder()
                .tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE)
                .key(mapOf(
                    CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()
                ))
                .build()

            val response = dynamoDbClient.getItem(getReq)

            // A row holding only a platform cluster assignment is not the
            // customer's vector DB: it reads as none, as no row does.
            if (response.hasItem() && !response.item()[VECTOR_DB_ENDPOINT]?.s().isNullOrBlank()) {
                val item = response.item()
                val status = if (item["isConfigValid"]?.bool() == true) {
                    com.genflowly.models.VectorDBConfigStatusValue.PRESENT
                } else {
                    com.genflowly.models.VectorDBConfigStatusValue.NOT_SET
                }

                listOf(
                    com.genflowly.models.VectorDBConfigStatus(
                        vendor = item[VENDOR_KEY]?.s() ?: "Zilliz",
                        isConfigValid = item["isConfigValid"]?.bool() ?: false,
                        status = status,
                        updateSuccessful = true
                    )
                )
            } else {
                emptyList()
            }
        } catch (e: Exception) {
            logger.error("Failed to get Vector DB config status list from DynamoDB", e)
            emptyList()
        }
    }

    // ─── Tool credentials ─────────────────────────────────────────────────────

    /**
     * Upserts the provided pieces of one tool's item. UpdateItem, not PutItem:
     * a credentials write must not clobber stored settings and a settings
     * write must work on its own — even creating the item when the customer
     * has no stored key at all (platform-key users tuning limits). Null
     * arguments leave their attribute untouched, but new credentials always
     * replace where the old ones could be sent: [addresses], or no list. With [unlessListed] they are
     * written only while the key they would replace has no list of its own. Whether it was written.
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
    ): Boolean = withContext(Dispatchers.IO) {
        try {
            val before = if (unlessListed && encryptedCredentials != null) getCustomerToolCredentials(customerId, toolType).orEmpty() else null
            if (before != null && KeyAddressList.read(before) != null) return@withContext false
            val now = java.time.Instant.now().toString()
            var removes = ""
            val sets = mutableListOf(
                "updatedAt = :now",
                "createdAt = if_not_exists(createdAt, :now)",
            )
            val values = mutableMapOf<String, AttributeValue>(
                ":now" to AttributeValue.builder().s(now).build(),
            )
            val names = mutableMapOf<String, String>()
            if (encryptedCredentials != null) {
                sets += "#credentials = :credentials"
                sets += "#authType = :authType"
                sets += "#setOn = :setOn"
                names["#credentials"] = DynamoDBConstants.TOOL_CREDENTIALS_KEY
                names["#authType"] = DynamoDBConstants.TOOL_AUTH_TYPE_KEY
                names["#setOn"] = KEY_SET_ON
                values[":credentials"] = AttributeValue.builder().s(encryptedCredentials).build()
                values[":authType"] = AttributeValue.builder().s(authType).build()
                values[":setOn"] = AttributeValue.builder().s(setOn).build()
                sets += "#savedAt = :now"
                names["#savedAt"] = DynamoDBConstants.TOOL_KEY_SAVED_AT_KEY
                names["#addresses"] = DynamoDBConstants.TOOL_KEY_ADDRESSES_KEY
                if (addresses != null) {
                    sets += "#addresses = :addresses"
                    values[":addresses"] = AttributeValue.builder().s(KeyAddressList.of(encryptedCredentials, addresses)).build()
                } else {
                    removes = " REMOVE #addresses"
                }
            }
            if (settingsJson != null) {
                sets += "#settings = :settings"
                names["#settings"] = DynamoDBConstants.TOOL_SETTINGS_KEY
                values[":settings"] = AttributeValue.builder().s(settingsJson).build()
            }
            val update = UpdateItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE)
                .key(mapOf(
                    CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    DynamoDBConstants.TOOL_TYPE_KEY to AttributeValue.builder().s(toolType).build(),
                ))
                .updateExpression("SET " + sets.joinToString(", ") + removes)
            if (before != null) {
                // A list written for another key than the stored one is none. Any list saved since the read is one.
                val others = before[DynamoDBConstants.TOOL_KEY_ADDRESSES_KEY]
                update.conditionExpression(if (others == null) "attribute_not_exists(#addresses)" else "#addresses = :others")
                if (others != null) values[":others"] = others
            }
            update.expressionAttributeValues(values)
            if (names.isNotEmpty()) update.expressionAttributeNames(names)
            dynamoDbClient.updateItem(update.build())
            logger.info("Saved tool credentials for $customerId / $toolType")
            true
        } catch (_: ConditionalCheckFailedException) {
            false
        } catch (e: Exception) {
            logger.error("Failed to save tool credentials for $customerId / $toolType", e)
            throw e
        }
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
                    .updateExpression("REMOVE #credentials, #authType, #addresses, #savedAt")
                    .expressionAttributeNames(mapOf(
                        "#credentials" to DynamoDBConstants.TOOL_CREDENTIALS_KEY,
                        "#authType" to DynamoDBConstants.TOOL_AUTH_TYPE_KEY,
                        "#addresses" to DynamoDBConstants.TOOL_KEY_ADDRESSES_KEY,
                        "#savedAt" to DynamoDBConstants.TOOL_KEY_SAVED_AT_KEY,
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
        const val VECTOR_DB_ENDPOINT = "endpoint"
        const val VECTOR_DB_TOKEN = "token"
        private const val VECTOR_DB_CONFIG_VALID = "isConfigValid"
    }
}
