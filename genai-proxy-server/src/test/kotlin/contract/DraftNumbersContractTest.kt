package com.genflowly.contract

import com.genflowly.DynamoDBConstants.ENTITY_KEY
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSION_KEY
import com.genflowly.lane.InstructionsStack
import com.genflowly.messages.ConflictException
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.VersionMessage
import com.genflowly.models.VersionedType.PART
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.DraftResponse
import com.genflowly.models.api.RestoreRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.service.PartSnapshot
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * One person's draft of a part, open on two devices, on DynamoDB Local. The phone's page stays open with the number of its
 * last save while the laptop publishes or discards that draft and writes another one. Whatever the phone then sends is
 * refused, and the laptop's draft stays as it is (UA-874).
 */
@Tag("contract")
class DraftNumbersContractTest {

    private val me = "CU-ada"
    private val stranger = "CU-mallory"
    private val stack by lazy { InstructionsStack() }
    private val versioning get() = stack.versioning

    @BeforeTest
    fun setUp() = InstructionsStack.recreateTables()

    private fun newPart(): String = runBlocking { stack.parts.createPart(me, "Citations", "one").id }

    private suspend fun save(id: String, rev: Long?, text: String, base: Int = 1, who: String = me): Long =
        versioning.saveDraft(who, PART, id, SaveDraftRequest(base, rev, PartSnapshot("Citations", text).toJson())).draft!!.rev

    /** A new draft, saved [times] times. The number of each save. */
    private suspend fun type(id: String, times: Int, base: Int = 1): List<Long> =
        (1..times).fold(emptyList()) { revs, n -> revs + save(id, revs.lastOrNull(), "text $n", base) }

    /** Everything a page can send about the draft it knows as [rev]. */
    private fun requests(id: String, rev: Long, who: String = me): Map<String, suspend () -> Any> = mapOf(
        "save" to { save(id, rev, "the phone's", who = who) },
        "discard" to { versioning.discardDraft(who, PART, id, rev) },
        "commit" to { versioning.commit(who, PART, id, CommitRequest(rev)) },
        "restore" to { versioning.restore(who, PART, id, RestoreRequest(1, rev)) },
    )

    private suspend fun assertRefused(id: String, stale: Long) {
        val laptops: DraftResponse = versioning.draft(me, PART, id)
        requests(id, stale).forEach { (what, send) ->
            val e = assertFailsWith<ConflictException>(what) { send() }
            assertEquals(VersionMessage.VERSION_DRAFT_CHANGED, e.serverMessage, what)
            assertEquals(laptops, versioning.draft(me, PART, id), what)
        }
    }

    /** The laptop's new draft, saved more often than the phone's page saved its own: the phone's number is refused each time. */
    private suspend fun assertRefusedAtEverySave(id: String, stale: Long, base: Int) {
        var rev: Long? = null
        repeat(SAVES + 2) { n ->
            rev = save(id, rev, "the laptop's $n", base)
            assertRefused(id, stale)
        }
    }

    /** Gives the draft the number it had when a draft's saves were counted from 1. */
    private fun numberAsBefore(id: String, rev: Long) {
        DynamoDbLocal.client.updateItem {
            it.tableName(ENTITY_VERSIONS_TABLE)
                .key(
                    mapOf(
                        ENTITY_KEY to AttributeValue.builder().s(EntityVersionRepository.entityKey(PART, id)).build(),
                        ENTITY_VERSION_KEY to AttributeValue.builder().s(EntityVersionRepository.draftKey(me)).build(),
                    )
                )
                .updateExpression("SET #r = :r")
                .conditionExpression("attribute_exists(#r)")
                .expressionAttributeNames(mapOf("#r" to EntityVersionRepository.REV))
                .expressionAttributeValues(mapOf(":r" to AttributeValue.builder().n(rev.toString()).build()))
        }
    }

    @Test
    fun `a page with a draft that was published since changes nothing of the next one`() = runBlocking {
        val id = newPart()
        val phones = type(id, SAVES).last()

        versioning.commit(me, PART, id, CommitRequest(phones))

        assertRefusedAtEverySave(id, phones, base = 2)
    }

