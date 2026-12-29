package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.repository.CacheVersionRepository.Resource
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.SyncChangeRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import mu.KotlinLogging

/**
 * Tells everyone who has an instruction or a part that it changed or went: their apps read their list
 * again, their Macs hear of it with the next sync pull. PUBLIC and System stand for the System counter,
 * and have no Mac.
 */
class ItemReaders(
    private val shares: ShareRepository,
    private val cacheVersions: CacheVersionService?,
    private val syncChanges: SyncChangeRepository?,
) {
    /**
     * [itemId] was changed or shared: [owner], [also] and everyone it is shared with hear of it. The change
     * is stored, so a failed read of who that is doesn't fail it: [also] hear at once, and everyone
     * once the read goes through ([SyncChangeRepository.later]).
     */
    suspend fun changed(itemId: String, also: Collection<String>, owner: suspend () -> String?) {
        if (cacheVersions == null && syncChanges == null) return
        suspend fun everyone() = listOfNotNull(owner()) + sharedWith(itemId) + also
        val everyone = try {
            everyone()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.error(e) { "Couldn't read who has $itemId; they hear of its change later" }
            tell(itemId, also)
            syncChanges?.later { tell(itemId, everyone()) }
            return
        }
        tell(itemId, everyone)
    }

    /**
     * Takes [itemId] away from [owner], null when nobody is to be told as its owner, and everyone it is
     * shared with, by [remove]. Whom to tell is read, and noted for their Macs, before: when that fails,
     * this fails and nothing is removed. They are told after it, however it ended: a pull in between
     * still found the item.
     */
    suspend fun <T> removing(itemId: String, owner: String?, remove: suspend () -> T): T =
        removing(listOf(itemId), listOfNotNull(owner) + sharedWith(itemId), remove)

    /** Takes [itemIds] away from [customerIds] by [remove], as the other [removing] does. */
    suspend fun <T> removing(itemIds: Collection<String>, customerIds: Collection<String>, remove: suspend () -> T): T {
        itemIds.forEach { syncChanges?.note(withAMac(customerIds), tableOf(it), it) }
        try {
            return remove()
        } finally {
            withContext(NonCancellable) { itemIds.forEach { tell(it, customerIds) } }
        }
    }

    /** Whether [customerId] was ever told of [itemId]: of one that is gone, all that is left to know them by. */
    suspend fun toldOf(itemId: String, customerId: String): Boolean = syncChanges?.isNoted(customerId, tableOf(itemId), itemId) == true

    private suspend fun sharedWith(itemId: String) = shares.getSharesForEntity(itemId).map { it.first }

    private suspend fun tell(itemId: String, customerIds: Collection<String>) {
        cacheVersions?.bumpFor(if (isPart(itemId)) Resource.PARTS else Resource.INSTRUCTIONS, null, customerIds)
        syncChanges?.mark(withAMac(customerIds), tableOf(itemId), itemId)
    }

    private fun isPart(itemId: String) = itemId.startsWith(PartService.ID_PREFIX)

    private fun tableOf(itemId: String) = if (isPart(itemId)) BuildSyncService.PARTS else BuildSyncService.INSTRUCTIONS

    private fun withAMac(customerIds: Collection<String>) = customerIds.filter { it != PUBLIC && it != SYSTEM_GRAPH_OWNER }

    private companion object {
        val logger = KotlinLogging.logger {}
        const val PUBLIC = "PUBLIC"
    }
}
