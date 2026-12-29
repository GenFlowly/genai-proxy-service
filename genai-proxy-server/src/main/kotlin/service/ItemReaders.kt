package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.repository.CacheVersionRepository.Resource
import com.genflowly.repository.PurgeJob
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
    /** Who owns an item, null when it is gone; needed where this runs the jobs that tell people later. */
    private val ownerOf: suspend (itemId: String) -> String? = { error("Nothing says who owns $it") },
) : PurgeJobHandler {
    /**
     * [itemId] was changed or shared: [owner], [also] and everyone it is shared with hear of it. The change
     * is stored, so a failed read of who that is doesn't fail it: [also] hear at once, and everyone
     * once the read goes through, after a restart too ([SyncChangeRepository.later], [run]).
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
            syncChanges?.later(itemId)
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
    private suspend fun <T> removing(itemIds: Collection<String>, customerIds: Collection<String>, remove: suspend () -> T): T {
        itemIds.forEach { syncChanges?.note(withAMac(customerIds), tableOf(it), it) }
        return removed(itemIds, customerIds, remove)
    }

    /**
     * [removing] for what must not wait for a person who can't be told: an account's deletion, an admin's
     * decision, a block. Whom to tell is stored before, one job each ([run]), so none is lost when the
     * server stops halfway, and [remove] runs whether or not they can be told.
     */
    suspend fun <T> takingAway(itemId: String, owner: String?, remove: suspend () -> T): T =
        takingAway(listOf(itemId), listOfNotNull(owner) + sharedWith(itemId), remove)

    suspend fun <T> takingAway(itemIds: Collection<String>, customerIds: Collection<String>, remove: suspend () -> T): T {
        itemIds.forEach { syncChanges?.tellAgain(customerIds.map { id -> if (id == SYSTEM_GRAPH_OWNER) PUBLIC else id }, it) }
        return removed(itemIds, customerIds, remove)
    }

    private suspend fun <T> removed(itemIds: Collection<String>, customerIds: Collection<String>, remove: suspend () -> T): T {
        try {
            return remove()
        } finally {
            withContext(NonCancellable) { itemIds.forEach { tell(it, customerIds) } }
        }
    }

    /**
     * Tells whom [changed] couldn't: of everyone who has the item now, or of the one the job names. One that is
     * gone reads as gone to whoever is told of it.
     */
    override suspend fun run(job: PurgeJob): PurgeOutcome {
        val changes = syncChanges ?: return PurgeOutcome.Done
        val itemId = job.itemId?.substringBeforeLast('#') ?: return PurgeOutcome.Done
        val everyone = job.customerId == SYSTEM_GRAPH_OWNER
        val readers = if (everyone) (listOfNotNull(ownerOf(itemId)) + sharedWith(itemId)).distinct() else listOf(job.customerId)
        val there = readers.filterNot { changes.isGoing(it) }
        cacheVersions?.bumpFor(resourceOf(itemId), null, there)
        withAMac(there).forEach { changes.note(listOf(it), tableOf(itemId), itemId) }
        return PurgeOutcome.Done
    }

    /** Whether [customerId] was ever told of [itemId]: of one that is gone, all that is left to know them by. */
    suspend fun toldOf(itemId: String, customerId: String): Boolean = syncChanges?.isNoted(customerId, tableOf(itemId), itemId) == true

    private suspend fun sharedWith(itemId: String) = shares.getSharesForEntity(itemId).map { it.first }

    private suspend fun tell(itemId: String, customerIds: Collection<String>) {
        cacheVersions?.bumpFor(resourceOf(itemId), null, customerIds)
        syncChanges?.mark(withAMac(customerIds), tableOf(itemId), itemId)
    }

    private fun isPart(itemId: String) = itemId.startsWith(PartService.ID_PREFIX)

    private fun resourceOf(itemId: String) = if (isPart(itemId)) Resource.PARTS else Resource.INSTRUCTIONS

    private fun tableOf(itemId: String) = if (isPart(itemId)) BuildSyncService.PARTS else BuildSyncService.INSTRUCTIONS

    private fun withAMac(customerIds: Collection<String>) = customerIds.filter { it != PUBLIC && it != SYSTEM_GRAPH_OWNER }

    private companion object {
        val logger = KotlinLogging.logger {}
        const val PUBLIC = "PUBLIC"
    }
}
