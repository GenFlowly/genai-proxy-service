package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_DEVICES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.DEVICE_AUDIT_PREFIX
import com.genflowly.DynamoDBConstants.DEVICE_ID_KEY
import com.genflowly.messages.ConflictException
import com.genflowly.messages.DeviceMessage
import com.genflowly.messages.conflict
import com.genflowly.models.api.CustomerDevice
import com.genflowly.models.api.KeyDelivery
import com.genflowly.utils.sameDeviceKey
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.ReturnValuesOnConditionCheckFailure
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import java.security.SecureRandom
import java.time.Instant

/** What a Mac says of itself when it registers. */
data class DeviceRegistration(
    val deviceId: String,
    val name: String,
    val publicKey: String,
    val alg: String,
    val appVersion: String,
)

/** How many of an account's Macs are not revoked, and how many first registered in a recent window. */
data class DeviceRegistrationCounts(val active: Int, val registeredSince: Int)

/** A device row whole: the list's fields and the key the cloud seals to it with. */
data class DeviceRecord(
    val device: CustomerDevice,
    val publicKey: String,
    val alg: String,
)

/**
 * Data access for the CustomerDevices table (UA-633): PK customerId, SK deviceId, so a Mac is
 * only ever found under its account. A Mac registers once and touches its row at every later
 * sign-in; a revoked row keeps its revokedAt and refuses registration. The keys delivered to a
 * Mac are rows in the same partition under "AUDIT#<deviceId>#<time>#<rand>", so the account
 * purge takes them with the devices.
 */
class CustomerDeviceRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    private val clock: () -> Instant = Instant::now,
) {
    /**
     * Creates or refreshes the Mac's row: its name and app version as sent, lastSeenAt now,
     * registeredAt kept from the first time. The device key of a row that isn't revoked is set
     * once: a refresh must send the key the row holds, else [ConflictException] DEVICE_KEY_CHANGED
     * and the row is left as it is. A revoked row refuses the key it was revoked with (null, the
     * row left as it is); a different key starts the row over as a new registration, which is how
     * a Mac that had to make a new key comes back once the account removed its old registration.
     */
    suspend fun register(customerId: String, registration: DeviceRegistration): DeviceRecord? = withContext(Dispatchers.IO) {
        val now = clock().toString()
        try {
            val item = dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_DEVICES_TABLE)
                    .key(key(customerId, registration.deviceId))
                    .updateExpression(
                        "SET #name = :name, publicKey = :publicKey, alg = :alg, appVersion = :appVersion, " +
                            "lastSeenAt = :now, registeredAt = if_not_exists(registeredAt, :now)"
                    )
                    .conditionExpression("attribute_not_exists(revokedAt) AND (attribute_not_exists(publicKey) OR publicKey = :publicKey)")
                    .returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
                    .expressionAttributeNames(mapOf("#name" to "name"))
                    .expressionAttributeValues(
                        mapOf(
                            ":name" to s(registration.name),
                            ":publicKey" to s(registration.publicKey),
                            ":alg" to s(registration.alg),
                            ":appVersion" to s(registration.appVersion),
                            ":now" to s(now),
                        )
                    )
                    .returnValues(ReturnValue.ALL_NEW)
                    .build()
            ).attributes()
            logger.info("Device ${registration.deviceId} registered for $customerId")
            itemToRecord(item)
        } catch (e: ConditionalCheckFailedException) {
            val current = e.item().orEmpty()
            val revokedAt = current["revokedAt"]?.s()
            val registeredKey = current["publicKey"]?.s()
            when {
                current.isEmpty() -> null
                revokedAt == null && registeredKey != null && sameDeviceKey(registeredKey, registration.publicKey) ->
                    refreshSpelledDifferently(customerId, registration, registeredKey, now)
                revokedAt == null -> {
                    logger.warn("Device ${registration.deviceId} of $customerId refused: its key differs from the registered one")
                    conflict(DeviceMessage.DEVICE_KEY_CHANGED)
                }
                registeredKey == null || sameDeviceKey(registeredKey, registration.publicKey) -> null
                else -> startOver(customerId, registration, revokedAt, registeredKey, now)
            }
        }
    }

    /**
     * A refresh of a live row whose stored key is the same key in another base64 spelling (a row
     * written before keys were stored canonically): the refresh, with the key's stored form. Null
     * when the row changed meanwhile.
     */
    private fun refreshSpelledDifferently(customerId: String, registration: DeviceRegistration, storedKey: String, now: String): DeviceRecord? =
        try {
            val item = dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_DEVICES_TABLE)
                    .key(key(customerId, registration.deviceId))
                    .updateExpression(
                        "SET #name = :name, publicKey = :publicKey, alg = :alg, appVersion = :appVersion, lastSeenAt = :now"
                    )
                    .conditionExpression("attribute_not_exists(revokedAt) AND publicKey = :storedKey")
                    .expressionAttributeNames(mapOf("#name" to "name"))
                    .expressionAttributeValues(
                        mapOf(
                            ":name" to s(registration.name),
                            ":publicKey" to s(registration.publicKey),
                            ":alg" to s(registration.alg),
                            ":appVersion" to s(registration.appVersion),
                            ":now" to s(now),
                            ":storedKey" to s(storedKey),
                        )
                    )
                    .returnValues(ReturnValue.ALL_NEW)
                    .build()
            ).attributes()
            itemToRecord(item)
        } catch (e: ConditionalCheckFailedException) {
            null
        }

    /** A revoked row registered again with a new key, as a new registration; null when the row changed meanwhile. */
    private fun startOver(customerId: String, registration: DeviceRegistration, revokedAt: String, revokedKey: String, now: String): DeviceRecord? =
        try {
            val item = dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_DEVICES_TABLE)
                    .key(key(customerId, registration.deviceId))
                    .updateExpression(
                        "SET #name = :name, publicKey = :publicKey, alg = :alg, appVersion = :appVersion, " +
                            "lastSeenAt = :now, registeredAt = :now REMOVE revokedAt"
                    )
                    .conditionExpression("revokedAt = :revokedAt AND publicKey = :revokedKey")
                    .expressionAttributeNames(mapOf("#name" to "name"))
                    .expressionAttributeValues(
                        mapOf(
                            ":name" to s(registration.name),
                            ":publicKey" to s(registration.publicKey),
                            ":alg" to s(registration.alg),
                            ":appVersion" to s(registration.appVersion),
                            ":now" to s(now),
                            ":revokedAt" to s(revokedAt),
                            ":revokedKey" to s(revokedKey),
                        )
                    )
                    .returnValues(ReturnValue.ALL_NEW)
                    .build()
            ).attributes()
            logger.info("Device ${registration.deviceId} registered again with a new key for $customerId")
            itemToRecord(item)
        } catch (e: ConditionalCheckFailedException) {
            null
        }

    /**
     * The account's registrations that count against its limits: rows not revoked, and rows
     * first registered at or after [since], revoked or not. One read of the account's devices.
     */
    suspend fun registrationCounts(customerId: String, since: Instant): DeviceRegistrationCounts {
        val devices = list(customerId)
        return DeviceRegistrationCounts(
            active = devices.count { it.device.revokedAt == null },
            registeredSince = devices.count { runCatching { !Instant.parse(it.device.registeredAt).isBefore(since) }.getOrDefault(true) },
        )
    }

    suspend fun get(customerId: String, deviceId: String): DeviceRecord? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(CUSTOMER_DEVICES_TABLE).key(key(customerId, deviceId)).consistentRead(true).build()
        ).item()
        if (item.isNullOrEmpty()) null else itemToRecord(item)
    }

    /**
     * The account's Macs, oldest registration first; audit rows left out. A runner id starts with a
     * hex digit, so in the sort order the audit rows ("AUDIT#…") sit between the ids that start
     * with a digit and those that start with a letter: the two ranges either side of them are read.
     */
    suspend fun list(customerId: String): List<DeviceRecord> = withContext(Dispatchers.IO) {
        val before = query(customerId, sortKeyCondition = "#d < :audit", values = mapOf(":audit" to s(DEVICE_AUDIT_PREFIX)))
        val after = query(customerId, sortKeyCondition = "#d > :audit", values = mapOf(":audit" to s(AFTER_AUDIT_ROWS)))
        (before + after).mapNotNull { itemToRecord(it) }.sortedWith(compareBy({ it.device.registeredAt }, { it.device.id }))
    }

    /** Marks the Mac revoked as of now, keeping an earlier revocation's time. False when there is no such Mac. */
    suspend fun revoke(customerId: String, deviceId: String): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_DEVICES_TABLE)
                    .key(key(customerId, deviceId))
                    .updateExpression("SET revokedAt = if_not_exists(revokedAt, :now)")
                    .conditionExpression("attribute_exists(#d)")
                    .expressionAttributeNames(mapOf("#d" to DEVICE_ID_KEY))
                    .expressionAttributeValues(mapOf(":now" to s(clock().toString())))
                    .build()
            )
            logger.info("Device $deviceId revoked for $customerId")
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /** Records that the cloud handed the Mac a key: which kind ("llm", "embedding", …), for which vendor. */
    suspend fun recordDelivery(customerId: String, deviceId: String, keyKind: String, vendor: String) = withContext(Dispatchers.IO) {
        val at = clock().toString()
        dynamoDbClient.putItem(
            PutItemRequest.builder()
                .tableName(CUSTOMER_DEVICES_TABLE)
                .item(
                    mapOf(
                        CUSTOMER_ID_KEY to s(customerId),
                        DEVICE_ID_KEY to s("${auditPrefix(deviceId)}$at#${random.nextLong().toULong().toString(16)}"),
                        "keyKind" to s(keyKind),
                        "vendor" to s(vendor),
                        "at" to s(at),
                    )
                )
                .build()
        )
    }

    /** The keys handed to the Mac, newest first, at most [limit]. */
    suspend fun deliveries(customerId: String, deviceId: String, limit: Int = MAX_DELIVERIES): List<KeyDelivery> = withContext(Dispatchers.IO) {
        query(
            customerId,
            sortKeyCondition = "begins_with(#d, :prefix)",
            values = mapOf(":prefix" to s(auditPrefix(deviceId))),
            forward = false,
            limit = limit,
        ).mapNotNull { item ->
            val keyKind = item["keyKind"]?.s() ?: return@mapNotNull null
            val vendor = item["vendor"]?.s() ?: return@mapNotNull null
            KeyDelivery(keyKind, vendor, item["at"]?.s() ?: return@mapNotNull null)
        }
    }

    private fun query(
        customerId: String,
        sortKeyCondition: String? = null,
        values: Map<String, AttributeValue> = emptyMap(),
        forward: Boolean = true,
        limit: Int? = null,
    ): List<Map<String, AttributeValue>> {
        val items = mutableListOf<Map<String, AttributeValue>>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder()
                .tableName(CUSTOMER_DEVICES_TABLE)
                .keyConditionExpression(listOfNotNull("#c = :c", sortKeyCondition).joinToString(" AND "))
                .expressionAttributeNames(mapOf("#c" to CUSTOMER_ID_KEY, "#d" to DEVICE_ID_KEY))
                .expressionAttributeValues(values + (":c" to s(customerId)))
                .scanIndexForward(forward)
                .consistentRead(true)
            limit?.let { builder.limit(it - items.size) }
            if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
            val response = dynamoDbClient.query(builder.build())
            items.addAll(response.items())
            startKey = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey() else null
        } while (!startKey.isNullOrEmpty() && (limit == null || items.size < limit))
        return items
    }

    private fun auditPrefix(deviceId: String) = "$DEVICE_AUDIT_PREFIX$deviceId#"

    private fun key(customerId: String, deviceId: String) =
        mapOf(CUSTOMER_ID_KEY to s(customerId), DEVICE_ID_KEY to s(deviceId))

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    private fun itemToRecord(item: Map<String, AttributeValue>): DeviceRecord? {
        val id = item[DEVICE_ID_KEY]?.s() ?: return null
        if (id.startsWith(DEVICE_AUDIT_PREFIX)) return null
        return DeviceRecord(
            device = CustomerDevice(
                id = id,
                name = item["name"]?.s() ?: return null,
                appVersion = item["appVersion"]?.s().orEmpty(),
                registeredAt = item["registeredAt"]?.s().orEmpty(),
                lastSeenAt = item["lastSeenAt"]?.s().orEmpty(),
                revokedAt = item["revokedAt"]?.s(),
            ),
            publicKey = item["publicKey"]?.s().orEmpty(),
            alg = item["alg"]?.s().orEmpty(),
        )
    }

    companion object {
        /** The most deliveries the audit answers. */
        const val MAX_DELIVERIES = 200
        /** Sorts after every audit row ('$' follows '#') and before every runner id that starts with a letter. */
        private const val AFTER_AUDIT_ROWS = "AUDIT$"
        private val random = SecureRandom()
    }
}