    @Test
    fun `a page with a draft that was discarded since changes nothing of the next one`() = runBlocking {
        val id = newPart()
        val phones = type(id, SAVES).last()

        versioning.discardDraft(me, PART, id, phones)

        assertRefusedAtEverySave(id, phones, base = 1)
    }

    @Test
    fun `a new part that was discarded isn't brought back by a page that still has its draft`() = runBlocking {
        val id = "PRT-new"
        val phones = versioning.startDraft(me, PART, id, PartSnapshot("Citations", "one").toJson()).draft!!.rev

        versioning.discardDraft(me, PART, id, phones)

        requests(id, phones).forEach { (what, send) ->
            assertEquals(VersionMessage.VERSION_ITEM_NOT_FOUND, assertFailsWith<NotFoundException>(what) { send() }.serverMessage, what)
        }
    }

    @Test
    fun `a draft from before the numbers were drawn is saved, published and discarded by its number`() = runBlocking {
        val id = newPart()
        type(id, 1)
        numberAsBefore(id, 3)
        val saved = save(id, 3, "two")
        assertEquals(2, versioning.commit(me, PART, id, CommitRequest(saved)).version)

        type(id, 1, base = 2)
        numberAsBefore(id, 1)
        assertEquals(3, versioning.commit(me, PART, id, CommitRequest(1)).version)

        type(id, 1, base = 3)
        numberAsBefore(id, 2)
        assertEquals(null, versioning.discardDraft(me, PART, id, 2).draft)
    }

    /** The phone's page has 3, the third save of a draft that is gone. The next draft had been saved once when the numbers changed. */
    @Test
    fun `a draft that was counted before never reaches the number of an earlier one`() = runBlocking {
        val id = newPart()
        type(id, 1)
        numberAsBefore(id, 1)

        var rev = 1L
        repeat(SAVES + 2) { n ->
            rev = save(id, rev, "the laptop's $n")
            assertRefused(id, stale = 3)
        }
    }

    @Test
    fun `another customer who knows the number gets no answer about the part, and the draft stays`() = runBlocking {
        val id = newPart()
        val rev = type(id, SAVES).last()
        val mine = versioning.draft(me, PART, id)

        requests(id, rev, who = stranger).forEach { (what, send) ->
            assertEquals(VersionMessage.VERSION_ITEM_NOT_FOUND, assertFailsWith<NotFoundException>(what) { send() }.serverMessage, what)
        }

        assertEquals(mine, versioning.draft(me, PART, id))
    }

    /** What an app that knows of no draft sends, while another device has just started one (UA-876). */
    @Test
    fun `a discard that names no draft leaves the one there is, and is fine when there is none`() = runBlocking {
        val id = newPart()
        assertEquals(null, versioning.discardDraft(me, PART, id, null).draft)
        val rev = type(id, SAVES).last()
        val laptops = versioning.draft(me, PART, id)

        val e = assertFailsWith<ConflictException> { versioning.discardDraft(me, PART, id, null) }
        assertEquals(VersionMessage.VERSION_DRAFT_CHANGED, e.serverMessage)
        assertFailsWith<NotFoundException> { versioning.discardDraft(stranger, PART, id, null) }

        assertEquals(laptops, versioning.draft(me, PART, id))
        assertEquals(null, versioning.discardDraft(me, PART, id, rev).draft)
        assertEquals(null, versioning.discardDraft(me, PART, id, null).draft)
    }

    @Test
    fun `a discard that names no draft leaves a new part that is only a draft`() = runBlocking {
        val id = "PRT-new"
        versioning.startDraft(me, PART, id, PartSnapshot("Citations", "one").toJson())

        assertFailsWith<ConflictException> { versioning.discardDraft(me, PART, id, null) }

        assertEquals("one", PartSnapshot.from(versioning.draft(me, PART, id).snapshot!!).text)
    }

    /** The web and admin apps read a JSON number exactly only below 2^53. */
    @Test
    fun `every save has a number of its own that the apps read exactly`() = runBlocking {
        val id = newPart()

        val revs = type(id, 50)

        assertEquals(50, revs.toSet().size)
        assertTrue(revs.all { it in 1..9_007_199_254_740_991 && it.toDouble().toLong() == it })
    }

    private companion object {
        const val SAVES = 3
    }
}
