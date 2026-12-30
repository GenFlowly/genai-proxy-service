package com.genflowly.repository

import com.genflowly.utils.mapConcurrently
import com.genflowly.DynamoDBConstants
import com.genflowly.config.AppConfig
import com.genflowly.messages.AccountMessage
import com.genflowly.messages.invalidInput
import com.genflowly.utils.LogSanitize
import com.genflowly.DynamoDBConstants.CLIENT_SORT_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_EMAIL_LOWER_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.SUB_PARTITION_KEY
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAccount
import com.genflowly.models.CustomerEntitlements
import com.genflowly.models.EmbeddingModelLockedException
import com.genflowly.models.api.AIConfigPreferences
import com.genflowly.utils.nameShownToOthers
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import com.genflowly.models.AIConfig
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValuesOnConditionCheckFailure
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/**
 * Data access for the CustomerProfile, UsernameLookup and CustomerPreferences
 * tables.
 *
 * Username generation/reservation (conditional-put uniqueness with retry) and
 * the lazy backfill-on-read stay here deliberately: they are storage-level
 * uniqueness/consistency invariants of the UsernameLookup table, exercised on
 * both write and read paths. Profile domain policy lives in
 * CustomerProfileService.
 */
class CustomerProfileRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger
) {

    private suspend fun generateAndReserveUsername(sub: String, client: String, customerId: String, name: String?): String {
        var attempt = 0
        // Other people see usernames, so one is never made from a name that is an email address.
        val baseUsername = nameShownToOthers(name)?.lowercase()?.replace(Regex("[^a-z0-9]"), "")?.takeIf { it.isNotBlank() } ?: "user"

        while(attempt < 3) {
            val hash = java.util.UUID.randomUUID().toString().substring(0, 6)
            val generatedUsername = "$baseUsername-$hash"

            try {
                val putUsernameReq = PutItemRequest.builder()
                    .tableName(DynamoDBConstants.USERNAME_LOOKUP_TABLE)
                    .item(mapOf(
                        "username" to AttributeValue.builder().s(generatedUsername).build(),
                        "recordType" to AttributeValue.builder().s("USER").build(),
                        "customerId" to AttributeValue.builder().s(customerId).build()
                    ))
                    .conditionExpression("attribute_not_exists(username)")
                    .build()
                dynamoDbClient.putItem(putUsernameReq)
                return generatedUsername
            } catch (e: ConditionalCheckFailedException) {
                attempt++
            }
        }
        throw IllegalStateException("Failed to generate unique username after 3 attempts")
    }

    /**
     * Writes a new profile row (PK sub, SK client) after reserving a
     * username. [verifiedEmail] is an address Auth0 marked verified, written
     * with [EMAIL_VERIFIED] true; nothing else may fill the email.
     * [accountClass] and [tier] are written only when given; a row without
     * them is unclassified (BYOK).
     */
    suspend fun onboardCustomer(
        sub: String,
        client: String,
        customerId: String,
        verifiedEmail: String?,
        name: String?,
        picture: String?,
        accountClass: AccountClass? = null,
        tier: AccountTier? = null
    ): String = withContext(Dispatchers.IO) {
        val generatedUsername = generateAndReserveUsername(sub, client, customerId, name)

        val baseItem = buildMap {
            put(SUB_PARTITION_KEY, AttributeValue.builder().s(sub).build())
            put(CLIENT_SORT_KEY, AttributeValue.builder().s(client).build())
            put("customerId", AttributeValue.builder().s(customerId).build())

            verifiedEmail?.takeIf { it.isNotBlank() }?.let {
                put("email", AttributeValue.builder().s(it).build())
                put(EMAIL_VERIFIED, AttributeValue.builder().bool(true).build())
            }
            // The emailIndex key; never blank, since DynamoDB refuses an empty index key.
            emailLowerOf(verifiedEmail)?.let { put(CUSTOMER_PROFILE_EMAIL_LOWER_KEY, AttributeValue.builder().s(it).build()) }
            name?.let { put("name", AttributeValue.builder().s(it).build()) }
            picture?.let {
                put("picture", AttributeValue.builder().s(it).build())
                put(PICTURE_FROM_USERINFO, AttributeValue.builder().bool(true).build())
            }

            put("username", AttributeValue.builder().s(generatedUsername).build())
            put("isDiscoverable", AttributeValue.builder().bool(false).build())
            put("onboardingCompleted", AttributeValue.builder().bool(false).build())
            accountClass?.let { put(ACCOUNT_CLASS, AttributeValue.builder().s(it.name).build()) }
            tier?.let { put(ACCOUNT_TIER, AttributeValue.builder().s(it.name).build()) }
            // A new account has no credentials yet, so every entitlement starts off.
            ENTITLEMENT_ATTRIBUTES.values.forEach { put(it, AttributeValue.builder().bool(false).build()) }
        }

        val item = withTimestamps(baseItem)

        val putReq = PutItemRequest.builder()
            .tableName(CUSTOMER_PROFILE_TABLE)
            .item(item)
            .build()

        dynamoDbClient.putItem(putReq)
        logger.info { "Onboarded user $sub in DynamoDB with customerId: $customerId" }
        generatedUsername
    }

    suspend fun getCustomerProfileByCustomerId(customerId: String): Map<String, AttributeValue>? =
        withContext(Dispatchers.IO) {
            val queryReq = QueryRequest.builder()
                .tableName(CUSTOMER_PROFILE_TABLE)
                .indexName(DynamoDBConstants.CUSTOMER_PROFILE_CUSTOMER_ID_GSI)
                .keyConditionExpression("customerId = :cid")
                .expressionAttributeValues(
                    mapOf(":cid" to AttributeValue.builder().s(customerId).build())
                )
                .limit(1)
                .build()

            val response = dynamoDbClient.query(queryReq)
            val item = response.items().firstOrNull() ?: return@withContext null

            // Defer to getCustomerProfile for username backfill when missing —
            // the item carries sub and client, so the keyed lookup can run.
            if (!item.containsKey("username") || item["username"]?.s().isNullOrBlank()) {
                val sub = item["sub"]?.s()
                val client = item["client"]?.s()
                if (sub != null && client != null) {
                    return@withContext getCustomerProfile(sub, client)
                }
            }
            item
        }

    /**
     * The profile rows whose email matches [email] ignoring case and
     * surrounding spaces, at most [MAX_EMAIL_MATCHES]: one person can hold a
     * row per app and per login method. One Query on `emailIndex` (PK
     * emailLower), eventually consistent, reading only customerId, username,
     * client and createdAt. A blank [email] matches nothing.
     */
    suspend fun findByEmail(email: String): List<CustomerEmailMatch> = withContext(Dispatchers.IO) {
        val emailLower = emailLowerOf(email) ?: return@withContext emptyList()
        val request = QueryRequest.builder()
            .tableName(CUSTOMER_PROFILE_TABLE)
            .indexName(DynamoDBConstants.CUSTOMER_PROFILE_EMAIL_GSI)
            .keyConditionExpression("#email = :email")
            .projectionExpression("#cid, #username, #client, #createdAt")
            .expressionAttributeNames(
                mapOf(
                    "#email" to CUSTOMER_PROFILE_EMAIL_LOWER_KEY,
                    "#cid" to CUSTOMER_ID_KEY,
                    "#username" to "username",
                    "#client" to CLIENT_SORT_KEY,
                    "#createdAt" to "createdAt"
                )
            )
            .expressionAttributeValues(mapOf(":email" to AttributeValue.builder().s(emailLower).build()))
            .limit(MAX_EMAIL_MATCHES)
            .build()
        dynamoDbClient.query(request).items().mapNotNull { item ->
            CustomerEmailMatch(
                customerId = item[CUSTOMER_ID_KEY]?.s() ?: return@mapNotNull null,
                client = item[CLIENT_SORT_KEY]?.s() ?: return@mapNotNull null,
                username = item["username"]?.s(),
                createdAt = item["createdAt"]?.s()
            )
        }
    }

    /**
     * The attributes the auth path needs from the (sub, client) profile:
     * GetItem on the table key, projected to customerId, email,
     * emailVerified, accountClass and tier, eventually consistent. Null when
     * there is no profile.
     */
    suspend fun getAuthProfile(sub: String, client: String): Map<String, AttributeValue>? =
        withContext(Dispatchers.IO) {
            val request = GetItemRequest.builder()
                .tableName(CUSTOMER_PROFILE_TABLE)
                .key(
                    mapOf(
                        SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                        CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
                    )
                )
                .projectionExpression("#cid, #email, #verified, #class, #tier")
                .expressionAttributeNames(
                    mapOf(
                        "#cid" to CUSTOMER_ID_KEY, "#email" to "email", "#verified" to EMAIL_VERIFIED,
                        "#class" to "accountClass", "#tier" to "tier"
                    )
                )
                .build()
            dynamoDbClient.getItem(request).item().takeIf { !it.isNullOrEmpty() }
        }

    /**
     * The class and tier of [customerId]'s profile, and whether it is the
     * admin panel's own account: one Query on `customerIdIndex` (PK
     * customerId), Limit 1, projected to customerId, client, accountClass
     * and tier, eventually consistent. Null when there is no profile;
     * [CustomerAccount.UNCLASSIFIED] for a row without a class.
     */
    suspend fun getAccount(customerId: String): CustomerAccount? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.query(
            QueryRequest.builder()
                .tableName(CUSTOMER_PROFILE_TABLE)
                .indexName(DynamoDBConstants.CUSTOMER_PROFILE_CUSTOMER_ID_GSI)
                .keyConditionExpression("#cid = :cid")
                .projectionExpression("#cid, #client, #class, #tier")
                .expressionAttributeNames(
                    mapOf(
                        "#cid" to CUSTOMER_ID_KEY, "#client" to CLIENT_SORT_KEY,
                        "#class" to ACCOUNT_CLASS, "#tier" to ACCOUNT_TIER,
                    )
                )
                .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                .limit(1)
                .build()
        ).items().firstOrNull() ?: return@withContext null
        CustomerAccount.fromStored(
            item[ACCOUNT_CLASS]?.s(), item[ACCOUNT_TIER]?.s(),
            adminPanel = item[CLIENT_SORT_KEY]?.s() == AppConfig.CLIENT_ADMIN_PANEL,
        )
    }

    /**
     * The profile rows of [customerId], one per app login holding that id,
     * at most [MAX_ROWS_PER_CUSTOMER]: one Query on `customerIdIndex` (PK
     * customerId), eventually consistent, projected to the row keys, email,
     * username, createdAt, accountClass and tier.
     */
    suspend fun getProfileRows(customerId: String): List<ProfileClassRow> = withContext(Dispatchers.IO) {
        dynamoDbClient.query(
            QueryRequest.builder()
                .tableName(CUSTOMER_PROFILE_TABLE)
                .indexName(DynamoDBConstants.CUSTOMER_PROFILE_CUSTOMER_ID_GSI)
                .keyConditionExpression("#cid = :cid")
                .projectionExpression("#sub, #client, #cid, #email, #username, #createdAt, #class, #tier")
                .expressionAttributeNames(
                    mapOf(
                        "#sub" to SUB_PARTITION_KEY,
                        "#client" to CLIENT_SORT_KEY,
                        "#cid" to CUSTOMER_ID_KEY,
                        "#email" to "email",
                        "#username" to "username",
                        "#createdAt" to "createdAt",
                        "#class" to ACCOUNT_CLASS,
                        "#tier" to ACCOUNT_TIER,
                    )
                )
                .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                .limit(MAX_ROWS_PER_CUSTOMER)
                .build()
        ).items().mapNotNull { item ->
            ProfileClassRow(
                sub = item[SUB_PARTITION_KEY]?.s() ?: return@mapNotNull null,
                client = item[CLIENT_SORT_KEY]?.s() ?: return@mapNotNull null,
                customerId = item[CUSTOMER_ID_KEY]?.s() ?: return@mapNotNull null,
                email = item["email"]?.s(),
                username = item["username"]?.s(),
                createdAt = item["createdAt"]?.s(),
                accountClass = item[ACCOUNT_CLASS]?.s(),
                tier = item[ACCOUNT_TIER]?.s(),
            )
        }
    }

    /**
     * Sets [accountClass] and/or [tier] on the profile row (PK sub, SK
     * client), only while it still belongs to [customerId]: one conditional
     * UpdateItem. A PAYGO class sent without a tier gives a row that has no
     * tier FREE. Returns false, writing nothing, when the row is gone or
     * holds another customer id.
     */
    suspend fun setAccountClass(
        sub: String,
        client: String,
        customerId: String,
        accountClass: AccountClass?,
        tier: AccountTier?,
    ): Boolean = withContext(Dispatchers.IO) {
        require(accountClass != null || tier != null) { "Nothing to set" }
        val sets = mutableListOf<String>()
        val names = mutableMapOf("#cid" to CUSTOMER_ID_KEY)
        val values = mutableMapOf(":cid" to AttributeValue.builder().s(customerId).build())
        if (accountClass != null) {
            sets += "#class = :class"
            names["#class"] = ACCOUNT_CLASS
            values[":class"] = AttributeValue.builder().s(accountClass.name).build()
        }
        if (tier != null) {
            sets += "#tier = :tier"
            names["#tier"] = ACCOUNT_TIER
            values[":tier"] = AttributeValue.builder().s(tier.name).build()
        } else if (accountClass == AccountClass.PAYGO) {
            sets += "#tier = if_not_exists(#tier, :tier)"
            names["#tier"] = ACCOUNT_TIER
            values[":tier"] = AttributeValue.builder().s(AccountTier.FREE.name).build()
        }
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_PROFILE_TABLE)
                    .key(
                        mapOf(
                            SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                            CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
                        )
                    )
                    .updateExpression("SET " + sets.joinToString(", "))
                    .conditionExpression("#cid = :cid")
                    .expressionAttributeNames(names)
                    .expressionAttributeValues(values)
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /**
     * The customer id that holds [username]: one GetItem on UsernameLookup
     * (PK username), projected to customerId and recordType. Null when the
     * username is free or names something other than a person.
     */
    suspend fun getUsernameOwner(username: String): String? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(DynamoDBConstants.USERNAME_LOOKUP_TABLE)
                .key(mapOf("username" to AttributeValue.builder().s(username).build()))
                .projectionExpression("#cid, #type")
                .expressionAttributeNames(mapOf("#cid" to CUSTOMER_ID_KEY, "#type" to "recordType"))
                .build()
        ).item()?.takeIf { it.isNotEmpty() } ?: return@withContext null
        item[CUSTOMER_ID_KEY]?.s()?.takeIf { item["recordType"]?.s() == "USER" }
    }

    suspend fun getCustomerProfile(sub: String, client: String): Map<String, AttributeValue>? =
        withContext(Dispatchers.IO) {
            val request = GetItemRequest.builder()
                .tableName(CUSTOMER_PROFILE_TABLE)
                .key(
                    mapOf(
                        SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                        CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
                    )
                )
                .build()

            val response = dynamoDbClient.getItem(request)
            var item = response.item().takeIf { it.isNotEmpty() } ?: return@withContext null

            if (!item.containsKey("username") || item["username"]?.s().isNullOrBlank()) {
                val customerId = item["customerId"]?.s() ?: return@withContext item
                val name = item["name"]?.s()

                try {
                    val generatedUsername = generateAndReserveUsername(sub, client, customerId, name)
                    val updateReq = UpdateItemRequest.builder()
                        .tableName(CUSTOMER_PROFILE_TABLE)
                        .key(mapOf(
                            SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                            CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
                        ))
                        .updateExpression("SET username = :u, isDiscoverable = if_not_exists(isDiscoverable, :d)")
                        .expressionAttributeValues(mapOf(
                            ":u" to AttributeValue.builder().s(generatedUsername).build(),
                            ":d" to AttributeValue.builder().bool(false).build()
                        ))
                        .build()
                    dynamoDbClient.updateItem(updateReq)

                    val updatedItem = item.toMutableMap()
                    updatedItem["username"] = AttributeValue.builder().s(generatedUsername).build()
                    if (!updatedItem.containsKey("isDiscoverable")) {
                        updatedItem["isDiscoverable"] = AttributeValue.builder().bool(false).build()
                    }
                    item = updatedItem
                } catch (e: Exception) {
                    logger.error("Failed to lazy generate username for ${LogSanitize.sub(sub)}", e)
                }
            }

            return@withContext item
        }

    suspend fun updateUsername(
        sub: String,
        client: String,
        customerId: String,
        oldUsername: String?,
        newUsername: String
    ) = withContext(Dispatchers.IO) {
        // Reserve new username
        val putUsernameReq = PutItemRequest.builder()
            .tableName(DynamoDBConstants.USERNAME_LOOKUP_TABLE)
            .item(mapOf(
                "username" to AttributeValue.builder().s(newUsername).build(),
                "recordType" to AttributeValue.builder().s("USER").build(),
                "customerId" to AttributeValue.builder().s(customerId).build()
            ))
            .conditionExpression("attribute_not_exists(username)")
            .build()

        try {
            dynamoDbClient.putItem(putUsernameReq)
        } catch (e: ConditionalCheckFailedException) {
            invalidInput(AccountMessage.ACCOUNT_USERNAME_TAKEN)
        }

        // Update profile
        val updateReq = UpdateItemRequest.builder()
            .tableName(CUSTOMER_PROFILE_TABLE)
            .key(mapOf(
                SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
            ))
            .updateExpression("SET username = :u")
            .expressionAttributeValues(mapOf(":u" to AttributeValue.builder().s(newUsername).build()))
            .build()
        dynamoDbClient.updateItem(updateReq)

        // Cleanup old
        if (!oldUsername.isNullOrBlank()) {
            val delReq = DeleteItemRequest.builder()
                .tableName(DynamoDBConstants.USERNAME_LOOKUP_TABLE)
                .key(mapOf("username" to AttributeValue.builder().s(oldUsername).build()))
                .build()
            dynamoDbClient.deleteItem(delReq)
        }
    }

    /**
     * Replaces the profile's identity attributes with what Auth0 says of the
     * person: [verifiedEmail] (with emailLower and [EMAIL_VERIFIED] true), or
     * no email at all when Auth0 has no verified one; [name] when given;
     * [picture], or none. Only an existing row is changed.
     */
    suspend fun refreshIdentity(
        sub: String,
        client: String,
        verifiedEmail: String?,
        name: String?,
        picture: String?,
    ): Unit = withContext(Dispatchers.IO) {
        val names = mutableMapOf("#sub" to SUB_PARTITION_KEY, "#email" to "email", "#emailLower" to CUSTOMER_PROFILE_EMAIL_LOWER_KEY,
            "#verified" to EMAIL_VERIFIED, "#picture" to "picture", "#fromUserinfo" to PICTURE_FROM_USERINFO)
        val values = mutableMapOf<String, AttributeValue>()
        val set = mutableListOf<String>()
        val remove = mutableListOf<String>()
        val emailLower = emailLowerOf(verifiedEmail)
        if (verifiedEmail != null && emailLower != null) {
            set += listOf("#email = :email", "#emailLower = :emailLower", "#verified = :verified")
            values[":email"] = AttributeValue.builder().s(verifiedEmail.trim()).build()
            values[":emailLower"] = AttributeValue.builder().s(emailLower).build()
            values[":verified"] = AttributeValue.builder().bool(true).build()
        } else {
            remove += listOf("#email", "#emailLower", "#verified")
        }
        if (name != null) {
            names["#name"] = "name"
            set += "#name = :name"
            values[":name"] = AttributeValue.builder().s(name).build()
        }
        if (picture != null) {
            set += listOf("#picture = :picture", "#fromUserinfo = :fromUserinfo")
            values[":picture"] = AttributeValue.builder().s(picture).build()
            values[":fromUserinfo"] = AttributeValue.builder().bool(true).build()
        } else {
            remove += listOf("#picture", "#fromUserinfo")
        }
        val expression = listOfNotNull(
            set.takeIf { it.isNotEmpty() }?.joinToString(", ", prefix = "SET "),
            remove.takeIf { it.isNotEmpty() }?.joinToString(", ", prefix = "REMOVE "),
        ).joinToString(" ")
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(CUSTOMER_PROFILE_TABLE)
                .key(mapOf(
                    SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                    CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
                ))
                .updateExpression(expression)
                .conditionExpression("attribute_exists(#sub)")
                .expressionAttributeNames(names)
                .apply { if (values.isNotEmpty()) expressionAttributeValues(values) }
                .build()
        )
        Unit
    }

    /**
     * Removes the (sub, client) row's picture unless Auth0's /userinfo gave it
     * ([PICTURE_FROM_USERINFO]), as one an older app sent at sign-up. True when
     * one was removed; a picture written from /userinfo meanwhile stays.
     */
    suspend fun removePictureNotFromUserinfo(sub: String, client: String): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_PROFILE_TABLE)
                    .key(mapOf(
                        SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                        CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
                    ))
                    .updateExpression("REMOVE #picture")
                    .conditionExpression("attribute_exists(#picture) AND attribute_not_exists(#fromUserinfo)")
                    .expressionAttributeNames(mapOf("#picture" to "picture", "#fromUserinfo" to PICTURE_FROM_USERINFO))
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    suspend fun updateDiscoverability(
        sub: String,
        client: String,
        isDiscoverable: Boolean
    ) = withContext(Dispatchers.IO) {
        val updateReq = UpdateItemRequest.builder()
            .tableName(CUSTOMER_PROFILE_TABLE)
            .key(mapOf(
                SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
            ))
            .updateExpression("SET isDiscoverable = :d")
            .expressionAttributeValues(mapOf(":d" to AttributeValue.builder().bool(isDiscoverable).build()))
            .build()
        dynamoDbClient.updateItem(updateReq)
    }

    suspend fun markOnboardingCompleted(
        sub: String,
        client: String
    ) = withContext(Dispatchers.IO) {
        val updateReq = UpdateItemRequest.builder()
            .tableName(CUSTOMER_PROFILE_TABLE)
            .key(mapOf(
                SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
            ))
            .updateExpression("SET onboardingCompleted = :c")
            .expressionAttributeValues(mapOf(":c" to AttributeValue.builder().bool(true).build()))
            .build()
        dynamoDbClient.updateItem(updateReq)
    }

    suspend fun recordAiDataConsent(
        sub: String,
        client: String,
        version: Int,
        acceptedAt: String
    ) = withContext(Dispatchers.IO) {
        val updateReq = UpdateItemRequest.builder()
            .tableName(CUSTOMER_PROFILE_TABLE)
            .key(mapOf(
                SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
            ))
            .updateExpression("SET aiDataConsentVersion = :v, aiDataConsentAt = :a")
            .expressionAttributeValues(mapOf(
                ":v" to AttributeValue.builder().n(version.toString()).build(),
                ":a" to AttributeValue.builder().s(acceptedAt).build()
            ))
            .build()
        dynamoDbClient.updateItem(updateReq)
    }

    /**
     * The profile's consent attributes, or null when (sub, client) has no profile.
     * Consistent, so a request sent right after agreeing isn't refused.
     */
    suspend fun getAiDataConsent(sub: String, client: String): Map<String, AttributeValue>? =
        withContext(Dispatchers.IO) {
            val request = GetItemRequest.builder()
                .tableName(CUSTOMER_PROFILE_TABLE)
                .key(mapOf(
                    SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                    CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
                ))
                .projectionExpression("customerId, aiDataConsentVersion")
                .consistentRead(true)
                .build()
            dynamoDbClient.getItem(request).item().takeIf { it.isNotEmpty() }
        }

    /**
     * Up to [MAX_SEARCH_RESULTS] discoverable users whose username starts with
     * [usernamePrefix], in username order; [excludeCustomerIds] are dropped
     * before their profiles are read. A Query on [DynamoDBConstants.USERNAME_RECORD_TYPE_GSI]
     * (PK recordType, SK username), which doesn't know who is discoverable (few
     * are: it is off until a user turns it on), so it is read on, up to
     * [MAX_SEARCH_PAGES] pages, until enough are found. A page's profiles are
     * read at once: they are found by customerId, an index, which a
     * BatchGetItem can't read.
     */
    suspend fun searchByUsername(
        usernamePrefix: String,
        excludeCustomerIds: Set<String> = emptySet()
    ): List<com.genflowly.models.api.SearchCustomerResponse> = withContext(Dispatchers.IO) {
        val queryReq = QueryRequest.builder()
            .tableName(DynamoDBConstants.USERNAME_LOOKUP_TABLE)
            .indexName(DynamoDBConstants.USERNAME_RECORD_TYPE_GSI)
            .keyConditionExpression("recordType = :type AND begins_with(username, :prefix)")
            .expressionAttributeValues(mapOf(
                ":type" to AttributeValue.builder().s("USER").build(),
                ":prefix" to AttributeValue.builder().s(usernamePrefix).build()
            ))
            .limit(SEARCH_PAGE_SIZE)
            .build()

        val results = mutableListOf<com.genflowly.models.api.SearchCustomerResponse>()
        var start: Map<String, AttributeValue>? = null
        var pages = 0
        do {
            val response = dynamoDbClient.query(queryReq.toBuilder().apply { start?.let { exclusiveStartKey(it) } }.build())
            val candidates = response.items().mapNotNull { item ->
                val customerId = item["customerId"]?.s()?.takeIf { it !in excludeCustomerIds } ?: return@mapNotNull null
                item["username"]?.s()?.let { username -> username to customerId }
            }
            val profiles = candidates.mapConcurrently(SEARCH_PAGE_SIZE) { (_, customerId) -> getCustomerProfileByCustomerId(customerId) }
            for ((candidate, profileItem) in candidates.zip(profiles)) {
                if (results.size == MAX_SEARCH_RESULTS) break
                val username = candidate.first
                if (profileItem == null) continue
                val isDiscoverable = profileItem["isDiscoverable"]?.bool() ?: false
                if (!isDiscoverable) continue

                results.add(
                    com.genflowly.models.api.SearchCustomerResponse(
                        customerId = profileItem["customerId"]?.s() ?: "",
                        name = nameShownToOthers(profileItem["name"]?.s()),
                        username = username,
                        picture = shownPicture(profileItem)
                    )
                )
            }
            start = response.nextKey()
            pages++
        } while (results.size < MAX_SEARCH_RESULTS && start != null && pages < MAX_SEARCH_PAGES)

        results
    }

    /**
     * Query customer profile by sub only (partition key)
     * Returns the first matching profile if multiple clients exist for the same sub
     */
    suspend fun queryCustomerProfileBySub(sub: String): Map<String, AttributeValue>? =
        withContext(Dispatchers.IO) {
            val request = QueryRequest.builder()
                .tableName(CUSTOMER_PROFILE_TABLE)
                .keyConditionExpression("#sub = :sub")
                .expressionAttributeNames(
                    mapOf("#sub" to SUB_PARTITION_KEY)
                )
                .expressionAttributeValues(
                    mapOf(":sub" to AttributeValue.builder().s(sub).build())
                )
                .build()

            // A sub can hold one profile per app (client sort key). Sub-only
            // resolution is a legacy fallback — prefer the web-app profile so an
            // additionally-created ADMIN_PANEL row (which sorts first) can't
            // hijack web-app requests.
            val items = dynamoDbClient.queryAll(request)
            return@withContext items.firstOrNull { it[CLIENT_SORT_KEY]?.s() == "REACT_APP" }
                ?: items.firstOrNull()
        }

    // ─── Preferences ──────────────────────────────────────────────────────────

    suspend fun savePreferences(
        customerId: String,
        preferredModels: List<AIConfig>?,
        otherPreferences: Map<String, String>?,
        embeddingMode: String? = null,
        embeddingModel: String? = null,
        preferredAgentId: String? = null,
        memoryLearnFromChats: Boolean? = null,
        memoryLearnFromNotes: Boolean? = null,
        memoryUseInReplies: Boolean? = null,
        indexChats: Boolean? = null,
        preferredCodeAgentId: String? = null,
        context: com.genflowly.models.ContextPreferences? = null
    ) = withContext(Dispatchers.IO) {
        try {
            val now = Instant.now().toString()
            val updateParts = mutableListOf<String>()
            val attrNames = mutableMapOf<String, String>()
            val attrValues = mutableMapOf<String, AttributeValue>()

            // Always update updatedAt
            updateParts.add("#updatedAt = :updatedAt")
            attrNames["#updatedAt"] = "updatedAt"
            attrValues[":updatedAt"] = AttributeValue.builder().s(now).build()

            // set createdAt if not exists
            updateParts.add("#createdAt = if_not_exists(#createdAt, :createdAt)")
            attrNames["#createdAt"] = "createdAt"
            attrValues[":createdAt"] = AttributeValue.builder().s(now).build()

            if (preferredModels != null) {
                updateParts.add("#preferredModels = :preferredModels")
                attrNames["#preferredModels"] = "preferredModels"
                attrValues[":preferredModels"] = aiConfigToAttributeValue(preferredModels)
            }

            if (!otherPreferences.isNullOrEmpty()) {
                updateParts.add("#otherPreferences = :otherPreferences")
                attrNames["#otherPreferences"] = "otherPreferences"
                attrValues[":otherPreferences"] = AttributeValue.builder().m(
                    otherPreferences.mapValues { AttributeValue.builder().s(it.value).build() }
                ).build()
            }

            if (embeddingMode != null) {
                updateParts.add("#embeddingMode = :embeddingMode")
                attrNames["#embeddingMode"] = "embeddingMode"
                attrValues[":embeddingMode"] = AttributeValue.builder().s(embeddingMode).build()
            }

            val removeParts = mutableListOf<String>()
            val lockedModel = embeddingModel?.takeIf { it.isNotBlank() }
            if (lockedModel != null) {
                updateParts.add("#$EMBEDDING_MODEL_ATTRIBUTE = :embeddingModel")
                attrNames["#$EMBEDDING_MODEL_ATTRIBUTE"] = EMBEDDING_MODEL_ATTRIBUTE
                attrValues[":embeddingModel"] = AttributeValue.builder().s(lockedModel).build()
                // The per-category fields older clients wrote: the one field is the choice from now on.
                LEGACY_EMBEDDING_MODEL_ATTRIBUTES.forEach { attribute ->
                    removeParts.add("#$attribute")
                    attrNames["#$attribute"] = attribute
                }
            }

            listOf(
                MEMORY_LEARN_FROM_CHATS to memoryLearnFromChats,
                MEMORY_LEARN_FROM_NOTES to memoryLearnFromNotes,
                MEMORY_USE_IN_REPLIES to memoryUseInReplies,
                INDEX_CHATS to indexChats,
            ).forEach { (attribute, value) ->
                if (value != null) {
                    updateParts.add("#$attribute = :$attribute")
                    attrNames["#$attribute"] = attribute
                    attrValues[":$attribute"] = AttributeValue.builder().bool(value).build()
                }
            }

            // Blank = clear (revert to the default agent), non-blank = set.
            if (context != null) {
                fun set(attribute: String, value: AttributeValue?) {
                    if (value == null) return
                    updateParts.add("#$attribute = :$attribute")
                    attrNames["#$attribute"] = attribute
                    attrValues[":$attribute"] = value
                }
                set(CONTEXT_SNAPSHOTS_ENABLED, context.snapshotsEnabled?.let { AttributeValue.builder().bool(it).build() })
                set(CONTEXT_SUMMARIZE_AT, context.summarizeAtPercent?.let { AttributeValue.builder().n(it.toString()).build() })
                set(CONTEXT_TURNS_PER_SNAPSHOT, context.turnsPerSnapshot?.let { AttributeValue.builder().n(it.toString()).build() })
                set(CONTEXT_SNAPSHOT_SIZE, context.snapshotSize?.let { AttributeValue.builder().s(it).build() })
                set(CONTEXT_REBUILD_EVERY, context.rebuildEvery?.let { AttributeValue.builder().n(it.toString()).build() })
                context.snapshotModel?.let { model ->
                    if (model.model.isBlank() || model.aiVendor.name.isBlank()) {
                        attrNames["#$CONTEXT_SNAPSHOT_MODEL"] = CONTEXT_SNAPSHOT_MODEL
                        removeParts.add("#$CONTEXT_SNAPSHOT_MODEL")
                    } else {
                        set(
                            CONTEXT_SNAPSHOT_MODEL,
                            AttributeValue.builder().m(mapOf(
                                "aiVendor" to AttributeValue.builder().s(model.aiVendor.name).build(),
                                "model" to AttributeValue.builder().s(model.model).build(),
                            )).build()
                        )
                    }
                }
            }
            listOf(
                PREFERRED_AGENT_ID to preferredAgentId,
                PREFERRED_CODE_AGENT_ID to preferredCodeAgentId,
            ).forEach { (attribute, agentId) ->
                if (agentId != null) {
                    attrNames["#$attribute"] = attribute
                    if (agentId.isBlank()) {
                        removeParts.add("#$attribute")
                    } else {
                        updateParts.add("#$attribute = :$attribute")
                        attrValues[":$attribute"] = AttributeValue.builder().s(agentId).build()
                    }
                }
            }

            fun update(extraSet: List<String>, condition: String?): UpdateItemRequest =
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_PREFERENCES_TABLE)
                    .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()))
                    .updateExpression(
                        "SET " + (updateParts + extraSet).joinToString(", ") +
                            (if (removeParts.isNotEmpty()) " REMOVE " + removeParts.joinToString(", ") else "")
                    )
                    .apply {
                        if (condition != null) {
                            conditionExpression(condition)
                            returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
                        }
                    }
                    .expressionAttributeNames(
                        attrNames + if (extraSet.isNotEmpty()) mapOf("#embeddingModelChosenAt" to "embeddingModelChosenAt") else emptyMap()
                    )
                    .expressionAttributeValues(
                        attrValues +
                            (if (extraSet.isNotEmpty()) mapOf(":chosenAt" to AttributeValue.builder().s(now).build()) else emptyMap()) +
                            (if (condition != null) mapOf(":empty" to AttributeValue.builder().s("").build()) else emptyMap())
                    )
                    .build()

            if (lockedModel == null) {
                dynamoDbClient.updateItem(update(emptyList(), null))
            } else {
                // First choice: nothing chosen yet, so this save picks the model
                // and stamps when. Otherwise only the model already chosen may
                // be saved again; anything else is refused.
                try {
                    dynamoDbClient.updateItem(
                        update(listOf("#embeddingModelChosenAt = :chosenAt"), NOTHING_CHOSEN_CONDITION)
                    )
                } catch (e: ConditionalCheckFailedException) {
                    try {
                        dynamoDbClient.updateItem(update(emptyList(), SAME_MODEL_CONDITION))
                    } catch (locked: ConditionalCheckFailedException) {
                        throw EmbeddingModelLockedException(chosenEmbeddingModel(locked.item().orEmpty()))
                    }
                }
            }
            logger.info("Saved preferences for customer $customerId to DynamoDB (Upsert)")
        } catch (e: EmbeddingModelLockedException) {
            logger.info("Refused embedding model change for customer $customerId: locked to ${e.lockedModel}")
            throw e
        } catch (e: Exception) {
            logger.error("Failed to save Customer Preferences to DynamoDB", e)
            throw e
        }
    }

    /**
     * Replaces a chosen embedding model that can no longer be used with [to],
     * in one conditional write: only if [from] is still the chosen model, so a
     * concurrent change is never overwritten. Stamps the new choice.
     */
    suspend fun replaceUnusableEmbeddingModel(customerId: String, from: String, to: String) =
        withContext(Dispatchers.IO) {
            val now = Instant.now().toString()
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(CUSTOMER_PREFERENCES_TABLE)
                        .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()))
                        .updateExpression(
                            "SET #$EMBEDDING_MODEL_ATTRIBUTE = :to, #embeddingModelChosenAt = :chosenAt, #updatedAt = :chosenAt" +
                                " REMOVE " + LEGACY_EMBEDDING_MODEL_ATTRIBUTES.joinToString(", ") { "#$it" }
                        )
                        .conditionExpression(SAME_MODEL_CONDITION)
                        .returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
                        .expressionAttributeNames(
                            (LEGACY_EMBEDDING_MODEL_ATTRIBUTES + EMBEDDING_MODEL_ATTRIBUTE).associateBy { "#$it" } +
                                mapOf("#embeddingModelChosenAt" to "embeddingModelChosenAt", "#updatedAt" to "updatedAt")
                        )
                        .expressionAttributeValues(mapOf(
                            ":embeddingModel" to AttributeValue.builder().s(from).build(),
                            ":to" to AttributeValue.builder().s(to).build(),
                            ":chosenAt" to AttributeValue.builder().s(now).build(),
                            ":empty" to AttributeValue.builder().s("").build()
                        ))
                        .build()
                )
                logger.info("Replaced unusable embedding model $from with $to for customer $customerId")
            } catch (e: ConditionalCheckFailedException) {
                throw EmbeddingModelLockedException(chosenEmbeddingModel(e.item().orEmpty()))
            }
        }

    /** The customer's models as they are stored, read consistently; null when none are. Throws when they can't be read. */
    suspend fun storedModels(customerId: String): AttributeValue? = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem {
            it.tableName(CUSTOMER_PREFERENCES_TABLE).key(preferencesKey(customerId)).projectionExpression(PREFERRED_MODELS).consistentRead(true)
        }.item()?.get(PREFERRED_MODELS)
    }

    /**
     * Stores [model] as its vendor's among [stored], which [storedModels] answered: the other vendors' stay as they are,
     * and so does the vendor's token limit when [model] has none. False, with nothing stored, when the models changed since.
     */
    suspend fun saveVendorModel(customerId: String, stored: AttributeValue?, model: AIConfig): Boolean = withContext(Dispatchers.IO) {
        fun ofVendor(entry: AttributeValue) = entry.m()["aiVendor"]?.s() == model.aiVendor.name
        val entries = stored?.l().orEmpty()
        val maxTokens = model.maxTokens ?: entries.firstOrNull(::ofVendor)?.m()?.get("maxTokens")?.n()?.toIntOrNull()
        val models = entries.filterNot(::ofVendor) + aiConfigToAttributeValue(listOf(model.copy(maxTokens = maxTokens))).l()
        val values = mapOf(":models" to AttributeValue.fromL(models), ":now" to AttributeValue.fromS(Instant.now().toString()))
        try {
            dynamoDbClient.updateItem {
                it.tableName(CUSTOMER_PREFERENCES_TABLE).key(preferencesKey(customerId))
                    .updateExpression("SET $PREFERRED_MODELS = :models, updatedAt = :now, createdAt = if_not_exists(createdAt, :now)")
                    .conditionExpression(if (stored == null) "attribute_not_exists($PREFERRED_MODELS)" else "$PREFERRED_MODELS = :stored")
                    .expressionAttributeValues(if (stored == null) values else values + (":stored" to stored))
            }
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /**
     * Whether the customer turned chat indexing on: GetItem on the table key (PK customerId),
     * projected to that attribute and read consistently, since it decides what leaves for their
     * vector database. Throws when it can't be read: that is not an answer.
     */
    suspend fun indexesChats(customerId: String): Boolean = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()))
                .projectionExpression("#ic")
                .expressionAttributeNames(mapOf("#ic" to INDEX_CHATS))
                .consistentRead(true)
                .build()
        ).item()?.get(INDEX_CHATS)?.bool() == true
    }

    /** The family of the model that all of the customer's items have been embedded with; null until their model first changes. */
    suspend fun embeddedFamily(customerId: String): String? = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem {
            it.tableName(CUSTOMER_PREFERENCES_TABLE).key(preferencesKey(customerId)).projectionExpression(EMBEDDED_FAMILY).consistentRead(true)
        }.item()?.get(EMBEDDED_FAMILY)?.s()
    }

    /** Notes [family], unless one is noted. */
    suspend fun noteEmbeddedFamily(customerId: String, family: String): Unit = withContext(Dispatchers.IO) {
        dynamoDbClient.updateItem {
            it.tableName(CUSTOMER_PREFERENCES_TABLE).key(preferencesKey(customerId))
                .updateExpression("SET $EMBEDDED_FAMILY = if_not_exists($EMBEDDED_FAMILY, :family)")
                .expressionAttributeValues(mapOf(":family" to AttributeValue.fromS(family)))
        }
    }

    /** The write that notes [to] where [from] is noted, for a caller's transaction: of two at once, one is refused. */
    fun embeddedFamilyMoves(customerId: String, from: String, to: String): TransactWriteItem = TransactWriteItem.builder().update {
        it.tableName(CUSTOMER_PREFERENCES_TABLE).key(preferencesKey(customerId))
            .updateExpression("SET $EMBEDDED_FAMILY = :to").conditionExpression("$EMBEDDED_FAMILY = :from")
            .expressionAttributeValues(mapOf(":from" to AttributeValue.fromS(from), ":to" to AttributeValue.fromS(to)))
    }.build()

    /** The write that notes a reindex at [at], for a caller's transaction: refused when one was noted after [unlessSince]. */
    fun reindexNoted(customerId: String, at: Instant, unlessSince: Instant): TransactWriteItem = TransactWriteItem.builder().update {
        it.tableName(CUSTOMER_PREFERENCES_TABLE).key(preferencesKey(customerId))
            .updateExpression("SET $REINDEXED_AT = :at").conditionExpression("attribute_not_exists($REINDEXED_AT) OR $REINDEXED_AT <= :since")
            .expressionAttributeValues(mapOf(":at" to epoch(at), ":since" to epoch(unlessSince)))
    }.build()

    private fun epoch(at: Instant): AttributeValue = AttributeValue.fromN(at.epochSecond.toString())

    private fun preferencesKey(customerId: String) = mapOf(CUSTOMER_ID_KEY to AttributeValue.fromS(customerId))

    suspend fun getAIConfigPreferences(customerId: String, consistent: Boolean = false): AIConfigPreferences? =
        withContext(Dispatchers.IO) {
            val key = mapOf(
                CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()
            )

            val request = GetItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(key)
                .consistentRead(consistent)
                .build()

            val response = dynamoDbClient.getItem(request)
            val item = response.item() ?: return@withContext null

            val modelsAttr = item["preferredModels"]
            val preferredModels = modelsAttr?.let { attributeValueToAiConfig(it) }

            // A preferredGenerativeMode attribute may still sit on old rows —
            // the field was removed end-to-end (never consumed); stale
            // attributes are simply ignored.
            AIConfigPreferences(
                preferredModels = preferredModels,
                embeddingMode = item["embeddingMode"]?.s(),
                embeddingModel = chosenEmbeddingModel(item),
                embeddingModelChosenAt = item["embeddingModelChosenAt"]?.s(),
                preferredAgentId = item[PREFERRED_AGENT_ID]?.s(),
                preferredCodeAgentId = item[PREFERRED_CODE_AGENT_ID]?.s(),
                memoryLearnFromChats = item[MEMORY_LEARN_FROM_CHATS]?.bool(),
                memoryLearnFromNotes = item[MEMORY_LEARN_FROM_NOTES]?.bool(),
                memoryUseInReplies = item[MEMORY_USE_IN_REPLIES]?.bool(),
                indexChats = item[INDEX_CHATS]?.bool(),
                contextSnapshotsEnabled = item[CONTEXT_SNAPSHOTS_ENABLED]?.bool(),
                contextSummarizeAtPercent = item[CONTEXT_SUMMARIZE_AT]?.n()?.toIntOrNull(),
                contextTurnsPerSnapshot = item[CONTEXT_TURNS_PER_SNAPSHOT]?.n()?.toIntOrNull(),
                contextSnapshotSize = item[CONTEXT_SNAPSHOT_SIZE]?.s(),
                contextRebuildEvery = item[CONTEXT_REBUILD_EVERY]?.n()?.toIntOrNull(),
                contextSnapshotModel = snapshotModelOf(item[CONTEXT_SNAPSHOT_MODEL]),
            )
        }

    /**
     * The context settings alone, read in one projected call: generation
     * reads them on every turn. Defaults fill what was never set.
     */
    suspend fun getContextSettings(customerId: String): com.genflowly.models.ContextSettings =
        withContext(Dispatchers.IO) {
            val attributes = listOf(
                CONTEXT_SNAPSHOTS_ENABLED, CONTEXT_SUMMARIZE_AT, CONTEXT_TURNS_PER_SNAPSHOT,
                CONTEXT_SNAPSHOT_SIZE, CONTEXT_REBUILD_EVERY, CONTEXT_SNAPSHOT_MODEL,
            )
            val item = dynamoDbClient.getItem(
                GetItemRequest.builder()
                    .tableName(CUSTOMER_PREFERENCES_TABLE)
                    .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()))
                    .projectionExpression(attributes.joinToString(", ") { "#$it" })
                    .expressionAttributeNames(attributes.associateBy { "#$it" })
                    .build()
            ).item().orEmpty()
            com.genflowly.models.ContextSettings.of(
                AIConfigPreferences(
                    contextSnapshotsEnabled = item[CONTEXT_SNAPSHOTS_ENABLED]?.bool(),
                    contextSummarizeAtPercent = item[CONTEXT_SUMMARIZE_AT]?.n()?.toIntOrNull(),
                    contextTurnsPerSnapshot = item[CONTEXT_TURNS_PER_SNAPSHOT]?.n()?.toIntOrNull(),
                    contextSnapshotSize = item[CONTEXT_SNAPSHOT_SIZE]?.s(),
                    contextRebuildEvery = item[CONTEXT_REBUILD_EVERY]?.n()?.toIntOrNull(),
                    contextSnapshotModel = snapshotModelOf(item[CONTEXT_SNAPSHOT_MODEL]),
                )
            )
        }

    private fun snapshotModelOf(value: AttributeValue?): AIConfig? {
        val map = value?.m() ?: return null
        val vendor = map["aiVendor"]?.s()?.takeIf { it.isNotBlank() } ?: return null
        val model = map["model"]?.s()?.takeIf { it.isNotBlank() } ?: return null
        return AIConfig(com.genflowly.models.AIVendor.of(vendor), model)
    }

    /**
     * The memory switches (null = never set) and the legacy master switch
     * otherPreferences.memoryEnabled, read in one call: generation checks
     * them on every request.
     */
    suspend fun getMemoryPreferences(customerId: String): StoredMemoryPreferences =
        withContext(Dispatchers.IO) {
            val request = GetItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build()))
                .projectionExpression("#chats, #notes, #replies, #other")
                .expressionAttributeNames(
                    mapOf(
                        "#chats" to MEMORY_LEARN_FROM_CHATS,
                        "#notes" to MEMORY_LEARN_FROM_NOTES,
                        "#replies" to MEMORY_USE_IN_REPLIES,
                        "#other" to "otherPreferences",
                    )
                )
                .build()

            val item = dynamoDbClient.getItem(request).item().orEmpty()
            StoredMemoryPreferences(
                learnFromChats = item[MEMORY_LEARN_FROM_CHATS]?.bool(),
                learnFromNotes = item[MEMORY_LEARN_FROM_NOTES]?.bool(),
                useInReplies = item[MEMORY_USE_IN_REPLIES]?.bool(),
                legacyMemoryEnabled = item["otherPreferences"]?.m()?.get("memoryEnabled")?.s()
            )
        }

    // ─── Entitlements ─────────────────────────────────────────────────────────

    /**
     * The entitlement flags on the customer's profile row. Null when the row
     * is missing or predates the flags (any of them absent).
     */
    suspend fun getEntitlements(customerId: String): CustomerEntitlements? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.query(
            QueryRequest.builder()
                .tableName(CUSTOMER_PROFILE_TABLE)
                .indexName(DynamoDBConstants.CUSTOMER_PROFILE_CUSTOMER_ID_GSI)
                .keyConditionExpression("#cid = :cid")
                .projectionExpression(ENTITLEMENT_ATTRIBUTES.keys.joinToString(", "))
                .expressionAttributeNames(ENTITLEMENT_ATTRIBUTES + ("#cid" to "customerId"))
                .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                .limit(1)
                .build()
        ).items().firstOrNull() ?: return@withContext null
        CustomerEntitlements(
            isVectorDbStoringEnabled = item[IS_VECTOR_DB_STORING_ENABLED]?.bool() ?: return@withContext null,
            isEmbeddingCreationEnabled = item[IS_EMBEDDING_CREATION_ENABLED]?.bool() ?: return@withContext null,
            isWebSearchEnabled = item[IS_WEB_SEARCH_ENABLED]?.bool() ?: return@withContext null,
        )
    }

    /**
     * Writes the entitlement flags onto the customer's profile row. Returns
     * false, writing nothing, when the customer has no profile row: a deleted
     * account is never recreated.
     */
    suspend fun saveEntitlements(customerId: String, entitlements: CustomerEntitlements): Boolean =
        withContext(Dispatchers.IO) {
            val keys = dynamoDbClient.query(
                QueryRequest.builder()
                    .tableName(CUSTOMER_PROFILE_TABLE)
                    .indexName(DynamoDBConstants.CUSTOMER_PROFILE_CUSTOMER_ID_GSI)
                    .keyConditionExpression("#cid = :cid")
                    .projectionExpression("#sub, #client")
                    .expressionAttributeNames(
                        mapOf("#cid" to "customerId", "#sub" to SUB_PARTITION_KEY, "#client" to CLIENT_SORT_KEY)
                    )
                    .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                    .limit(1)
                    .build()
            ).items().firstOrNull()
            val sub = keys?.get(SUB_PARTITION_KEY)?.s() ?: return@withContext false
            val client = keys[CLIENT_SORT_KEY]?.s() ?: return@withContext false
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(CUSTOMER_PROFILE_TABLE)
                        .key(
                            mapOf(
                                SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                                CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
                            )
                        )
                        .updateExpression("SET #vdb = :vdb, #emb = :emb, #web = :web")
                        .conditionExpression("#cid = :cid")
                        .expressionAttributeNames(ENTITLEMENT_ATTRIBUTES + ("#cid" to "customerId"))
                        .expressionAttributeValues(
                            mapOf(
                                ":vdb" to AttributeValue.builder().bool(entitlements.isVectorDbStoringEnabled).build(),
                                ":emb" to AttributeValue.builder().bool(entitlements.isEmbeddingCreationEnabled).build(),
                                ":web" to AttributeValue.builder().bool(entitlements.isWebSearchEnabled).build(),
                                ":cid" to AttributeValue.builder().s(customerId).build()
                            )
                        )
                        .build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
        }

    // ─── emailLower backfill (one-time job) ───────────────────────────────────

    /**
     * Whether the emailLower backfill has finished: one GetItem of the marker
     * item in CustomerPreferences (PK customerId = [EMAIL_LOWER_BACKFILL_ITEM_ID]).
     */
    suspend fun isEmailLowerBackfillDone(): Boolean = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(EMAIL_LOWER_BACKFILL_ITEM_ID).build()))
                .projectionExpression("#id")
                .expressionAttributeNames(mapOf("#id" to CUSTOMER_ID_KEY))
                .build()
        ).item().isNotEmpty()
    }

    /**
     * One page of CustomerProfile rows that have an email and no emailLower.
     * A Scan with a filter, reading only sub, client, email and emailLower:
     * allowed because only the one-time emailLower backfill calls it, never a
     * request path. Pass the previous page's [ProfileEmailPage.nextKey] to continue.
     */
    suspend fun scanProfilesWithoutEmailLower(startKey: Map<String, AttributeValue>?): ProfileEmailPage =
        withContext(Dispatchers.IO) {
            val request = ScanRequest.builder()
                .tableName(CUSTOMER_PROFILE_TABLE)
                .filterExpression("attribute_exists(#email) AND attribute_not_exists(#emailLower)")
                .projectionExpression("#sub, #client, #email, #emailLower")
                .expressionAttributeNames(
                    mapOf(
                        "#sub" to SUB_PARTITION_KEY,
                        "#client" to CLIENT_SORT_KEY,
                        "#email" to "email",
                        "#emailLower" to CUSTOMER_PROFILE_EMAIL_LOWER_KEY
                    )
                )
                .limit(EMAIL_LOWER_SCAN_PAGE_SIZE)
            if (!startKey.isNullOrEmpty()) request.exclusiveStartKey(startKey)
            val response = dynamoDbClient.scan(request.build())
            ProfileEmailPage(
                rows = response.items().mapNotNull { item ->
                    ProfileEmailRow(
                        sub = item[SUB_PARTITION_KEY]?.s() ?: return@mapNotNull null,
                        client = item[CLIENT_SORT_KEY]?.s() ?: return@mapNotNull null,
                        email = item["email"]?.s()
                    )
                },
                nextKey = response.lastEvaluatedKey().takeIf { response.hasLastEvaluatedKey() && it.isNotEmpty() }
            )
        }

    /**
     * Sets emailLower on the profile row (PK sub, SK client) unless it already
     * has one or the row is gone. One conditional UpdateItem; returns false
     * when the condition failed, which a concurrent backfill makes harmless.
     */
    suspend fun setEmailLower(sub: String, client: String, emailLower: String): Boolean =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(CUSTOMER_PROFILE_TABLE)
                        .key(
                            mapOf(
                                SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                                CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
                            )
                        )
                        .updateExpression("SET #emailLower = :emailLower")
                        .conditionExpression("attribute_exists(#sub) AND attribute_not_exists(#emailLower)")
                        .expressionAttributeNames(
                            mapOf("#sub" to SUB_PARTITION_KEY, "#emailLower" to CUSTOMER_PROFILE_EMAIL_LOWER_KEY)
                        )
                        .expressionAttributeValues(mapOf(":emailLower" to AttributeValue.builder().s(emailLower).build()))
                        .build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
        }

    /**
     * Records that the emailLower backfill finished: one conditional PutItem
     * of the marker item (PK customerId = [EMAIL_LOWER_BACKFILL_ITEM_ID]); an
     * instance that finished first already wrote it, which is fine.
     */
    suspend fun markEmailLowerBackfillDone(updated: Int): Unit = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(CUSTOMER_PREFERENCES_TABLE)
                    .item(
                        mapOf(
                            CUSTOMER_ID_KEY to AttributeValue.builder().s(EMAIL_LOWER_BACKFILL_ITEM_ID).build(),
                            "completedAt" to AttributeValue.builder().s(Instant.now().toString()).build(),
                            "updatedRows" to AttributeValue.builder().n(updated.toString()).build()
                        )
                    )
                    .conditionExpression("attribute_not_exists(#id)")
                    .expressionAttributeNames(mapOf("#id" to CUSTOMER_ID_KEY))
                    .build()
            )
        } catch (_: ConditionalCheckFailedException) {
        }
    }

    // ─── Customer class migration (one-time job) ──────────────────────────────

    /**
     * Whether the customer class migration has finished: one GetItem of the
     * marker item in CustomerPreferences (PK customerId = [CUSTOMER_CLASS_BACKFILL_ITEM_ID]).
     */
    suspend fun isCustomerClassBackfillDone(): Boolean = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(CUSTOMER_CLASS_BACKFILL_ITEM_ID).build()))
                .projectionExpression("#id")
                .expressionAttributeNames(mapOf("#id" to CUSTOMER_ID_KEY))
                .build()
        ).item().isNotEmpty()
    }

    /**
     * One page of CustomerProfile rows without an accountClass. A Scan with
     * a filter, reading only sub, client and customerId: allowed because
     * only the one-time class migration calls it, never a request path. Pass
     * the previous page's [ProfileClassPage.nextKey] to continue.
     */
    suspend fun scanProfilesWithoutClass(startKey: Map<String, AttributeValue>?): ProfileClassPage =
        withContext(Dispatchers.IO) {
            val request = ScanRequest.builder()
                .tableName(CUSTOMER_PROFILE_TABLE)
                .filterExpression("attribute_not_exists(#class)")
                .projectionExpression("#sub, #client, #cid")
                .expressionAttributeNames(
                    mapOf(
                        "#sub" to SUB_PARTITION_KEY,
                        "#client" to CLIENT_SORT_KEY,
                        "#cid" to CUSTOMER_ID_KEY,
                        "#class" to ACCOUNT_CLASS
                    )
                )
                .limit(CLASS_SCAN_PAGE_SIZE)
            if (!startKey.isNullOrEmpty()) request.exclusiveStartKey(startKey)
            val response = dynamoDbClient.scan(request.build())
            ProfileClassPage(
                rows = response.items().mapNotNull { item ->
                    UnclassifiedProfile(
                        sub = item[SUB_PARTITION_KEY]?.s() ?: return@mapNotNull null,
                        client = item[CLIENT_SORT_KEY]?.s() ?: return@mapNotNull null,
                        customerId = item[CUSTOMER_ID_KEY]?.s()
                    )
                },
                nextKey = response.lastEvaluatedKey().takeIf { response.hasLastEvaluatedKey() && it.isNotEmpty() }
            )
        }

    /**
     * Gives the profile row (PK sub, SK client) its first class, and [tier]
     * when not null, unless it already has a class or the row is gone. One
     * conditional UpdateItem; returns false when the condition failed, so a
     * class an admin or onboarding set is never overwritten.
     */
    suspend fun setInitialAccountClass(sub: String, client: String, accountClass: AccountClass, tier: AccountTier?): Boolean =
        withContext(Dispatchers.IO) {
            val names = mutableMapOf("#sub" to SUB_PARTITION_KEY, "#class" to ACCOUNT_CLASS)
            val values = mutableMapOf(":class" to AttributeValue.builder().s(accountClass.name).build())
            var update = "SET #class = :class"
            if (tier != null) {
                update += ", #tier = :tier"
                names["#tier"] = ACCOUNT_TIER
                values[":tier"] = AttributeValue.builder().s(tier.name).build()
            }
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(CUSTOMER_PROFILE_TABLE)
                        .key(
                            mapOf(
                                SUB_PARTITION_KEY to AttributeValue.builder().s(sub).build(),
                                CLIENT_SORT_KEY to AttributeValue.builder().s(client).build()
                            )
                        )
                        .updateExpression(update)
                        .conditionExpression("attribute_exists(#sub) AND attribute_not_exists(#class)")
                        .expressionAttributeNames(names)
                        .expressionAttributeValues(values)
                        .build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
        }

    /**
     * Records that the customer class migration finished, with its counts:
     * one conditional PutItem of the marker item (PK customerId =
     * [CUSTOMER_CLASS_BACKFILL_ITEM_ID]); an instance that finished first
     * already wrote it, which is fine.
     */
    suspend fun markCustomerClassBackfillDone(byok: Int, paygo: Int): Unit = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(CUSTOMER_PREFERENCES_TABLE)
                    .item(
                        mapOf(
                            CUSTOMER_ID_KEY to AttributeValue.builder().s(CUSTOMER_CLASS_BACKFILL_ITEM_ID).build(),
                            "completedAt" to AttributeValue.builder().s(Instant.now().toString()).build(),
                            "byokRows" to AttributeValue.builder().n(byok.toString()).build(),
                            "paygoRows" to AttributeValue.builder().n(paygo.toString()).build()
                        )
                    )
                    .conditionExpression("attribute_not_exists(#id)")
                    .expressionAttributeNames(mapOf("#id" to CUSTOMER_ID_KEY))
                    .build()
            )
        } catch (_: ConditionalCheckFailedException) {
        }
    }

    // ─── System vendor allowlist ──────────────────────────────────────────────
    // One system-scoped item in the preferences table (the "#" makes the key
    // impossible to collide with real customer ids). null = never configured.
    // `allowedVendors` keeps its original shape (a list of catalog ids) so a
    // proxy without per-vendor model lists reads the same vendors; the model
    // lists sit beside it in `vendorModels`.

    /**
     * The stored allowlist: one eventually consistent GetItem on
     * `CustomerPreferences` (key `customerId` = SYSTEM#VENDOR_ALLOWLIST),
     * projected to its four attributes. Null when it was never saved.
     */
    suspend fun getVendorAllowlist(): StoredVendorAllowlist? = withContext(Dispatchers.IO) {
        val request = GetItemRequest.builder()
            .tableName(CUSTOMER_PREFERENCES_TABLE)
            .key(mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(VENDOR_ALLOWLIST_ITEM_ID).build()))
            .projectionExpression("allowedVendors, vendorModels, updatedAt, updatedBy")
            .build()
        val item = dynamoDbClient.getItem(request).item()?.takeIf { it.isNotEmpty() } ?: return@withContext null
        StoredVendorAllowlist(
            allowedVendors = item["allowedVendors"]?.l()?.mapNotNull { it.s() }.orEmpty(),
            vendorModels = item["vendorModels"]?.m().orEmpty()
                .mapValues { (_, models) -> models.l().orEmpty().mapNotNull { it.s() } }
                .filterValues { it.isNotEmpty() },
            updatedAt = item["updatedAt"]?.s(),
            updatedBy = item["updatedBy"]?.s(),
        )
    }

    /**
     * Replaces the allowlist item (PutItem on `CustomerPreferences`, key
     * SYSTEM#VENDOR_ALLOWLIST). [vendorModels] holds only vendors with a model
     * list; a vendor left out shows every model.
     */
    suspend fun saveVendorAllowlist(
        allowedVendors: List<String>,
        vendorModels: Map<String, List<String>>,
        updatedBy: String,
        updatedAt: Instant = Instant.now(),
    ) = withContext(Dispatchers.IO) {
        val item = buildMap {
            put(CUSTOMER_ID_KEY, AttributeValue.builder().s(VENDOR_ALLOWLIST_ITEM_ID).build())
            put("allowedVendors", AttributeValue.builder().l(allowedVendors.map { AttributeValue.builder().s(it).build() }).build())
            val lists = vendorModels.filterValues { it.isNotEmpty() }
            if (lists.isNotEmpty()) {
                put("vendorModels", AttributeValue.builder().m(
                    lists.mapValues { (_, models) -> AttributeValue.builder().l(models.map { AttributeValue.builder().s(it).build() }).build() }
                ).build())
            }
            put("updatedBy", AttributeValue.builder().s(updatedBy).build())
            put("updatedAt", AttributeValue.builder().s(updatedAt.toString()).build())
        }
        dynamoDbClient.putItem(
            PutItemRequest.builder().tableName(CUSTOMER_PREFERENCES_TABLE).item(item).build()
        )
        logger.info(
            "Vendor allowlist saved by $updatedBy: ${allowedVendors.size} vendor(s), " +
                "${vendorModels.count { it.value.isNotEmpty() }} with a model list"
        )
    }

    companion object {
        /** The one chosen model (UA-637); the per-category fields older clients wrote are read for the lock and removed on a save. */
        private const val EMBEDDING_MODEL_ATTRIBUTE = "embeddingModel"
        private const val EMBEDDED_FAMILY = "embeddedFamily"
        private const val PREFERRED_MODELS = "preferredModels"
        private const val REINDEXED_AT = "indexReindexedAt"
        private val LEGACY_EMBEDDING_MODEL_ATTRIBUTES = listOf("embeddingModelConversations", "embeddingModelNotes")
        private val EMBEDDING_MODEL_ATTRIBUTES = listOf(EMBEDDING_MODEL_ATTRIBUTE) + LEGACY_EMBEDDING_MODEL_ATTRIBUTES

        /** Absent or blank counts as unset, for rows saved by older clients. */
        private fun unset(attribute: String) = "(attribute_not_exists(#$attribute) OR #$attribute = :empty)"

        private val NOTHING_CHOSEN_CONDITION =
            EMBEDDING_MODEL_ATTRIBUTES.joinToString(" AND ") { unset(it) }

        /**
         * The model already chosen is the one the apps have always shown:
         * the conversations field, else the single field, else the notes field.
         * Saving that same model again is allowed.
         */
        private val SAME_MODEL_CONDITION =
            "#embeddingModelConversations = :embeddingModel" +
                " OR (${unset("embeddingModelConversations")} AND #embeddingModel = :embeddingModel)" +
                " OR (${unset("embeddingModelConversations")} AND ${unset("embeddingModel")} AND #embeddingModelNotes = :embeddingModel)"

        internal fun chosenEmbeddingModel(item: Map<String, AttributeValue>): String? =
            listOf("embeddingModelConversations", "embeddingModel", "embeddingModelNotes")
                .firstNotNullOfOrNull { item[it]?.s()?.takeIf { value -> value.isNotBlank() } }

        private const val MAX_SEARCH_RESULTS = 5
        private const val MAX_EMAIL_MATCHES = 25
        // The longest valid email address (RFC 5321); longer values get no emailLower.
        private const val MAX_EMAIL_LENGTH = 254
        private const val EMAIL_LOWER_SCAN_PAGE_SIZE = 200
        internal const val EMAIL_LOWER_BACKFILL_ITEM_ID = "SYSTEM#MIGRATION#PROFILE_EMAIL_LOWER"
        private const val CLASS_SCAN_PAGE_SIZE = 200
        internal const val CUSTOMER_CLASS_BACKFILL_ITEM_ID = "SYSTEM#MIGRATION#CUSTOMER_CLASS"
        /** Profile attribute: true when the stored email is one Auth0 marked verified. Admin status needs it. */
        const val EMAIL_VERIFIED = "emailVerified"
        /** True on a row whose picture Auth0's /userinfo gave; a picture without it came from an older app's sign-up request. */
        const val PICTURE_FROM_USERINFO = "pictureFromUserinfo"

        /** The profile [row]'s picture as other people see it: only one Auth0's /userinfo gave ([PICTURE_FROM_USERINFO]). */
        fun shownPicture(row: Map<String, AttributeValue>): String? =
            row["picture"]?.s()?.takeIf { row[PICTURE_FROM_USERINFO]?.bool() == true }
        /** Profile attributes: [AccountClass] and, for PAYGO, [AccountTier]. */
        const val ACCOUNT_CLASS = "accountClass"
        const val ACCOUNT_TIER = "tier"
        /** One person holds a row per app login; more than this under one id is not a real customer. */
        private const val MAX_ROWS_PER_CUSTOMER = 10

        /**
         * The emailIndex key for [email]: trimmed and lowercased, as the admin
         * allowlist compares emails. Null when blank or longer than a valid address.
         */
        fun emailLowerOf(email: String?): String? =
            email?.trim()?.lowercase()?.takeIf { it.isNotEmpty() && it.length <= MAX_EMAIL_LENGTH }
        private const val SEARCH_PAGE_SIZE = 10
        // Each username read costs a profile read, so a prefix many undiscoverable users share stops here.
        private const val MAX_SEARCH_PAGES = 10
        private const val VENDOR_ALLOWLIST_ITEM_ID = "SYSTEM#VENDOR_ALLOWLIST"
        private const val MEMORY_LEARN_FROM_CHATS = "memoryLearnFromChats"
        private const val MEMORY_LEARN_FROM_NOTES = "memoryLearnFromNotes"
        private const val MEMORY_USE_IN_REPLIES = "memoryUseInReplies"
        private const val INDEX_CHATS = "indexChats"
        private const val CONTEXT_SNAPSHOTS_ENABLED = "contextSnapshotsEnabled"
        private const val CONTEXT_SUMMARIZE_AT = "contextSummarizeAtPercent"
        private const val CONTEXT_TURNS_PER_SNAPSHOT = "contextTurnsPerSnapshot"
        private const val CONTEXT_SNAPSHOT_SIZE = "contextSnapshotSize"
        private const val CONTEXT_REBUILD_EVERY = "contextRebuildEvery"
        private const val CONTEXT_SNAPSHOT_MODEL = "contextSnapshotModel"
        private const val PREFERRED_AGENT_ID = "preferredAgentId"
        private const val PREFERRED_CODE_AGENT_ID = "preferredCodeAgentId"
        private const val IS_VECTOR_DB_STORING_ENABLED = "isVectorDbStoringEnabled"
        private const val IS_EMBEDDING_CREATION_ENABLED = "isEmbeddingCreationEnabled"
        private const val IS_WEB_SEARCH_ENABLED = "isWebSearchEnabled"
        private val ENTITLEMENT_ATTRIBUTES = mapOf(
            "#vdb" to IS_VECTOR_DB_STORING_ENABLED,
            "#emb" to IS_EMBEDDING_CREATION_ENABLED,
            "#web" to IS_WEB_SEARCH_ENABLED,
        )
    }
}

