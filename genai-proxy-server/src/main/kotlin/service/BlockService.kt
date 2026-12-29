package com.genflowly.service

import com.genflowly.DynamoDBConstants
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.ReportMessage
import com.genflowly.messages.requireInput
import com.genflowly.models.api.BlockedUserResponse
import com.genflowly.models.api.ReportedEntityType
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlock
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.utils.nameShownToOthers
import java.time.Instant
import org.slf4j.LoggerFactory

class UserBlockedException : Exception(ModerationMessage.BLOCKED.english), HasServerMessage {
    override val serverMessage = ModerationMessage.BLOCKED
    override val params = emptyMap<String, String>()
}
class BlockTargetNotFoundException : Exception(ReportMessage.REPORT_BLOCK_TARGET_NOT_FOUND.english), HasServerMessage {
    override val serverMessage = ReportMessage.REPORT_BLOCK_TARGET_NOT_FOUND
    override val params = emptyMap<String, String>()
}

/**
 * The item a block was made from, by its type and id. Where the caller may not learn
 * the owner's customer id, [standInId] goes in its place: apps already installed read
 * that id as required and send it back to block and unblock, and it names only the
 * item the caller reached the owner through.
 */
data class BlockedItem(val entityType: ReportedEntityType, val entityId: String) {
    val standInId: String get() = "$STAND_IN_PREFIX${entityType.name}:$entityId"

    companion object {
        private const val STAND_IN_PREFIX = "item:"

        /** True for an id in the stand-in form, well formed or not; no customer id has it. */
        fun isStandIn(id: String): Boolean = id.startsWith(STAND_IN_PREFIX)

        /** The item [id] stands in for; null when it isn't a well-formed stand-in. */
        fun fromStandIn(id: String): BlockedItem? {
            if (!isStandIn(id)) return null
            val rest = id.removePrefix(STAND_IN_PREFIX)
            val entityType = ReportedEntityType.entries.firstOrNull { it.name == rest.substringBefore(':') } ?: return null
            val entityId = rest.substringAfter(':', missingDelimiterValue = "")
            return BlockedItem(entityType, entityId).takeIf { entityId.isNotBlank() }
        }
    }
}

/**
 * Blocking works both ways: neither side can find the other by username or
 * share with the other, and each other's public items are hidden from them
 * while signed in. Creating a block removes every existing share between them.
 */
