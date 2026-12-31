package com.genflowly.service

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.BUILT_IN_TOOL_TYPES
import com.genflowly.messages.KeyMessage
import com.genflowly.messages.requireInput
import com.genflowly.models.api.CustomerTool
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.repository.KeyAddressList
import com.genflowly.repository.KeyPlace
import com.genflowly.utils.KeyAddress
import java.time.Duration
import java.time.Instant
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

private val logger = KotlinLogging.logger {}

/**
 * Where a customer's connector keys may be sent. Someone signed in to the account can name any
 * address and any of its keys, so a key goes only to the addresses it was typed for: the engine
 * holds to the list on the key's row, and this class says which list a key has.
 *
 * A key typed in an app that names the addresses gets them with its value
 * ([CustomerCredentialsService.storeToolCredentials]). One without a list, stored before there were
 * lists or by an app that names none, gets the addresses of the connectors that use it: from
 * [KeyAddressMigration] at the latest, and before that from [settle].
 */
class ConnectorKeyAddresses(
    private val credentials: CustomerCredentialsRepository,
    private val tools: CustomerToolsRepository,
    private val now: () -> Instant = Instant::now,
) {
    /**
     * Before a connector or tool that uses [credentialRef] is saved: a key without a list gets the
     * addresses of those that use it already, so the one being saved never adds its own. A key keeps
     * going wherever it went, until the migration, when a list would stop it: one that nothing uses
     * yet, and one used at an address no list can name. One typed within [ON_ITS_WAY] waits too: an
     * app that names no address stores the key first and saves its connector next.
     */
    suspend fun settle(customerId: String, credentialRef: String) {
        if (credentialRef.isBlank() || credentialRef in BUILT_IN_TOOL_TYPES) return
        val row = credentials.getCustomerToolCredentials(customerId, credentialRef) ?: return
        if (!KeyPlace.TOOL.holdsKey(row) || KeyAddressList.read(row) != null || isOnItsWay(row) || credentials.isKeyAddressMigrationDone()) return
        val used = tools.listCustomerTools(customerId).filter { it.credentialRef.trim() == credentialRef }.map(::addressOf)
        if (used.isEmpty() || null in used) return
        credentials.listToolKeyAddresses(customerId, row, used.filterNotNull().distinct().sorted())
        logger.info { "Listed the addresses of a connector key before a connector was saved for customer $customerId" }
    }

    /** Which of the customer's keys the engine sends where: `(name, address) -> Boolean`, false for a name without a key. */
    suspend fun goesTo(customerId: String): (String, String?) -> Boolean =
        goesTo(credentials.listCustomerToolCredentials(customerId))

    /**
     * Whether a key works for any of the connectors and tools that use it: `(name) -> Boolean`, for the
     * names in the customer's [stored] rows. True for one that nothing uses, as an app stores a key
     * before its connector, and for a built-in tool's. One of several users is enough: a key that works
     * somewhere must not look missing because of a connector that someone else added at another address.
     */
    suspend fun worksSomewhere(customerId: String, stored: List<Map<String, AttributeValue>>): (String) -> Boolean {
        val goesTo = goesTo(stored)
        val users = tools.listCustomerTools(customerId).groupBy { it.credentialRef.trim() }
        return { ref -> ref in BUILT_IN_TOOL_TYPES || users[ref]?.any { goesTo(ref, addressOf(it)) } ?: true }
    }

    /** The customer's connector keys by name, each with when it was saved, wherever it goes and whether or not a connector uses it. */
    suspend fun savedKeys(customerId: String): Map<String, String> =
        credentials.listCustomerToolCredentials(customerId).mapNotNull { row ->
            val name = row[DynamoDBConstants.TOOL_TYPE_KEY]?.s()?.takeIf { it !in BUILT_IN_TOOL_TYPES } ?: return@mapNotNull null
            KeyPlace.TOOL.savedAt(row)?.let { name to it }
        }.toMap()

    private suspend fun goesTo(stored: List<Map<String, AttributeValue>>): (String, String?) -> Boolean {
        val rows = stored.filter(KeyPlace.TOOL::holdsKey).associateBy { it[DynamoDBConstants.TOOL_TYPE_KEY]?.s().orEmpty() }
        val lists = rows.mapValues { (_, row) -> KeyAddressList.read(row) }
        val unlistedGoes = lists.values.any { it == null } && !credentials.isKeyAddressMigrationDone()
        return { ref, address ->
            when {
                ref in BUILT_IN_TOOL_TYPES || ref !in rows -> false
                else -> lists[ref]?.let { address in it } ?: unlistedGoes
            }
        }
    }

    private fun isOnItsWay(row: Map<String, AttributeValue>): Boolean {
        val savedAt = KeyPlace.TOOL.savedAt(row) ?: return false
        return Instant.parse(savedAt).plus(ON_ITS_WAY).isAfter(now())
    }

    companion object {
        /** How long a key stored without addresses waits for its connector to be saved. */
        val ON_ITS_WAY: Duration = Duration.ofHours(1)

        /** The addresses the engine sends the requests of [tools] to, without those no key goes to. */
        fun addressesOf(tools: List<CustomerTool>): List<String> = tools.mapNotNull(::addressOf).distinct().sorted()

        /** The address the engine sends [tool]'s requests to; null when it is none a key goes to. */
        fun addressOf(tool: CustomerTool): String? =
            runCatching { ((Json.parseToJsonElement(tool.request) as? JsonObject)?.get("url") as? JsonPrimitive)?.content }.getOrNull()
                ?.let { KeyAddress.of(it.trim()) }

        /**
         * A connector's key has a name of its own: a built-in tool's key goes to that tool's provider and nowhere else.
         * The engine takes U+0085 off the ends of a name and [trim] doesn't, so a name with one would be another there;
         * it refuses it too (http_tool.py key_name).
         */
        fun requireOwnName(credentialRef: String) {
            requireInput('\u0085' !in credentialRef, KeyMessage.KEY_NAME_INVALID)
            requireInput(credentialRef.trim() !in BUILT_IN_TOOL_TYPES, KeyMessage.KEY_NAME_RESERVED, "name" to credentialRef.trim())
        }
    }
}
