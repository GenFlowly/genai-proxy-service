package com.genflowly.service

import com.genflowly.models.ShareRole
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.ShareRow
import com.genflowly.utils.nameShownToOthers

/**
 * Resolves share rows into user-facing profile lists: synthesizes the PUBLIC
 * pseudo-profile, joins real shares to customer profiles, and propagates each
 * share's role. Shared by the conversation and instruction domains — this is
 * the policy that used to live inside the DynamoDB layer.
 */
class SharedUsersResolver(
    private val shareRepository: ShareRepository,
    private val customerProfileRepository: CustomerProfileRepository
) {

    suspend fun getUsersWithSharedEntity(entityId: String): List<com.genflowly.models.CustomerProfile> =
        resolve(shareRepository.getSharesForEntity(entityId))

    /**
     * What the shares of [entityId] let [customerId] do: their own share's role, VIEW by the public link, or null. The
     * same two reads whoever else it is shared with, so the time taken says nothing about an entity they can't see.
     */
    suspend fun roleOn(entityId: String, customerId: String): ShareRole? {
        val own = if (customerId == PUBLIC) null else shareRepository.getEntityShare(entityId, customerId)
        val public = shareRepository.getEntityShare(entityId, PUBLIC)
        // The public link is read-only whatever an old row says (SharePolicy grants PUBLIC VIEW only).
        return own ?: public?.let { ShareRole.VIEW }
    }

    suspend fun getUsersWithSharedConversation(conversationId: String): List<com.genflowly.models.CustomerProfile> =
        resolve(shareRepository.getSharesForConversation(conversationId))

    /** [getUsersWithSharedEntity] as [viewer], who doesn't own the entity, may see it ([visibleTo]). */
    suspend fun getUsersWithSharedEntityFor(viewer: String, entityId: String): List<com.genflowly.models.CustomerProfile> =
        visibleTo(viewer, shareRepository.getShareRowsForEntity(entityId))

    /** [getUsersWithSharedConversation] as [viewer], who doesn't own the conversation, may see it ([visibleTo]). */
    suspend fun getUsersWithSharedConversationFor(viewer: String, conversationId: String): List<com.genflowly.models.CustomerProfile> =
        visibleTo(viewer, shareRepository.getShareRowsForConversation(conversationId))

    /**
     * Whether [sharer] may name [target] in a new share: the public link,
     * someone who can be found by username (discoverable), or someone who has
     * shared something with [sharer] before. Anyone else, an id with no
     * profile included, is refused alike, so sharing can't look people up.
     */
    suspend fun mayShareWith(sharer: String, target: String): Boolean {
        if (target == PUBLIC) return true
        val profile = customerProfileRepository.getCustomerProfileByCustomerId(target) ?: return false
        if (profile["isDiscoverable"]?.bool() == true) return true
        return (shareRepository.conversationSharesWith(sharer) + shareRepository.entitySharesWith(sharer)).any { it.sharedBy == target }
    }

    /**
     * The people of [rows] a viewer who isn't the owner sees: the public
     * link, themselves, whom they added, and whoever is discoverable. The
     * owner's list ([resolve] of every row) names everyone with access.
     */
    private suspend fun visibleTo(viewer: String, rows: List<ShareRow>): List<com.genflowly.models.CustomerProfile> {
        val addedByViewer = rows.filter { it.sharedBy == viewer }.map { it.sharedWith }.toSet()
        return resolve(rows.map { it.sharedWith to it.role })
            .filter { it.customerId == PUBLIC || it.customerId == viewer || it.customerId in addedByViewer || it.isDiscoverable }
    }

    private suspend fun resolve(shares: List<Pair<String, ShareRole>>): List<com.genflowly.models.CustomerProfile> =
        shares.mapNotNull { (customerId, role) ->
            if (customerId == PUBLIC) {
                return@mapNotNull com.genflowly.models.CustomerProfile(
                    customerId = PUBLIC,
                    sub = "",
                    client = "",
                    email = null,
                    name = "Public",
                    picture = null,
                    username = "Public",
                    isDiscoverable = true,
                    // The public link is read-only whatever an old row says (SharePolicy grants PUBLIC VIEW only).
                    role = ShareRole.VIEW
                )
            }

            val profileItem = customerProfileRepository.getCustomerProfileByCustomerId(customerId)
            if (profileItem != null) {
                com.genflowly.models.CustomerProfile(
                    customerId = customerId,
                    sub = profileItem["sub"]?.s() ?: "",
                    client = profileItem["client"]?.s() ?: "",
                    email = profileItem["email"]?.s(),
                    name = nameShownToOthers(profileItem["name"]?.s()),
                    picture = CustomerProfileRepository.shownPicture(profileItem),
                    username = profileItem["username"]?.s(),
                    isDiscoverable = profileItem["isDiscoverable"]?.bool() ?: false,
                    role = role
                )
            } else null
        }

    private companion object {
        const val PUBLIC = "PUBLIC"
    }
}