class BlockService(
    private val blockRepository: CustomerBlockRepository,
    private val shareRepository: ShareRepository,
    private val purgeRepository: PurgeRepository,
    private val conversationRepository: ConversationRepository,
    private val instructionRepository: InstructionRepository,
    private val customerProfileRepository: CustomerProfileRepository,
    /** Tells the one an item is taken away from, and their Mac. */
    private val readers: ItemReaders = ItemReaders(shareRepository, null, null),
    private val clock: () -> Instant = Instant::now
) {
    private val logger = LoggerFactory.getLogger(BlockService::class.java)

    /**
     * Blocks [blockedCustomerId] for [blockerCustomerId]. [via] is the item the
     * block was made from when the blocker was never shown the person's id
     * (the server resolved the owner): the block then keeps their display
     * name and the item, not their username, and lists and lifts by the item.
     */
    suspend fun block(blockerCustomerId: String, blockedCustomerId: String, via: BlockedItem? = null) {
        requireInput(blockedCustomerId != blockerCustomerId, ReportMessage.REPORT_BLOCK_SELF)
        requireInput(blockedCustomerId != PUBLIC, ReportMessage.REPORT_BLOCK_NOT_A_USER)
        val profile = customerProfileRepository.getCustomerProfileByCustomerId(blockedCustomerId)
            ?: throw BlockTargetNotFoundException()

        blockRepository.block(
            CustomerBlock(
                blockerCustomerId = blockerCustomerId,
                blockedCustomerId = blockedCustomerId,
                blockedUsername = if (via == null) profile[DynamoDBConstants.USERNAME_KEY]?.s() else null,
                blockedName = nameShownToOthers(profile["name"]?.s()),
                createdAt = clock().toString(),
                viaEntityType = via?.entityType?.name,
                viaEntityId = via?.entityId,
            )
        )
        removeShares(from = blockerCustomerId, to = blockedCustomerId, askedBy = blockerCustomerId)
        removeShares(from = blockedCustomerId, to = blockerCustomerId, askedBy = blockerCustomerId)
        logger.info("Customer {} blocked {}", blockerCustomerId, blockedCustomerId)
    }

    suspend fun unblock(blockerCustomerId: String, blockedCustomerId: String) =
        blockRepository.unblock(blockerCustomerId, blockedCustomerId)

    /** Lifts the block [blockerCustomerId] made from [item]; false when there is none. */
    suspend fun unblockByItem(blockerCustomerId: String, item: BlockedItem): Boolean {
        val block = blockRepository.blocksBy(blockerCustomerId)
            .firstOrNull { it.viaEntityType == item.entityType.name && it.viaEntityId == item.entityId } ?: return false
        blockRepository.unblock(blockerCustomerId, block.blockedCustomerId)
        return true
    }

    /**
     * Newest first; a block made from an item names its display name and the item, and
     * the item's [BlockedItem.standInId] for the id, never the person's id or username.
     */
    suspend fun blockedUsers(blockerCustomerId: String): List<BlockedUserResponse> =
        blockRepository.blocksBy(blockerCustomerId)
            .sortedByDescending { it.createdAt }
            .map { block ->
                val via = block.viaEntityId?.let { id ->
                    block.viaEntityType?.let { type -> runCatching { ReportedEntityType.valueOf(type) }.getOrNull() }?.let { BlockedItem(it, id) }
                }
                // Rows written before names were checked may hold an email address.
                val name = nameShownToOthers(block.blockedName)
                if (via == null) BlockedUserResponse(block.blockedCustomerId, block.blockedUsername, name, block.createdAt)
                else BlockedUserResponse(via.standInId, name = name, blockedAt = block.createdAt, entityType = via.entityType, entityId = via.entityId)
            }

    /** Throws when either customer has blocked the other. The PUBLIC pseudo-customer is never blocked. */
    suspend fun ensureNotBlocked(a: String, b: String) {
        if (a == PUBLIC || b == PUBLIC || a == b) return
        if (blockRepository.isBlockedEitherWay(a, b)) throw UserBlockedException()
    }

    suspend fun isBlockedEitherWay(a: String, b: String): Boolean = blockRepository.isBlockedEitherWay(a, b)

    suspend fun blockedAmong(customerId: String, others: Collection<String>): Set<String> = blockRepository.blockedAmong(customerId, others)

    suspend fun relatedCustomerIds(customerId: String): Set<String> = blockRepository.relatedCustomerIds(customerId)

    /** Removes what [to] received from [from], whether [from] owns the item or shared someone else's. */
    private suspend fun removeShares(from: String, to: String, askedBy: String) {
        val conversations = shareRepository.conversationSharesWith(to)
            .filter { it.sharedBy == from || conversationRepository.getConversationById(it.entityId, askedBy)?.customerId == from }
            .map { it.entityId }
        purgeRepository.deleteConversationSharesWith(to, conversations)

        val instructions = shareRepository.entitySharesWith(to)
            .filter { it.sharedBy == from || instructionCreator(it.entityId) == from }
            .map { it.entityId }
        readers.takingAway(instructions, listOf(to)) { purgeRepository.deleteEntitySharesWith(to, instructions) }
    }

    private suspend fun instructionCreator(instructionId: String): String? =
        instructionRepository.getLatestInstructionVersion(instructionId)
            ?.let { instructionRepository.getInstruction(instructionId, it) }
            ?.creator

    private companion object {
        const val PUBLIC = "PUBLIC"
    }
}
