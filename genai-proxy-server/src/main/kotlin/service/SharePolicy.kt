package com.genflowly.service

import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.requireInput
import com.genflowly.models.ShareRole
import com.genflowly.repository.ShareRow

/**
 * Who may grant and revoke a share of a conversation, an instruction or a part.
 *
 * OWNER is never granted: it comes from the item's own owner column (a
 * conversation's customerId, an instruction's or a part's creator). The owner
 * shares with a person as VIEW or EDIT and with [PUBLIC] (the link: anyone,
 * signed in or not) as VIEW only, and revokes any share. A collaborator (someone the item is shared with directly
 * to edit) adds people as VIEW only and changes or revokes only the shares
 * they added; the public link is the owner's alone. A request for a share
 * exactly as it stands changes nothing and is allowed to anyone who may
 * share, so a dialog that sends its whole list again still saves.
 */
object SharePolicy {
    const val PUBLIC = "PUBLIC"

    /** The roles a share request may carry. */
    val GRANTABLE: Set<ShareRole> = setOf(ShareRole.VIEW, ShareRole.EDIT)

    enum class Grant { WRITE, UNCHANGED, REFUSED }

    /** Refuses a role outside [GRANTABLE] (OWNER) as invalid input. */
    fun requireGrantable(role: ShareRole) = requireInput(role in GRANTABLE, GeneralMessage.INVALID_REQUEST)

    /**
     * What a request by [sharer] (the owner when [isOwner], else a
     * collaborator) to share with [target] as [role] does, given [target]'s
     * [existing] share. [role] is grantable.
     */
    fun grant(sharer: String, isOwner: Boolean, target: String, role: ShareRole, existing: ShareRow?): Grant = when {
        target == PUBLIC && role != ShareRole.VIEW -> Grant.REFUSED
        existing != null && existing.role == role -> Grant.UNCHANGED
        isOwner -> Grant.WRITE
        target == PUBLIC || role != ShareRole.VIEW -> Grant.REFUSED
        existing == null || existing.sharedBy == sharer -> Grant.WRITE
        else -> Grant.REFUSED
    }

    /**
     * Whether [revoker] may take [target] off the item: anyone may take
     * themselves off; the owner anyone; a collaborator only a share they
     * added, never the public link. [existing] is [target]'s share.
     */
    fun mayRevoke(revoker: String, isOwner: Boolean, isCollaborator: Boolean, target: String, existing: ShareRow?): Boolean = when {
        target == revoker -> true
        isOwner -> true
        !isCollaborator || target == PUBLIC -> false
        else -> existing != null && existing.sharedBy == revoker
    }
}