/** A profile row's keys and email, as the emailLower backfill reads them. */
data class ProfileEmailRow(val sub: String, val client: String, val email: String?)

/** One Scan page of [ProfileEmailRow]s; [nextKey] is null on the last page. */
data class ProfileEmailPage(val rows: List<ProfileEmailRow>, val nextKey: Map<String, AttributeValue>?)

/** A profile row without a class, as the class migration reads it. */
data class UnclassifiedProfile(val sub: String, val client: String, val customerId: String?)

/** One Scan page of [UnclassifiedProfile]s; [nextKey] is null on the last page. */
data class ProfileClassPage(val rows: List<UnclassifiedProfile>, val nextKey: Map<String, AttributeValue>?)

/** One profile row of a customer, with its class and tier as stored (null on rows from before classes). */
data class ProfileClassRow(
    val sub: String,
    val client: String,
    val customerId: String,
    val email: String?,
    val username: String?,
    val createdAt: String?,
    val accountClass: String?,
    val tier: String?,
)

/** A profile row found by email. Older rows may lack [username] or [createdAt]. */
data class CustomerEmailMatch(
    val customerId: String,
    val client: String,
    val username: String?,
    val createdAt: String?,
)

/** Stored memory switches; null means the customer never set that switch. */
data class StoredMemoryPreferences(
    val learnFromChats: Boolean? = null,
    val learnFromNotes: Boolean? = null,
    val useInReplies: Boolean? = null,
    /** The legacy otherPreferences.memoryEnabled master switch ("false" = all off). */
    val legacyMemoryEnabled: String? = null,
)

/**
 * The vendor allowlist item as stored. Rows saved before per-vendor model
 * lists hold only [allowedVendors], which reads as every model allowed.
 */
data class StoredVendorAllowlist(
    /** Catalog ids; empty means every vendor. */
    val allowedVendors: List<String>,
    /** Catalog id → the models customers may pick, for vendors with a list. */
    val vendorModels: Map<String, List<String>> = emptyMap(),
    val updatedAt: String? = null,
    val updatedBy: String? = null,
)
