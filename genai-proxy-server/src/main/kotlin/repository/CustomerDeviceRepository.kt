package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_DEVICES_TABLE
import com.genflowly.config.AppConfig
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
import kotlinx.coroutines.delay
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
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.Update
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import java.security.SecureRandom
import java.time.Duration
import java.time.Instant
import java.time.temporal.ChronoUnit

/** What a Mac says of itself when it registers. */
data class DeviceRegistration(
    val deviceId: String,
    val name: String,
    val publicKey: String,
    val alg: String,
    val appVersion: String,
)

/**
 * How many Macs an account may hold: [maxActive] registrations not revoked, and
 * [registrationsPerHour] new ones in a clock hour (DEVICE_MAX_ACTIVE, DEVICE_REGISTRATIONS_PER_HOUR).
 * A Mac refreshing its own registration counts against neither.
 */
data class DeviceLimits(
    val maxActive: Int = AppConfig.DEFAULT_DEVICE_MAX_ACTIVE,
    val registrationsPerHour: Int = AppConfig.DEFAULT_DEVICE_REGISTRATIONS_PER_HOUR,
) {
    companion object {
        fun of(appConfig: AppConfig) = DeviceLimits(
            appConfig.deviceMaxActive.takeIf { it > 0 } ?: AppConfig.DEFAULT_DEVICE_MAX_ACTIVE,
            appConfig.deviceRegistrationsPerHour.takeIf { it > 0 } ?: AppConfig.DEFAULT_DEVICE_REGISTRATIONS_PER_HOUR,
        )
    }
}

