package com.genflowly.service

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.BUILT_IN_TOOL_TYPES
import com.genflowly.di.AppScope
import com.genflowly.models.api.CustomerTool
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.repository.KeyAddressList
import com.genflowly.repository.KeyPlace
import com.genflowly.repository.connector
import java.time.Duration
import kotlin.coroutines.CoroutineContext
import kotlin.coroutines.EmptyCoroutineContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import org.slf4j.LoggerFactory
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/**
 * Gives every connector key without a list of addresses one, once: the addresses of the customer's
 * connectors and tools that use it, whatever their status, and none for a key nothing uses. Then it
 * leaves its marker, and from there on the engine sends a key without a list nowhere, and any key
 * only in the places [KeyPlaces] allows.
 *
 * [Mode] is KEY_ADDRESS_MIGRATION. APPLY is the one switch: with it the proxy also refuses a
 * connector key that comes without addresses ([CustomerCredentialsService]), and it waits
 * [START_AFTER], until no instance without the switch is left: no key without a list is stored after
 * its row was read. DRY_RUN only counts.
 *
 * APPLY is for the time after a Mac app that names the addresses of a key is released and people
 * have it: from then on, a key typed in an older one no longer reaches the cloud, and that app
 * doesn't say so.
 *
 * Runs on boot in the background, on every instance at once: a list is written only while the row
 * holds the key that was read and has no other list. A failed read or write leaves the marker
 * unwritten, and the next boot resumes. It Scans the key table, allowed because it is a one-time job
 * and no request path. Logs counts only.
 */
class KeyAddressMigration(
    private val credentials: CustomerCredentialsRepository,
    private val tools: CustomerToolsRepository,
    private val appScope: AppScope,
    private val mode: Mode = Mode.DRY_RUN,
) {
    private val logger = LoggerFactory.getLogger(KeyAddressMigration::class.java)

    enum class Mode {
        APPLY,
        DRY_RUN,
        OFF;

        companion object {
            /** "apply" and "off" as written; anything else, unset included, is a dry run. */
            fun of(value: String?): Mode = when (value?.trim()?.lowercase()) {
                "apply" -> APPLY
                "off" -> OFF
                else -> DRY_RUN
            }
        }
    }

    data class Result(
        val alreadyDone: Boolean,
        /** Connector keys in all; a built-in tool's key is none. */
        val keys: Int = 0,
        /** Those that had their list already. */
        val listed: Int = 0,
        /** Those without a list, which got one (or would). */
        val unlisted: Int = 0,
        /** Those the connectors use at more than one address. */
        val atSeveralAddresses: Int = 0,
        /** Those no connector or tool uses. */
        val unused: Int = 0,
        /** The connectors and tools that name a built-in tool's key as theirs. */
        val connectorsWithBuiltInKey: Int = 0,
        /** The connectors and tools with a key at an address no key goes to ([com.genflowly.utils.KeyAddress]). */
        val connectorsAtNoAddress: Int = 0,
        /** The connectors and tools that put their key where no key goes ([KeyPlaces]). */
        val connectorsWithMisplacedKey: Int = 0,
        /** The connectors and tools that send a header the engine leaves out once this is done ([CustomerToolValidator.hasRoutingHeader]). */
        val connectorsWithRoutingHeader: Int = 0,
        /** The connectors and tools that put a stored value in a header not named for a key ([KeyPlaces.inOtherHeader]); it keeps working. */
        val connectorsWithKeyInOtherHeader: Int = 0,
    )

    fun start(context: CoroutineContext = EmptyCoroutineContext): Job? {
        if (mode == Mode.OFF) return null
        return appScope.launch(context) {
            try {
                if (mode == Mode.APPLY) delay(START_AFTER.toMillis())
                run()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.warn("Key address migration failed ({}); the next boot retries", e.javaClass.simpleName)
            }
        }
    }

    suspend fun run(): Result {
        if (credentials.isKeyAddressMigrationDone()) return Result(alreadyDone = true)
        var result = Result(alreadyDone = false, connectorsWithBuiltInKey = tools.countConnectorsNaming(BUILT_IN_TOOL_TYPES))
        var startKey: Map<String, AttributeValue>? = null
        do {
            val page = credentials.scanToolCredentials(startKey)
            for ((customerId, rows) in page.rows.groupBy { it[DynamoDBConstants.CUSTOMER_ID_KEY]?.s().orEmpty() }) {
                val keys = rows.filter { KeyPlace.TOOL.holdsKey(it) && it[DynamoDBConstants.TOOL_TYPE_KEY]?.s() !in BUILT_IN_TOOL_TYPES }
                if (customerId.isBlank() || keys.isEmpty()) continue
                val inUse = tools.listCustomerTools(customerId).groupBy { it.credentialRef.trim() }
                for (row in keys) {
                    val name = row[DynamoDBConstants.TOOL_TYPE_KEY]?.s().orEmpty()
                    val users = inUse[name].orEmpty()
                    val used = ConnectorKeyAddresses.addressesOf(users)
                    val listed = KeyAddressList.read(row) != null
                    if (!listed && mode == Mode.APPLY) credentials.listToolKeyAddresses(customerId, row, used)
                    result = result.copy(
                        keys = result.keys + 1,
                        listed = result.listed + if (listed) 1 else 0,
                        unlisted = result.unlisted + if (listed) 0 else 1,
                        atSeveralAddresses = result.atSeveralAddresses + if (used.size > 1) 1 else 0,
                        unused = result.unused + if (users.isEmpty()) 1 else 0,
                        connectorsAtNoAddress = result.connectorsAtNoAddress + connectors(users) { ConnectorKeyAddresses.addressOf(it) == null },
                        connectorsWithMisplacedKey = result.connectorsWithMisplacedKey + connectors(users) { KeyPlaces.misplaced(it.request) != null },
                        connectorsWithRoutingHeader =
                            result.connectorsWithRoutingHeader + connectors(users) { CustomerToolValidator.hasRoutingHeader(it.request) },
                        connectorsWithKeyInOtherHeader =
                            result.connectorsWithKeyInOtherHeader + connectors(users) { KeyPlaces.inOtherHeader(it.request) },
                    )
                }
            }
            startKey = page.nextKey
        } while (startKey != null)
        if (mode == Mode.APPLY) credentials.markKeyAddressMigrationDone()
        logger.warn(
            "Key address migration {}: {} connector keys, {} with their addresses already, {} without; {} used at several addresses, " +
                "{} used by no connector; {} connectors name a built-in tool's key, {} are at an address no key goes to, " +
                "{} put their key elsewhere than in a header or a key's query parameter, {} send a header that is left out from then on, " +
                "{} put a stored value in a header not named for a key",
            if (mode == Mode.APPLY) "done" else "dry run, nothing written",
            result.keys, result.listed, result.unlisted, result.atSeveralAddresses, result.unused, result.connectorsWithBuiltInKey,
            result.connectorsAtNoAddress, result.connectorsWithMisplacedKey, result.connectorsWithRoutingHeader, result.connectorsWithKeyInOtherHeader,
        )
        return result
    }

    private fun connectors(users: List<CustomerTool>, which: (CustomerTool) -> Boolean): Int = users.filter(which).distinctBy { it.connector() }.size

    companion object {
        /** Longer than a deploy takes to replace every instance, and any request it still answers. */
        val START_AFTER: Duration = Duration.ofMinutes(10)
    }
}
