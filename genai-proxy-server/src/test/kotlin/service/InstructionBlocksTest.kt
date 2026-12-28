package com.genflowly.service

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.di.AppScope
import com.genflowly.messages.ConflictException
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.PartMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.models.CustomerProfile
import com.genflowly.models.FrozenPart
import com.genflowly.models.Instruction
import com.genflowly.models.InstructionBlock
import com.genflowly.models.NewPartBlock
import com.genflowly.models.PartBlock
import com.genflowly.models.ShareRole
import com.genflowly.models.TextBlock
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.RestoreRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.EntityVersionRepository.VersionRow
import com.genflowly.repository.InstructionRepository
import io.ktor.serialization.kotlinx.json.DefaultJson
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * An instruction's blocks: snapshots with and without them, the renderer
 * against the shared fixtures, and a commit rendering text and parts into
 * the Instructions row every reader uses.
 */
class InstructionBlocksTest {

    private val owner = "CU1"
    private val editor = "CU2"
    private val stranger = "CU4"
    private val ins = "INS-1"
    private val cite = "PRT-cite"
    private val format = "PRT-format"

    /** Instructions rows by (id, version). */
    private val rows = sortedMapOf<Pair<String, Int>, Instruction>(compareBy<Pair<String, Int>> { it.first }.thenBy { it.second })
    private val parts = FakePartStore()
    private val builder = InstructionRepository(mockk(relaxed = true), mockk(relaxed = true))
    private val store = FakeVersionStore(onPut = { table, item ->
        if (!parts.onPut(table, item) && table == INSTRUCTION_TABLE) {
            builder.itemToInstruction(item)!!.let { rows[it.id to it.version!!] = it }
        }
    })
    private val instructionRepo = mockk<InstructionRepository>(relaxed = true).also { repo ->
        coEvery { repo.getLatestInstructionVersion(any(), any()) } answers {
            rows.keys.filter { it.first == firstArg<String>() }.maxOfOrNull { it.second }
        }
        coEvery { repo.getInstruction(any(), any(), any()) } answers { rows[firstArg<String>() to secondArg<Int>()] }
        coEvery { repo.listInstructionVersions(any()) } answers { rows.filterKeys { it.first == firstArg<String>() }.values.toList() }
        coEvery { repo.instructionPut(any()) } answers { builder.instructionPut(firstArg()) }
        coEvery { repo.saveInstruction(any()) } answers { firstArg<Instruction>().let { rows[it.id to it.version!!] = it } }
    }
    private val resolver = mockk<SharedUsersResolver>().also {
        it.answersRoles { listOf(editor to ShareRole.EDIT) }
        coEvery { it.getUsersWithSharedEntity(any()) } returns listOf(CustomerProfile(customerId = editor, sub = "", client = "", role = ShareRole.EDIT))
    }
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true).also {
        coEvery { it.getAIConfigPreferences(any()) } returns null
        coEvery { it.getCustomerProfileByCustomerId(owner) } returns mapOf(DynamoDBConstants.USERNAME_KEY to AttributeValue.builder().s("maria").build())
        coEvery { it.getCustomerProfileByCustomerId(editor) } returns mapOf(DynamoDBConstants.USERNAME_KEY to AttributeValue.builder().s("sam").build())
    }
    private val blocks = mockk<BlockService>(relaxed = true).also {
        coEvery { it.isBlockedEitherWay(any(), any()) } returns false
        coEvery { it.relatedCustomerIds(any()) } returns emptySet()
    }
    private val partService = PartService(parts.repo, parts.shareRepo, blocks, ContentFilter(emptyList()), profiles, store.repo)
    private val service = InstructionService(
        instructionRepo, mockk(relaxed = true), profiles, resolver, mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), AppScope(),
        entitlementServiceWith(), blocks, ContentFilter(emptyList()), store.repo, parts = partService,
    )
    private val versioning = VersioningService(store.repo, null, listOf(InstructionVersionAdapter(service), PartVersionAdapter(partService)))

    private fun seedParts() {
        parts.seed(cite, owner, "Citations", "Cite sources.", "Cite every source with a link.")
        parts.seed(format, editor, "Output format", "Use bullet points.", "Use short paragraphs.")
        parts.share(format, owner, ShareRole.VIEW)
    }

    private fun seedInstruction(vararg content: InstructionBlock, frozen: Map<String, FrozenPart> = emptyMap(), text: String = "rendered") {
        rows[ins to 1] = Instruction(ins, owner, "Analyst", text, version = 1, blocks = content.toList(), frozen = frozen, createdAt = "2026-12-01T00:00:00Z")
    }

    private fun draft(vararg content: InstructionBlock, name: String = "Analyst") = InstructionSnapshot(name, blocks = content.toList()).toJson()

    private suspend fun commit(customerId: String, snapshot: JsonElement, base: Int = 1): Int {
        val rev = versioning.draft(customerId, VersionedType.INSTRUCTION, ins).draft?.rev
        val saved = versioning.saveDraft(customerId, VersionedType.INSTRUCTION, ins, SaveDraftRequest(base, rev, snapshot))
        return versioning.commit(customerId, VersionedType.INSTRUCTION, ins, CommitRequest(saved.draft!!.rev)).version
    }

    @Test
    fun `a snapshot stored before blocks reads as one text block holding its text`() {
        val old = InstructionSnapshot.from(Json.parseToJsonElement("""{"name":"Analyst","instruction":"Be brief."}"""))

        assertNull(old.blocks)
        assertEquals(listOf<InstructionBlock>(TextBlock("Be brief.")), old.content)
        assertFalse("blocks" in old.toJson().jsonObject)
        assertFalse(old.hasParts())
    }

    @Test
    fun `blocks go by their type, and a part that follows latest has a null version`() {
        val read = InstructionSnapshot.from(Json.parseToJsonElement(
            """{"name":"A","blocks":[{"type":"text","text":"Hi"},{"type":"part","partId":"PRT-1","version":null},""" +
                """{"type":"part","partId":"PRT-2","version":3},{"type":"newpart","name":"Tone","text":"Warm"}],"extra":1}"""
        ))

        assertEquals(listOf(TextBlock("Hi"), PartBlock("PRT-1", null), PartBlock("PRT-2", 3), NewPartBlock("Tone", "Warm")), read.blocks)
        assertEquals(
            """[{"type":"text","text":"Hi"},{"type":"part","partId":"PRT-1","version":null},""" +
                """{"type":"part","partId":"PRT-2","version":3},{"type":"newpart","name":"Tone","text":"Warm"}]""",
            DefaultJson.encodeToString(ListSerializer(InstructionBlock.serializer()), read.blocks!!),
        )
    }

    @Serializable
    private data class FixturePart(val latest: Int, val versions: Map<String, String>)

    @Serializable
    private data class Fixture(
        val name: String,
        val blocks: List<InstructionBlock>,
        val parts: Map<String, FixturePart> = emptyMap(),
        val unreadable: List<String> = emptyList(),
        val frozen: Map<String, FrozenPart> = emptyMap(),
        val expected: String,
    )

    @Test
    fun `the renderer gives every shared fixture's expected text`() {
        val text = javaClass.getResource("/render-fixtures/cases.json")!!.readText()
        val cases = Json.decodeFromString(ListSerializer(Fixture.serializer()), text)

        assertTrue(cases.size >= 10, "only ${cases.size} cases")
        cases.forEach { case ->
            val rendered = InstructionRenderer.render(case.blocks, case.frozen) { block ->
                if (block.partId in case.unreadable) null
                else case.parts[block.partId]?.let { it.versions[(block.version ?: it.latest).toString()] }
            }
            assertEquals(case.expected, rendered, case.name)
        }
    }

    @Test
    fun `only spaces, tabs, CR and LF are trimmed from a segment`() {
        assertEquals(" x ", InstructionRenderer.trimSegment(" \t\r\n x \n"))
    }

    @Test
    fun `a part turned into text joins the text beside it, and the instruction reads the same`() {
        val frozen = mapOf("PRT-2" to FrozenPart("Other", 1, "Other part."))
        val before = listOf(TextBlock("Be brief.\n\n"), PartBlock("PRT-1"), TextBlock("  More.  "), PartBlock("PRT-2"), TextBlock("\n"), TextBlock("Last."))
        val after = InstructionRenderer.partAsText(before, "PRT-1", "Cite sources.\n")

        assertEquals(
            listOf(TextBlock("Be brief.\n\nCite sources.\n\nMore."), PartBlock("PRT-2"), TextBlock("Last.")),
            after,
        )
        val texts = mapOf("PRT-1" to "Cite sources.\n")
        assertEquals(
            InstructionRenderer.render(before, frozen) { texts[it.partId] },
            InstructionRenderer.render(after, frozen),
        )
        assertEquals(listOf<InstructionBlock>(TextBlock("Only.")), InstructionRenderer.partAsText(listOf(PartBlock("PRT-1")), "PRT-1", "Only."))
        assertEquals(listOf<InstructionBlock>(TextBlock(" Kept as typed ")), InstructionRenderer.partAsText(listOf(TextBlock(" Kept as typed ")), "PRT-1", "x"))
    }

    @Test
    fun `a commit renders its text, a part that follows latest and a pinned part into the row every reader uses`() = runTest {
        seedParts()
        seedInstruction(TextBlock("Be brief."), text = "Be brief.")

        val version = commit(owner, draft(TextBlock("You are an analyst.\n"), PartBlock(cite), PartBlock(format, 1)))

        val row = rows.getValue(ins to version)
        assertEquals("You are an analyst.\n\nCite every source with a link.\n\nUse bullet points.", row.instructions)
        assertEquals(listOf(TextBlock("You are an analyst.\n"), PartBlock(cite), PartBlock(format, 1)), row.blocks)
        assertEquals(
            mapOf(cite to FrozenPart("Citations", 2, "Cite every source with a link."), format to FrozenPart("Output format", 1, "Use bullet points.")),
            row.frozen,
        )
        val stored = InstructionSnapshot.from(Json.parseToJsonElement(store.versionsOf(VersionedType.INSTRUCTION, ins).last().snapshot!!))
        assertEquals(row.instructions, stored.instruction)
        assertEquals(row.frozen, stored.frozen)
    }

    @Test
    fun `the response lists each part box as the caller sees it`() = runTest {
        seedParts()
        seedInstruction(TextBlock("Be brief."), text = "Be brief.")
        val version = commit(owner, draft(TextBlock("You are an analyst."), PartBlock(cite), PartBlock(format, 1)))

        val response = service.getInstructionVersion(owner, ins, version, withParts = true)!!

        assertEquals(
            """{"id":"INS-1","version":2,"name":"Analyst","instruction":"You are an analyst.\n\nCite every source with a link.\n\nUse bullet points.",""" +
                """"icon":null,"color":null,"tags":null,"category":null,"role":"OWNER","createdAt":null,""" +
                """"blocks":[{"type":"text","text":"You are an analyst."},{"type":"part","partId":"PRT-cite","version":null},""" +
                """{"type":"part","partId":"PRT-format","version":1}],""" +
                """"parts":[{"partId":"PRT-cite","name":"Citations","creatorName":"maria","visibility":"private","role":"OWNER",""" +
                """"version":null,"renderedVersion":2,"latestVersion":2,"unavailable":false,"deleted":false,"text":"Cite every source with a link."},""" +
                """{"partId":"PRT-format","name":"Output format","creatorName":"sam","visibility":"shared","role":"VIEW",""" +
                """"version":1,"renderedVersion":1,"latestVersion":2,"unavailable":false,"deleted":false,"text":"Use bullet points."}],"draft":null,"usageCount":null,"lastUsedAt":null}""",
            DefaultJson.encodeToString(com.genflowly.models.api.InstructionResponse.serializer(), response.copy(createdAt = null)),
        )
        assertTrue(service.getInstructionVersion(owner, ins, version)!!.parts.isEmpty())
    }

    @Test
    fun `a part may appear once`() = runTest {
        seedParts()
        seedInstruction(TextBlock("Be brief."), text = "Be brief.")

        val e = assertFailsWith<InvalidInputException> { commit(owner, draft(PartBlock(cite), TextBlock("x"), PartBlock(cite, 1))) }

        assertEquals(InstructionMessage.INSTRUCTION_PART_DUPLICATE, e.serverMessage)
    }

    @Test
    fun `a new part box needs a name and some text`() = runTest {
        seedInstruction(TextBlock("Be brief."), text = "Be brief.")

        val e = assertFailsWith<InvalidInputException> { commit(owner, draft(TextBlock("x"), NewPartBlock("", "Be warm."))) }

        assertEquals(InstructionMessage.INSTRUCTION_NEW_PART_EMPTY, e.serverMessage)
    }

    @Test
    fun `a pinned version the part doesn't have is refused`() = runTest {
        seedParts()
        seedInstruction(TextBlock("Be brief."), text = "Be brief.")

        val e = assertFailsWith<InvalidInputException> { commit(owner, draft(TextBlock("x"), PartBlock(cite, 7))) }

        assertEquals(PartMessage.PART_VERSION_NOT_FOUND to mapOf("name" to "Citations", "version" to "7", "partId" to cite), e.serverMessage to e.params)
    }

    @Test
    fun `a part the author can't see is refused naming its id, and a deleted one by its frozen name and id`() = runTest {
        parts.seed("PRT-private", stranger, "Secret", "hidden")
        seedInstruction(TextBlock("x"), PartBlock("PRT-gone"), frozen = mapOf("PRT-gone" to FrozenPart("Old tone", 2, "Be warm.")))

        val hidden = assertFailsWith<InvalidInputException> { commit(owner, draft(TextBlock("x"), PartBlock("PRT-private"))) }
        assertEquals(PartMessage.PART_NOT_FOUND to mapOf("name" to "PRT-private", "partId" to "PRT-private"), hidden.serverMessage to hidden.params)

        val gone = assertFailsWith<InvalidInputException> { commit(owner, draft(TextBlock("y"), PartBlock("PRT-gone"))) }
        assertEquals(PartMessage.PART_NOT_FOUND to mapOf("name" to "Old tone", "partId" to "PRT-gone"), gone.serverMessage to gone.params)
    }

    @Test
    fun `an editor who can't see the owner's private part still commits, and its box keeps the text it rendered with`() = runTest {
        seedParts()
        val frozen = mapOf(cite to FrozenPart("Citations", 1, "Cite sources."))
        seedInstruction(TextBlock("Be brief."), PartBlock(cite), frozen = frozen, text = "Be brief.\n\nCite sources.")

        val version = commit(editor, draft(TextBlock("Be very brief."), PartBlock(cite)))

        assertEquals("Be very brief.\n\nCite sources.", rows.getValue(ins to version).instructions)
        assertEquals(frozen, rows.getValue(ins to version).frozen)
        val box = service.getInstructionVersion(editor, ins, version, withParts = true)!!.parts.single()
        assertEquals(Triple(true, "Citations", "Cite sources."), Triple(box.unavailable, box.name, box.text))
        assertNull(box.latestVersion)
        val pinned = assertFailsWith<InvalidInputException> { commit(editor, draft(TextBlock("Be very brief."), PartBlock(cite, 1)), base = version) }
        assertEquals(PartMessage.PART_NOT_FOUND to mapOf("name" to "Citations", "partId" to cite), pinned.serverMessage to pinned.params)
    }

    @Test
    fun `a box whose part the reader can't see names its creator, and one whose part is gone says so, on past versions too`() = runTest {
        seedParts()
        seedInstruction(TextBlock("Be brief."), text = "Be brief.")
        val placed = commit(owner, draft(TextBlock("Hi."), PartBlock(format), PartBlock(cite)))
        val latest = commit(owner, draft(TextBlock("Hello."), PartBlock(format), PartBlock(cite)), base = placed)
        parts.shares[format]?.remove(owner)
        parts.rows.keys.removeIf { it.first == cite }

        listOf(placed, latest).forEach { version ->
            val (hidden, gone) = service.getInstructionVersion(owner, ins, version, withParts = true)!!.parts
            assertEquals(listOf(true, false, true, true), listOf(hidden.unavailable, hidden.deleted, gone.unavailable, gone.deleted), "v$version")
            assertEquals(listOf("sam", null), listOf(hidden.creatorName, gone.creatorName), "v$version")
            assertEquals(listOf("Output format", "Citations"), listOf(hidden.name, gone.name), "v$version")
            assertEquals(listOf("Use short paragraphs.", "Cite every source with a link."), listOf(hidden.text, gone.text), "v$version")
            assertEquals(listOf(null, null), listOf(hidden.latestVersion, gone.latestVersion), "v$version")
        }

        coEvery { blocks.isBlockedEitherWay(owner, editor) } returns true
        val blocked = service.getInstructionVersion(owner, ins, latest, withParts = true)!!.parts.first()
        assertEquals(Triple(true, false, null), Triple(blocked.unavailable, blocked.deleted, blocked.creatorName))
    }

    @Test
    fun `a new part box becomes a part of the author's that the instruction follows`() = runTest {
        seedInstruction(TextBlock("Be brief."), text = "Be brief.")

        val version = commit(owner, draft(TextBlock("Be brief."), NewPartBlock(" Tone ", "Be warm.")))

        val row = rows.getValue(ins to version)
        val placed = row.blocks!!.filterIsInstance<PartBlock>().single()
        assertNull(placed.version)
        assertTrue(placed.partId.startsWith("PRT-"))
        assertEquals("Be brief.\n\nBe warm.", row.instructions)
        val part = parts.rows.getValue(placed.partId to 1)
        assertEquals(Triple(owner, "Tone", "Be warm."), Triple(part.creator, part.name, part.text))
        val created = store.versionsOf(VersionedType.PART, placed.partId).single()
        assertEquals("CREATED" to mapOf("fromInstruction" to ins), created.reason to created.details)
    }

    @Test
    fun `a save with text only is refused on an instruction with parts until it sends blocks`() = runTest {
        seedParts()
        seedInstruction(TextBlock("Be brief."), PartBlock(cite), frozen = mapOf(cite to FrozenPart("Citations", 2, "Cite every source with a link.")))

        val textOnly = assertFailsWith<ConflictException> {
            versioning.commitSnapshot(owner, VersionedType.INSTRUCTION, ins, InstructionSnapshot("Analyst", "flattened").toJson(), VersionReason.COMMITTED)
        }
        assertEquals(InstructionMessage.INSTRUCTION_HAS_PARTS, textOnly.serverMessage)
        val oldDraft = versioning.saveDraft(owner, VersionedType.INSTRUCTION, ins, SaveDraftRequest(1, null, InstructionSnapshot("Analyst", "flattened").toJson()))
        assertEquals(InstructionMessage.INSTRUCTION_HAS_PARTS, assertFailsWith<ConflictException> {
            versioning.commit(owner, VersionedType.INSTRUCTION, ins, CommitRequest(oldDraft.draft!!.rev))
        }.serverMessage)

        val version = versioning.commitSnapshot(
            owner, VersionedType.INSTRUCTION, ins,
            InstructionSnapshot("Analyst", blocks = listOf(TextBlock("Be kind."), PartBlock(cite))).toJson(), VersionReason.COMMITTED,
        )
        assertEquals("Be kind.\n\nCite every source with a link.", rows.getValue(ins to version).instructions)
    }

    @Test
    fun `an instruction without parts still saves with text only`() = runTest {
        seedInstruction(TextBlock("Be brief."), text = "Be brief.")

        val version = versioning.commitSnapshot(owner, VersionedType.INSTRUCTION, ins, InstructionSnapshot("Analyst", "  Be kind.\n").toJson(), VersionReason.COMMITTED)

        assertEquals("  Be kind.\n", rows.getValue(ins to version).instructions)
        assertNull(rows.getValue(ins to version).blocks?.takeUnless { it.singleOrNull() is TextBlock })
    }

    @Test
    fun `a draft whose blocks match the published ones has nothing to commit, whatever its stale text says`() = runTest {
        seedParts()
        seedInstruction(TextBlock("Be brief."), PartBlock(cite), frozen = mapOf(cite to FrozenPart("Citations", 2, "Cite every source with a link.")))

        val e = assertFailsWith<InvalidInputException> {
            commit(owner, InstructionSnapshot("Analyst", "stale text", listOf(TextBlock("Be brief."), PartBlock(cite))).toJson())
        }

        assertEquals(VersionMessage.VERSION_NOTHING_TO_COMMIT, e.serverMessage)
    }

    @Test
    fun `restoring a version from before blocks restores its text as one text block`() = runTest {
        seedParts()
        seedInstruction(TextBlock("Be brief."), PartBlock(cite), frozen = mapOf(cite to FrozenPart("Citations", 2, "Cite every source with a link.")))
        rows[ins to 2] = rows.getValue(ins to 1).copy(version = 2)
        rows[ins to 1] = Instruction(ins, owner, "Analyst", "The old text.", version = 1)
        listOf(1 to """{"name":"Analyst","instruction":"The old text."}""", 2 to InstructionSnapshot.of(rows.getValue(ins to 2)).toJson().toString())
            .forEach { (v, snapshot) -> store.repo.putVersionIfAbsent(VersionedType.INSTRUCTION, ins, VersionRow(v, owner, owner, "t", "BASELINE", snapshot = snapshot)) }

        val restored = versioning.restore(owner, VersionedType.INSTRUCTION, ins, RestoreRequest(1))
        val version = versioning.commit(owner, VersionedType.INSTRUCTION, ins, CommitRequest(restored.draft!!.rev)).version

        assertEquals(listOf<InstructionBlock>(TextBlock("The old text.")), (restored.snapshot as JsonObject).let { InstructionSnapshot.from(it).blocks })
        assertEquals("The old text.", rows.getValue(ins to version).instructions)
        assertEquals(listOf<InstructionBlock>(TextBlock("The old text.")), rows.getValue(ins to version).content)
    }

    @Test
    fun `a new instruction can be created with blocks, and its text is their rendering`() = runTest {
        seedParts()

        val created = service.createInstruction(owner, "Analyst", "", null, blocks = listOf(TextBlock("Hi."), PartBlock(cite, 1)))

        assertEquals("Hi.\n\nCite sources.", created.instruction)
        assertEquals("Hi.\n\nCite sources.", rows.getValue(created.id to 1).instructions)
        assertEquals(listOf(PartBlock(cite, 1)), created.parts.map { PartBlock(it.partId, it.version) })
        assertEquals(PartMessage.PART_NOT_FOUND, assertFailsWith<InvalidInputException> {
            service.createInstruction(stranger, "Mine", "", null, blocks = listOf(PartBlock(cite)))
        }.serverMessage)
    }
}
