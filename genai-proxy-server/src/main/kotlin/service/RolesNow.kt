package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.models.ShareRole
import com.genflowly.repository.ItemHead
import com.genflowly.repository.ShareRepository

/**
 * What [customerId] may do with each of [heads], instructions or parts, at this moment, by id; one they may not see is
 * left out. The shares and the blocks are each one batched, consistent read, so a list of items that was made before a
 * slow call can be checked after it.
 */
internal suspend fun rolesNow(customerId: String, heads: Collection<ItemHead>, shares: ShareRepository, blocks: BlockService): Map<String, ShareRole> {
    val (own, others) = heads.partition { it.creator == customerId }
    val roles = own.associateTo(HashMap()) { it.id to ShareRole.OWNER }
    if (others.isEmpty()) return roles
    val shared = shares.entityShares(others.map { it.id }, listOf(customerId, SharePolicy.PUBLIC))
    val blocked = if (customerId == SharePolicy.PUBLIC) emptySet() else blocks.blockedAmong(customerId, others.map { it.creator })
    for (head in others) {
        val shares = shared[head.id].orEmpty()
        if (head.creator != SYSTEM_GRAPH_OWNER && (shares.isEmpty() || head.creator in blocked)) continue
        // The public link is read-only whatever its row says (SharePolicy grants PUBLIC VIEW only).
        roles[head.id] = if (customerId != SharePolicy.PUBLIC && shares[customerId] == ShareRole.EDIT) ShareRole.EDIT else ShareRole.VIEW
    }
    return roles
}
