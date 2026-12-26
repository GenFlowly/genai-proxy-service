package com.genflowly.service

import com.genflowly.messages.InvalidInputException
import com.genflowly.models.ShareRole
import com.genflowly.repository.ShareRow
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** F-06 (UA-684): who may grant and revoke which share, independent of the item. */
class SharePolicyTest {
    private val owner = "CU-OWNER"
    private val editor = "CU-EDITOR"
    private val target = "CU-TARGET"
    private val public = SharePolicy.PUBLIC

    @Test
    fun `OWNER is never a grantable role`() {
        assertFailsWith<InvalidInputException> { SharePolicy.requireGrantable(ShareRole.OWNER) }
        SharePolicy.requireGrantable(ShareRole.VIEW)
        SharePolicy.requireGrantable(ShareRole.EDIT)
    }

    @Test
    fun `the owner grants VIEW or EDIT to a person and VIEW to the public link`() {
        for (role in SharePolicy.GRANTABLE) {
            assertEquals(SharePolicy.Grant.WRITE, SharePolicy.grant(owner, isOwner = true, target, role, existing = null))
        }
        assertEquals(SharePolicy.Grant.WRITE, SharePolicy.grant(owner, isOwner = true, public, ShareRole.VIEW, existing = null))
        val added = ShareRow(target, ShareRole.VIEW, editor)
        assertEquals(SharePolicy.Grant.WRITE, SharePolicy.grant(owner, isOwner = true, target, ShareRole.EDIT, added))
    }

    @Test
    fun `the public link is never EDIT, not even the owner's, and one stored as EDIT can only become VIEW`() {
        assertEquals(SharePolicy.Grant.REFUSED, SharePolicy.grant(owner, isOwner = true, public, ShareRole.EDIT, existing = null))
        val stored = ShareRow(public, ShareRole.EDIT, owner)
        assertEquals(SharePolicy.Grant.REFUSED, SharePolicy.grant(owner, isOwner = true, public, ShareRole.EDIT, stored))
        assertEquals(SharePolicy.Grant.WRITE, SharePolicy.grant(owner, isOwner = true, public, ShareRole.VIEW, stored))
    }

    @Test
    fun `a collaborator can't publish, can't grant EDIT and can't change a share someone else added`() {
        assertEquals(SharePolicy.Grant.REFUSED, SharePolicy.grant(editor, isOwner = false, public, ShareRole.VIEW, null))
        assertEquals(SharePolicy.Grant.REFUSED, SharePolicy.grant(editor, isOwner = false, public, ShareRole.EDIT, null))
        assertEquals(SharePolicy.Grant.REFUSED, SharePolicy.grant(editor, isOwner = false, target, ShareRole.EDIT, null))
        val byOwner = ShareRow(target, ShareRole.EDIT, owner)
        assertEquals(SharePolicy.Grant.REFUSED, SharePolicy.grant(editor, isOwner = false, target, ShareRole.VIEW, byOwner))
        val legacy = ShareRow(target, ShareRole.EDIT, null)
        assertEquals(SharePolicy.Grant.REFUSED, SharePolicy.grant(editor, isOwner = false, target, ShareRole.VIEW, legacy))
    }

    @Test
    fun `a collaborator adds people as VIEW and keeps the shares they added`() {
        assertEquals(SharePolicy.Grant.WRITE, SharePolicy.grant(editor, isOwner = false, target, ShareRole.VIEW, null))
        val theirs = ShareRow(target, ShareRole.VIEW, editor)
        assertEquals(SharePolicy.Grant.UNCHANGED, SharePolicy.grant(editor, isOwner = false, target, ShareRole.VIEW, theirs))
        assertEquals(SharePolicy.Grant.REFUSED, SharePolicy.grant(editor, isOwner = false, target, ShareRole.EDIT, theirs))
    }

    @Test
    fun `a share asked for exactly as it stands changes nothing, the public link included`() {
        val link = ShareRow(public, ShareRole.VIEW, owner)
        assertEquals(SharePolicy.Grant.UNCHANGED, SharePolicy.grant(editor, isOwner = false, public, ShareRole.VIEW, link))
        val byOwner = ShareRow(target, ShareRole.EDIT, owner)
        assertEquals(SharePolicy.Grant.UNCHANGED, SharePolicy.grant(editor, isOwner = false, target, ShareRole.EDIT, byOwner))
    }

    @Test
    fun `revoking - yourself always, the owner anyone, a collaborator only what they added, never the link`() {
        assertTrue(SharePolicy.mayRevoke(target, isOwner = false, isCollaborator = false, target, null))
        assertTrue(SharePolicy.mayRevoke(owner, isOwner = true, isCollaborator = false, public, null))
        assertTrue(SharePolicy.mayRevoke(owner, isOwner = true, isCollaborator = false, target, ShareRow(target, ShareRole.VIEW, editor)))
        assertTrue(SharePolicy.mayRevoke(editor, isOwner = false, isCollaborator = true, target, ShareRow(target, ShareRole.VIEW, editor)))
        assertFalse(SharePolicy.mayRevoke(editor, isOwner = false, isCollaborator = true, public, ShareRow(public, ShareRole.VIEW, editor)))
        assertFalse(SharePolicy.mayRevoke(editor, isOwner = false, isCollaborator = true, target, ShareRow(target, ShareRole.VIEW, owner)))
        assertFalse(SharePolicy.mayRevoke(editor, isOwner = false, isCollaborator = true, target, null))
        assertFalse(SharePolicy.mayRevoke(editor, isOwner = false, isCollaborator = false, target, ShareRow(target, ShareRole.VIEW, editor)))
    }
}