/** A new registration the account's [DeviceLimits] refuse: too many Macs, or too many new ones this hour. */
class DeviceLimitException(
    val rateLimited: Boolean,
    val max: Int,
    /** For a [rateLimited] refusal: seconds until the next hour opens. */
    val retryAfterSeconds: Long,
) : RuntimeException(if (rateLimited) "device registrations rate limited" else "device limit reached")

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
 * Mac are rows in the same partition under "AUDIT#<deviceId>#<time>#<rand>", and the account's
 * counters ([DeviceLimits]) are the row "LIMITS#devices", so the account purge takes them with
 * the devices. A new registration and a revocation change the device row and the counters in one
 * transaction, so parallel registrations can't pass the limits.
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
     * A new registration (a new row, or one started over) is counted against [limits] in the same
     * transaction as its write: [DeviceLimitException] when they refuse it, nothing written.
     */
    suspend fun register(customerId: String, registration: DeviceRegistration, limits: DeviceLimits = DeviceLimits()): DeviceRecord? =
        withContext(Dispatchers.IO) {
            repeat(REGISTER_ATTEMPTS) { attempt ->
                when (val outcome = registerOnce(customerId, registration, limits)) {
                    is Attempt.Done -> return@withContext outcome.record
                    Attempt.Again -> delay(random.nextLong(RETRY_DELAY_MILLIS) * (attempt + 1))
                }
            }
            logger.warn("Device ${registration.deviceId} of $customerId not registered: the account's registrations stayed contended")
            throw DeviceLimitException(rateLimited = true, max = limits.registrationsPerHour, retryAfterSeconds = 1)
        }

    private sealed interface Attempt {
        data class Done(val record: DeviceRecord?) : Attempt
        data object Again : Attempt
    }

    private fun registerOnce(customerId: String, registration: DeviceRegistration, limits: DeviceLimits): Attempt {
        val now = clock()
        try {
            val item = dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_DEVICES_TABLE)
                    .key(key(customerId, registration.deviceId))
                    .updateExpression("SET #name = :name, alg = :alg, appVersion = :appVersion, lastSeenAt = :now")
                    .conditionExpression("attribute_exists(#d) AND attribute_not_exists(revokedAt) AND publicKey = :publicKey")
                    .returnValuesOnConditionCheckFailure(ReturnValuesOnConditionCheckFailure.ALL_OLD)
                    .expressionAttributeNames(mapOf("#name" to "name", "#d" to DEVICE_ID_KEY))
                    .expressionAttributeValues(
                        mapOf(
                            ":name" to s(registration.name),
                            ":publicKey" to s(registration.publicKey),
                            ":alg" to s(registration.alg),
                            ":appVersion" to s(registration.appVersion),
                            ":now" to s(now.toString()),
                        )
                    )
                    .returnValues(ReturnValue.ALL_NEW)
                    .build()
            ).attributes()
            return Attempt.Done(itemToRecord(item))
        } catch (e: ConditionalCheckFailedException) {
            val current = e.item().orEmpty()
            val revokedAt = current["revokedAt"]?.s()
            val registeredKey = current["publicKey"]?.s()
            return when {
                current.isEmpty() -> newRegistration(customerId, registration, limits, now, startingOver = null)
                revokedAt == null && registeredKey != null && sameDeviceKey(registeredKey, registration.publicKey) ->
                    Attempt.Done(refreshSpelledDifferently(customerId, registration, registeredKey, now.toString()))
                revokedAt == null -> {
                    logger.warn("Device ${registration.deviceId} of $customerId refused: its key differs from the registered one")
                    conflict(DeviceMessage.DEVICE_KEY_CHANGED)
                }
                registeredKey == null || sameDeviceKey(registeredKey, registration.publicKey) -> Attempt.Done(null)
                else -> newRegistration(customerId, registration, limits, now, startingOver = revokedAt to registeredKey)
            }
        }
    }

    /**
     * A new row, or a revoked row started over ([startingOver]: its revokedAt and key), written
     * with the account's counters in one transaction. [Attempt.Again] when the device row or the
     * counters changed meanwhile.
     */
    private fun newRegistration(
        customerId: String,
        registration: DeviceRegistration,
        limits: DeviceLimits,
        now: Instant,
        startingOver: Pair<String, String>?,
    ): Attempt {
        val counters = countersUpdate(customerId, limits, now)
        val values = mutableMapOf(
            ":name" to s(registration.name),
            ":publicKey" to s(registration.publicKey),
            ":alg" to s(registration.alg),
            ":appVersion" to s(registration.appVersion),
            ":now" to s(now.toString()),
        )
        val device = Update.builder()
            .tableName(CUSTOMER_DEVICES_TABLE)
            .key(key(customerId, registration.deviceId))
            .expressionAttributeNames(mapOf("#name" to "name", "#d" to DEVICE_ID_KEY))
        if (startingOver == null) {
            device.updateExpression("SET #name = :name, publicKey = :publicKey, alg = :alg, appVersion = :appVersion, lastSeenAt = :now, registeredAt = :now")
                .conditionExpression("attribute_not_exists(#d)")
        } else {
            values[":revokedAt"] = s(startingOver.first)
            values[":revokedKey"] = s(startingOver.second)
            device.updateExpression(
                "SET #name = :name, publicKey = :publicKey, alg = :alg, appVersion = :appVersion, lastSeenAt = :now, registeredAt = :now REMOVE revokedAt"
            ).conditionExpression("attribute_exists(#d) AND revokedAt = :revokedAt AND publicKey = :revokedKey")
        }
        device.expressionAttributeValues(values)
        try {
            dynamoDbClient.transactWriteItems(
                TransactWriteItemsRequest.builder()
                    .transactItems(TransactWriteItem.builder().update(device.build()).build(), TransactWriteItem.builder().update(counters).build())
                    .build()
            )
        } catch (e: TransactionCanceledException) {
            if (e.cancellationReasons().none { it.code() in RETRYABLE_CANCELLATIONS }) throw e
            return Attempt.Again
        }
        logger.info(
            if (startingOver == null) "Device ${registration.deviceId} registered for $customerId"
            else "Device ${registration.deviceId} registered again with a new key for $customerId"
        )
        return Attempt.Done(
            DeviceRecord(
                CustomerDevice(registration.deviceId, registration.name, registration.appVersion, now.toString(), now.toString(), null),
                registration.publicKey,
                registration.alg,
            )
        )
    }

    /**
     * The counters' part of a new registration: one more Mac not revoked and one more this hour,
     * conditional on both staying within [limits] and on the counters being as read. Throws
     * [DeviceLimitException] when they are at a limit already. A counters row from before this
     * account had one starts from the Macs the account holds.
     */
    private fun countersUpdate(customerId: String, limits: DeviceLimits, now: Instant): Update {
        val hour = now.truncatedTo(ChronoUnit.HOURS)
        val bucket = hour.toString()
        val retryAfter = Duration.between(now, hour.plus(Duration.ofHours(1))).seconds.coerceAtLeast(1)
        val stored = dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(CUSTOMER_DEVICES_TABLE).key(key(customerId, LIMITS_ID)).consistentRead(true).build()
        ).item().orEmpty()
        val active = stored[ACTIVE]?.n()?.toIntOrNull()
        val base = active ?: activeDevices(customerId)
        if (base >= limits.maxActive) throw DeviceLimitException(rateLimited = false, max = limits.maxActive, retryAfterSeconds = 0)
        val sameHour = stored[WINDOW_START]?.s() == bucket
        val inWindow = if (sameHour) stored[WINDOW_COUNT]?.n()?.toIntOrNull() ?: 0 else 0
        if (inWindow >= limits.registrationsPerHour) {
            throw DeviceLimitException(rateLimited = true, max = limits.registrationsPerHour, retryAfterSeconds = retryAfter)
        }
        val values = mutableMapOf(
            ":one" to n(1),
            ":base" to n(base),
            ":max" to n(limits.maxActive),
            ":bucket" to s(bucket),
            ":perHour" to n(limits.registrationsPerHour),
        )
        val activeCondition = if (active == null) "attribute_not_exists(#active)" else "#active = :seenActive AND #active < :max"
        if (active != null) values[":seenActive"] = n(active)
        val (expression, windowCondition) = if (sameHour) {
            "SET #active = if_not_exists(#active, :base) + :one, #count = #count + :one" to "#start = :bucket AND #count < :perHour"
        } else {
            "SET #active = if_not_exists(#active, :base) + :one, #start = :bucket, #count = :one" to "(attribute_not_exists(#start) OR #start <> :bucket)"
        }
        return Update.builder()
            .tableName(CUSTOMER_DEVICES_TABLE)
            .key(key(customerId, LIMITS_ID))
            .updateExpression(expression)
            .conditionExpression("$activeCondition AND $windowCondition")
            .expressionAttributeNames(mapOf("#active" to ACTIVE, "#start" to WINDOW_START, "#count" to WINDOW_COUNT))
            .expressionAttributeValues(values.filterKeys { it != ":max" || active != null }.filterKeys { it != ":perHour" || sameHour })
            .build()
    }

    /** The account's Macs not revoked, counted from their rows: where the counters start. */
    private fun activeDevices(customerId: String): Int =
        query(customerId, sortKeyCondition = "#d < :audit", values = mapOf(":audit" to s(DEVICE_AUDIT_PREFIX)))
            .plus(query(customerId, sortKeyCondition = "#d > :audit", values = mapOf(":audit" to s(AFTER_AUDIT_ROWS))))
            .mapNotNull { itemToRecord(it) }
            .count { it.device.revokedAt == null }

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

    /**
     * Stores [challenge] on the Mac's row until [expiresAt], replacing an earlier one. False when
     * the Mac isn't registered or was revoked.
     */
    suspend fun issueChallenge(customerId: String, deviceId: String, challenge: String, expiresAt: Instant): Boolean =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(CUSTOMER_DEVICES_TABLE)
                        .key(key(customerId, deviceId))
                        .updateExpression("SET #challenge = :challenge, #challengeExpires = :expires")
                        .conditionExpression("attribute_exists(#d) AND attribute_not_exists(revokedAt)")
                        .expressionAttributeNames(mapOf("#d" to DEVICE_ID_KEY, "#challenge" to CHALLENGE, "#challengeExpires" to CHALLENGE_EXPIRES))
                        .expressionAttributeValues(mapOf(":challenge" to s(challenge), ":expires" to n(expiresAt.toEpochMilli())))
                        .build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
        }

    /**
     * Uses up the Mac's challenge: true when [challenge] is the one stored, not expired at [now]
     * and the Mac isn't revoked, and then it is gone, so a proof is good for one key delivery.
     */
    suspend fun consumeChallenge(customerId: String, deviceId: String, challenge: String, now: Instant): Boolean =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(CUSTOMER_DEVICES_TABLE)
                        .key(key(customerId, deviceId))
                        .updateExpression("REMOVE #challenge, #challengeExpires")
                        .conditionExpression("#challenge = :challenge AND #challengeExpires > :now AND attribute_not_exists(revokedAt)")
                        .expressionAttributeNames(mapOf("#challenge" to CHALLENGE, "#challengeExpires" to CHALLENGE_EXPIRES))
                        .expressionAttributeValues(mapOf(":challenge" to s(challenge), ":now" to n(now.toEpochMilli())))
                        .build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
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

    /**
     * Marks the Mac revoked as of now, keeping an earlier revocation's time, and takes it off the
     * account's count of Macs in the same transaction. False when there is no such Mac.
     */
    suspend fun revoke(customerId: String, deviceId: String): Boolean = withContext(Dispatchers.IO) {
        val now = s(clock().toString())
        val device = Update.builder()
            .tableName(CUSTOMER_DEVICES_TABLE)
            .key(key(customerId, deviceId))
            .updateExpression("SET revokedAt = :now")
            .conditionExpression("attribute_exists(#d) AND attribute_not_exists(revokedAt)")
            .expressionAttributeNames(mapOf("#d" to DEVICE_ID_KEY))
            .expressionAttributeValues(mapOf(":now" to now))
            .build()
        val counters = Update.builder()
            .tableName(CUSTOMER_DEVICES_TABLE)
            .key(key(customerId, LIMITS_ID))
            .updateExpression("SET #active = #active - :one")
            .conditionExpression("#active > :zero")
            .expressionAttributeNames(mapOf("#active" to ACTIVE))
            .expressionAttributeValues(mapOf(":one" to n(1), ":zero" to n(0)))
            .build()
        for (attempt in 0 until REGISTER_ATTEMPTS) {
            try {
                dynamoDbClient.transactWriteItems(
                    TransactWriteItemsRequest.builder()
                        .transactItems(TransactWriteItem.builder().update(device).build(), TransactWriteItem.builder().update(counters).build())
                        .build()
                )
                logger.info("Device $deviceId revoked for $customerId")
                return@withContext true
            } catch (e: TransactionCanceledException) {
                val codes = e.cancellationReasons().map { it.code() }
                if (codes.none { it in RETRYABLE_CANCELLATIONS }) throw e
                if (CONDITIONAL_CHECK_FAILED in codes) break
                delay(random.nextLong(RETRY_DELAY_MILLIS) * (attempt + 1))
            }
        }
        // Already revoked, no such Mac, or no counters yet (they start from the rows when next needed).
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_DEVICES_TABLE)
                    .key(key(customerId, deviceId))
                    .updateExpression("SET revokedAt = if_not_exists(revokedAt, :now)")
                    .conditionExpression("attribute_exists(#d)")
                    .expressionAttributeNames(mapOf("#d" to DEVICE_ID_KEY))
                    .expressionAttributeValues(mapOf(":now" to now))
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

    private fun n(v: Number) = AttributeValue.builder().n(v.toString()).build()

    private fun itemToRecord(item: Map<String, AttributeValue>): DeviceRecord? {
        val id = item[DEVICE_ID_KEY]?.s() ?: return null
        if (id.startsWith(DEVICE_AUDIT_PREFIX) || id == LIMITS_ID) return null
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
        /** The account's counters row: Macs not revoked, and the current hour's new registrations. */
        const val LIMITS_ID = "LIMITS#devices"
        private const val ACTIVE = "active"
        private const val WINDOW_START = "windowStart"
        private const val WINDOW_COUNT = "windowCount"
        /** On a device row: the challenge it may sign once, and when that stops being usable (epoch millis). */
        private const val CHALLENGE = "keyChallenge"
        private const val CHALLENGE_EXPIRES = "keyChallengeExpiresAt"
        /** A transaction cancelled for these reasons met a condition or another writer: read again and retry. */
        private const val CONDITIONAL_CHECK_FAILED = "ConditionalCheckFailed"
        private val RETRYABLE_CANCELLATIONS = setOf(CONDITIONAL_CHECK_FAILED, "TransactionConflict")
        /** A registration that raced other writes tries this many times in all, waiting a little longer each time. */
        private const val REGISTER_ATTEMPTS = 10
        private const val RETRY_DELAY_MILLIS = 40L
        private val random = SecureRandom()
    }
}
