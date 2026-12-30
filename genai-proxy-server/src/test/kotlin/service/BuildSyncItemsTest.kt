package com.genflowly.service

import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.SyncMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.models.CustomerProfile
import com.genflowly.models.FrozenPart
import com.genflowly.models.GeneratedPersona
import com.genflowly.models.Instruction
import com.genflowly.models.InstructionBlock
import com.genflowly.models.PartBlock
import com.genflowly.models.ShareRole
import com.genflowly.models.TextBlock
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.SequenceClock
import com.genflowly.repository.SyncChangeRepository
import com.genflowly.providers.EncodingServerClient
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Parts and instructions in the Build sync: a push creates them from the
 * Mac's ids (parts first, so an instruction may place a part the same push
 * made) and answers the id maps, a re-push finds the same items, known ones
 * are last-writer-wins for their creator or an EDIT sharee, and a pull
 * answers what the account keeps and what changed for it since a cursor.
 * The sequence, the feed and the conversations run on DynamoDB Local; the
 * parts and instructions over in-memory stores.
 */
@Tag("contract")
class BuildSyncItemsTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger {}
    private val cid = "CU-ada"
    private val other = "CU-bo"

    private val sequence = BuildSyncSequenceRepository(ddb, logger, now = SequenceClock())
    private val feed = SyncChangeRepository(ddb, sequence)
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence)
    private val projects = ProjectRepository(ddb, logger, sequence)
    private val audit = CodingAuditRepository(ddb, logger, { _, _ -> null })

    private val rows = sortedMapOf<Pair<String, Int>, Instruction>(compareBy<Pair<String, Int>> { it.first }.thenBy { it.second })
    private val parts = FakePartStore()
    private val followers = FakeFollowers()
    private val builder = InstructionRepository(mockk(relaxed = true), mockk(relaxed = true))
    private val store = FakeVersionStore(
        onPut = { table, item ->
            if (!parts.onPut(table, item) && table == INSTRUCTION_TABLE) builder.itemToInstruction(item)!!.let { rows[it.id to it.version!!] = it }
        },
        onUpdate = followers::onUpdate,
        onDelete = followers::onDelete,
    )
    /** Runs after each read of an instruction. */
    private var afterRead: () -> Unit = {}
    private val instructionRepo = mockk<InstructionRepository>(relaxed = true).also { repo ->
        coEvery { repo.getLatestInstructionVersion(any(), any()) } answers { rows.keys.filter { it.first == firstArg<String>() }.maxOfOrNull { it.second } }
        coEvery { repo.getInstruction(any(), any(), any()) } coAnswers { rows[firstArg<String>() to secondArg<Int>()].also { afterRead() } }
        repo.answersFrom { rows.values }
        coEvery { repo.listInstructionVersions(any()) } answers { rows.filterKeys { it.first == firstArg<String>() }.values.toList() }
        coEvery { repo.instructionPut(any()) } answers { builder.instructionPut(firstArg()) }
        coEvery { repo.saveInstruction(any()) } answers { firstArg<Instruction>().let { rows[it.id to it.version!!] = it } }
        coEvery { repo.deleteInstruction(any()) } answers { rows.keys.removeAll { it.first == firstArg<String>() } }
    }
    private val resolver = mockk<SharedUsersResolver>().also {
        it.answersRoles { id -> parts.shares[id].orEmpty().toList() }
        coEvery { it.getUsersWithSharedEntity(any()) } answers {
            parts.shares[firstArg()].orEmpty().map { (id, role) -> CustomerProfile(customerId = id, sub = "", client = "", role = role) }
        }
    }
    private val blocks = mockk<BlockService>(relaxed = true).also {
        coEvery { it.isBlockedEitherWay(any(), any()) } returns false
        coEvery { it.relatedCustomerIds(any()) } returns emptySet()
    }
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true)
    private val encoding = mockk<EncodingServerClient>(relaxed = true)
    private val scope = com.genflowly.di.AppScope()
    private lateinit var cascade: PartRenderCascade
    private val partService = PartService(
        parts.repo, parts.shareRepo, blocks, ContentFilter(emptyList()), profiles, store.repo,
        followers = followers.repo, syncChanges = feed, encoding = encoding, appScope = scope,
        users = object : PartUsers {
            override suspend fun of(customerId: String, instructionId: String) =
                instructions.latestFor(customerId, instructionId)?.let { (row, role) -> row.name to role.canEdit }

            override suspend fun freeze(customerId: String, instructionId: String, partId: String) = cascade.freeze(customerId, instructionId, partId)
        },
    )
    private val instructions: InstructionService = InstructionService(
        instructionRepo, parts.shareRepo, profiles, resolver, mockk(relaxed = true), mockk(relaxed = true),
        encoding, mockk(relaxed = true), scope, entitlementServiceWith(), blocks, ContentFilter(emptyList()),
        store.repo, parts = partService, followers = followers.repo, healer = RenderHealer { cascade.heal(it) }, syncChanges = feed,
    )
    private val versioning = VersioningService(store.repo, null, listOf(InstructionVersionAdapter(instructions), PartVersionAdapter(partService, cascade = { cascade })))
    private val f = AgentSpecFixture()
    private val sync = BuildSyncService(
        conversations, projects, mockk(relaxed = true), mockk(relaxed = true), f.graphRepo, f.graphService, f.specService, sequence, audit,
        parts = partService, instructions = instructions, versioning = versioning, syncChanges = feed,
    )

    private val macPart = "7a0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a01"
    private val macPart2 = "7a0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a02"
    private val macInstruction = "7b0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b01"
    private val macConversation = "7c0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5c01"
    private val macMessage = "7d0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5d01"
    private val saysHi = """[{"type":"text","text":"Hi."}]"""
    private val base: Instant = Instant.now().minusSeconds(3600)
    private fun at(seconds: Long): String = base.plusSeconds(seconds).toString()

    init {
        cascade = PartRenderCascade(followers.repo, instructions, versioning)
    }

    @BeforeEach
    fun setUp() {
        DynamoDbLocal.recreate(CONVERSATION_TABLE, MESSAGE_TABLE, CUSTOMER_PROJECTS_TABLE, CUSTOMER_PREFERENCES_TABLE, CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE, ENTITY_VERSIONS_TABLE)
    }

    private fun json(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    private fun part(id: String, text: String, updatedAt: String, name: String = "Citations") =
        """{"id":"$id","updatedAt":"$updatedAt","name":"$name","snapshot":{"name":"$name","text":"$text"}}"""

    private fun instruction(id: String, blocks: String, updatedAt: String, name: String = "Analyst") =
        """{"id":"$id","updatedAt":"$updatedAt","name":"$name","snapshot":{"name":"$name","blocks":$blocks}}"""

    private fun push(vararg tables: Pair<String, List<String>>, token: String? = null) = runBlocking {
        sync.push(cid, json("{" + tables.joinToString(",") { (table, list) -> "\"$table\":[${list.joinToString(",")}]" } + "}"), token)
    }

    private suspend fun backgroundWorkDone() = scope.coroutineContext[kotlinx.coroutines.Job]!!.children.toList().let { kotlinx.coroutines.joinAll(*it.toTypedArray()) }

    private fun latest(id: String) = rows.filterKeys { it.first == id }.values.maxBy { it.version!! }

    @Test
    fun `parts go before instructions, which place a part the same push made, and both come back as server ids`() {
        val result = push(
            "instructions" to listOf(instruction(macInstruction, """[{"type":"text","text":"Be brief."},{"type":"part","partId":"$macPart","version":null}]""", at(10))),
            "parts" to listOf(part(macPart, "Cite every source.", at(5))),
        )

        val partId = result.partIds.getValue(macPart)
        val instructionId = result.instructionIds.getValue(macInstruction)
        assertTrue(partId.startsWith("PRT-") && instructionId.startsWith("INS-"), "$partId $instructionId")
        assertEquals(emptyList(), result.rejected)
        val made = latest(instructionId)
        assertEquals(listOf<InstructionBlock>(TextBlock("Be brief."), PartBlock(partId, null)), made.blocks)
        assertEquals("Be brief.\n\nCite every source.", made.instructions)
        assertEquals(macInstruction, made.syncClientId)
        assertEquals(macPart, parts.rows.getValue(partId to 1).syncClientId)
        assertEquals(listOf("CREATED"), store.versionsOf(VersionedType.PART, partId).map { it.reason })
        val reply = result.toJson()
        assertEquals(partId, reply["partIds"]!!.jsonObject[macPart]!!.jsonPrimitive.content)
        assertEquals(instructionId, reply["instructionIds"]!!.jsonObject[macInstruction]!!.jsonPrimitive.content)
    }

    @Test
    fun `a synced part or instruction is indexed for search on the caller's token as any create is, and a synced win is not`() = runBlocking {
        val first = push(
            "parts" to listOf(part(macPart, "Cite every source.", at(5))),
            "instructions" to listOf(instruction(macInstruction, """[{"type":"text","text":"Be brief."},{"type":"part","partId":"$macPart","version":null}]""", at(10))),
            token = "tok",
        )
        val partId = first.partIds.getValue(macPart)
        val instructionId = first.instructionIds.getValue(macInstruction)
        backgroundWorkDone()

        coVerify { encoding.encodePart(match { it.data.partId == partId && it.data.version == 1 }, "tok") }
        coVerify { encoding.encodeInstruction(match { it.data.instructionId == instructionId && it.data.version == 1 }, "tok") }

        push("parts" to listOf(part(partId, "Cite every claim.", Instant.now().plusSeconds(60).toString())), token = "tok")
        backgroundWorkDone()

        assertEquals(2, parts.latestOf(partId)!!.version)
        coVerify(exactly = 0) { encoding.encodePart(match { it.data.version == 2 }, any()) }
        coVerify(exactly = 0) { encoding.encodeInstruction(match { it.data.version == 2 }, any()) }
    }

    @Test
    fun `the same push again finds what the first made and answers the same maps, changing nothing`() {
        val body = arrayOf(
            "parts" to listOf(part(macPart, "Cite every source.", at(5))),
            "instructions" to listOf(instruction(macInstruction, """[{"type":"part","partId":"$macPart","version":null}]""", at(10))),
        )
        val first = push(*body)
        val versionsBefore = store.versions.size

        val second = push(*body)

        assertEquals(first.partIds to first.instructionIds, second.partIds to second.instructionIds)
        assertEquals(versionsBefore, store.versions.size)
        assertEquals(1, parts.rows.keys.count { it.first == first.partIds.getValue(macPart) })
    }

    @Test
    fun `a later push wins with one IMPORTED version that renders, an earlier one loses and changes nothing`() {
        val first = push(
            "parts" to listOf(part(macPart, "Cite every source.", at(5))),
            "instructions" to listOf(instruction(macInstruction, """[{"type":"text","text":"Be brief."},{"type":"part","partId":"$macPart","version":null}]""", at(10))),
        )
        val partId = first.partIds.getValue(macPart)
        val instructionId = first.instructionIds.getValue(macInstruction)
        val later = Instant.now().plusSeconds(60).toString()

        push("instructions" to listOf(instruction(instructionId, """[{"type":"text","text":"Be very brief."},{"type":"part","partId":"$partId","version":null}]""", later)))
        assertEquals(2 to "Be very brief.\n\nCite every source.", latest(instructionId).let { it.version to it.instructions })
        assertEquals("IMPORTED" to cid, store.versionsOf(VersionedType.INSTRUCTION, instructionId).last().let { it.reason to it.authorId })

        push("instructions" to listOf(instruction(instructionId, """[{"type":"text","text":"Stale."}]""", at(20))))
        assertEquals(2, latest(instructionId).version)
    }

    @Test
    fun `a synced part commit re-renders the instructions that follow it`() {
        val first = push(
            "parts" to listOf(part(macPart, "Cite every source.", at(5))),
            "instructions" to listOf(instruction(macInstruction, """[{"type":"part","partId":"$macPart","version":null}]""", at(10))),
        )
        val partId = first.partIds.getValue(macPart)
        val instructionId = first.instructionIds.getValue(macInstruction)

        push("parts" to listOf(part(partId, "Cite every claim.", Instant.now().plusSeconds(60).toString())))

        assertEquals(2, parts.latestOf(partId)!!.version)
        assertEquals("Cite every claim.", latest(instructionId).instructions)
        assertEquals("PART_UPDATED", store.versionsOf(VersionedType.INSTRUCTION, instructionId).last().reason)
    }

    @Test
    fun `someone it's shared with to view can't change or delete it`() {
        parts.seed("PRT-11111111-1111-4111-8111-111111111111", other, "Theirs", "Their text.")
        parts.share("PRT-11111111-1111-4111-8111-111111111111", cid, ShareRole.VIEW)

        val result = push(
            "parts" to listOf(part("PRT-11111111-1111-4111-8111-111111111111", "Mine now.", Instant.now().plusSeconds(60).toString())),
            "tombstones" to listOf("""{"table":"parts","id":"PRT-22222222-2222-4222-8222-222222222222"}"""),
        )

        assertEquals(listOf(SyncMessage.SYNC_FORBIDDEN), result.rejected.map { it.code })
        assertEquals(1, parts.latestOf("PRT-11111111-1111-4111-8111-111111111111")!!.version)
        val tomb = push("tombstones" to listOf("""{"table":"parts","id":"PRT-11111111-1111-4111-8111-111111111111"}"""))
        assertEquals(listOf(SyncMessage.SYNC_FORBIDDEN to "tombstones"), tomb.rejected.map { it.code to it.table })
        assertEquals(1, parts.rows.size)
    }

    @Test
    fun `someone who may only view an instruction, by its share or a public one, writes nothing to it and reads nothing of its past`() {
        val theirPart = "PRT-33333333-3333-4333-8333-333333333333"
        val named = "INS-33333333-3333-4333-8333-333333333333"
        val public = "INS-44444444-4444-4444-8444-444444444444"
        parts.seed(theirPart, other, "Style", "Be kind.")
        for (id in listOf(named, public)) {
            rows[id to 1] = placing(id, 1, theirPart to FrozenPart("Style", 1, "Be kind."))
            rows[id to 2] = placing(id, 2)
        }
        parts.share(named, cid, ShareRole.VIEW)
        parts.share(public, "PUBLIC", ShareRole.VIEW)
        val later = Instant.now().plusSeconds(60).toString()

        for (id in listOf(named, public)) {
            for (blocks in listOf(saysHi, "[]", """[{"type":"part","partId":"$theirPart","version":1}]""")) {
                val result = push("instructions" to listOf(instruction(id, blocks, later, name = "Mine now")))
                assertEquals(listOf(Triple("instructions", id, SyncMessage.SYNC_FORBIDDEN)), result.rejected.map { Triple(it.table, it.id, it.code) })
                assertEquals(emptyList(), result.clamped)
            }
            assertEquals(placing(id, 2), latest(id))
        }
        coVerify(exactly = 0) { instructionRepo.lastShown(any(), any()) }
        coVerify(exactly = 0) { parts.repo.getLatest(any(), any()) }
        assertEquals(emptyList(), store.versions)
    }

    @Test
    fun `an instruction placing a part the server doesn't have is refused, and a pin past the part's latest is clamped`() {
        val result = push(
            "parts" to listOf(part(macPart, "Cite.", at(5))),
            "instructions" to listOf(
                instruction(macInstruction, """[{"type":"part","partId":"$macPart2","version":null}]""", at(10)),
                instruction("7b0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b02", """[{"type":"part","partId":"$macPart","version":5}]""", at(10), name = "Pinned"),
            ),
        )

        assertEquals(listOf(Triple("instructions", macInstruction, SyncMessage.SYNC_UNKNOWN_PART)), result.rejected.map { Triple(it.table, it.id, it.code) })
        assertEquals(macPart2, result.rejected.single().params["partId"])
        assertTrue(macInstruction !in result.instructionIds)
        val pinned = result.instructionIds.getValue("7b0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b02")
        assertEquals(PartBlock(result.partIds.getValue(macPart), 1), latest(pinned).blocks!!.single())
        assertEquals(listOf("instructions" to "7b0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b02"), result.clamped.map { it.table to it.id })
    }

    @Test
    fun `a part the caller can't see is refused as one the server doesn't have, the instruction's owner seeing it or not`() {
        val theirPart = "PRT-33333333-3333-4333-8333-333333333333"
        val noPart = "PRT-44444444-4444-4444-8444-444444444444"
        val shared = "INS-33333333-3333-4333-8333-333333333333"
        parts.seed(theirPart, other, "Private", "Bo's private text.")
        rows[shared to 1] = Instruction(shared, other, "Shared", "Hello.", version = 1, createdAt = at(0))
        parts.share(shared, cid, ShareRole.EDIT)
        fun pushed(id: String, partId: String) = push(
            "instructions" to listOf(instruction(id, """[{"type":"part","partId":"$partId","version":7}]""", at(10))),
        )

        for (id in listOf(shared, macInstruction)) {
            val refused = listOf(theirPart, noPart).map { partId ->
                val result = pushed(id, partId)
                assertEquals(emptyList(), result.clamped)
                result.rejected.map { Triple(it.table, it.code, it.params - "partId") }
            }
            assertEquals(listOf(Triple("instructions", SyncMessage.SYNC_UNKNOWN_PART, mapOf("id" to id))), refused[0])
            assertEquals(refused[1], refused[0])
        }
        assertEquals(listOf(shared to 1), rows.keys.toList())
        assertEquals("Hello.", latest(shared).instructions)
    }

    @Test
    fun `someone else's instruction is refused as one that doesn't exist, whether it places the part or did`() {
        val theirPart = "PRT-33333333-3333-4333-8333-333333333333"
        val placed = "INS-33333333-3333-4333-8333-333333333333"
        val removed = "INS-44444444-4444-4444-8444-444444444444"
        val nowhere = "INS-55555555-5555-4555-8555-555555555555"
        parts.seed(theirPart, other, "Private", "Bo's private text.")
        listOf(placed, removed).forEach { rows[it to 1] = placing(it, 1, theirPart to FrozenPart("Private", 1, "Bo's private text.")) }
        rows[removed to 2] = placing(removed, 2)

        val refused = listOf(placed, removed, nowhere).map { id ->
            val result = push("instructions" to listOf(instruction(id, """[{"type":"part","partId":"$theirPart","version":1}]""", at(600))))
            assertEquals(emptyList(), result.clamped)
            result.rejected.map { Triple(it.table, it.code, it.params - "id") }
        }

        assertEquals(listOf(Triple("instructions", SyncMessage.SYNC_FORBIDDEN, mapOf("table" to "instructions"))), refused[0])
        assertEquals(refused[2], refused[0])
        assertEquals(refused[2], refused[1])
        assertEquals(setOf(placed to 1, removed to 1, removed to 2), rows.keys.toSet())
    }

    @Test
    fun `an editor's change goes through when the owner re-pinned or took out a part the editor can't see (UA-838)`() {
        val theirPart = "PRT-33333333-3333-4333-8333-333333333333"
        val shared = "INS-33333333-3333-4333-8333-333333333333"
        parts.seed(theirPart, other, "Style", "Be kind.", "Be kinder.")
        rows[shared to 1] = placing(shared, 1, theirPart to FrozenPart("Style", 1, "Be kind."), pin = 1)
        rows[shared to 2] = placing(shared, 2, theirPart to FrozenPart("Style", 2, "Be kinder."))
        parts.share(shared, cid, ShareRole.EDIT)
        fun edit(text: String, updatedAt: String) = push(
            "instructions" to listOf(instruction(shared, """[{"type":"text","text":"$text"},{"type":"part","partId":"$theirPart","version":1}]""", updatedAt, name = "Shared")),
        ).also { assertEquals(emptyList(), it.rejected) }
        fun later(seconds: Long) = Instant.now().plusSeconds(seconds).toString()

        val lost = edit("Too old.", at(-60))
        assertEquals(emptyList(), lost.clamped)
        assertEquals(2, latest(shared).version)

        val repinned = edit("Hi.", later(60))
        assertEquals(listOf<InstructionBlock>(TextBlock("Hi."), PartBlock(theirPart, null)), latest(shared).blocks)
        assertEquals(3 to "Hi.\n\nBe kinder.", latest(shared).let { it.version to it.instructions })
        assertEquals(listOf("instructions" to shared), repinned.clamped.map { it.table to it.id })
        assertTrue(Instant.parse(repinned.clamped.single().updatedAt) <= Instant.now())

        rows[shared to 3] = latest(shared).copy(createdAt = at(700))
        val same = edit("Hi.", later(60))
        assertEquals(3, latest(shared).version)
        assertEquals(listOf(at(700)), same.clamped.map { it.updatedAt })

        rows[shared to 4] = placing(shared, 4)
        val removed = edit("Hey.", later(60))
        assertEquals(5 to "Hey.\n\nBe kinder.", latest(shared).let { it.version to it.instructions })
        assertTrue(latest(shared).content.all { it is TextBlock })
        assertEquals(listOf(shared), removed.clamped.map { it.id })
    }

    /**
     * Stores [row] after the [n]th read of an instruction, unless its version is taken by then; a commit made from
     * what was read before it is refused, as its condition would be. Answers whether it was stored.
     */
    private fun commitAfterReading(n: Int, row: Instruction): () -> Boolean {
        var reads = 0
        var landed = false
        var stale = false
        afterRead = {
            if (++reads == n && rows.putIfAbsent(row.id to row.version!!, row) == null) {
                landed = true
                stale = true
            }
        }
        coEvery { instructionRepo.getLatestInstructionVersion(any(), any()) } answers {
            stale = false
            rows.keys.filter { it.first == firstArg<String>() }.maxOfOrNull { it.second }
        }
        store.refuseCommits = { it.startsWith("INSTRUCTION#") && stale }
        return { landed }
    }

    @Test
    fun `a box the owner takes out while an editor's push is applied stays out, and the text it leaves is the one it showed (UA-838)`() {
        val theirPart = "PRT-33333333-3333-4333-8333-333333333333"
        parts.seed(theirPart, other, "Style", "Be kind.", "Private since.")
        for (editedAfter in listOf(false, true)) {
            var at = 0
            do {
                val shared = "INS-%08d-3333-4333-8333-%012d".format(++at, if (editedAfter) 1 else 0)
                rows[shared to 1] = placing(shared, 1, theirPart to FrozenPart("Style", 1, "Be kind."), pin = 1)
                parts.share(shared, cid, ShareRole.EDIT)
                val removed = placing(shared, 2).copy(name = "The owner's", createdAt = Instant.now().toString())
                val landed = commitAfterReading(at, removed)

                val pushedAt = if (editedAfter) Instant.now().plusSeconds(60).toString() else at(600)
                val blocks = """[{"type":"text","text":"Hi."},{"type":"part","partId":"$theirPart","version":1}]"""
                val result = push("instructions" to listOf(instruction(shared, blocks, pushedAt, name = "The editor's")))

                assertEquals(emptyList(), result.rejected)
                val now = latest(shared)
                if (!landed()) assertEquals(listOf(TextBlock("Hi."), PartBlock(theirPart, 1)), now.blocks)
                else if (!editedAfter) assertEquals(removed, now, "after read $at")
                else assertEquals(3 to listOf<InstructionBlock>(TextBlock("Hi."), TextBlock("Be kind.")), now.version to now.blocks, "after read $at")
            } while (landed())
            assertTrue(at > 3, "the owner's change landed after $at reads only")
        }
    }

    @Test
    fun `an item other commits keep overtaking is asked for again, not applied over them, and holds back no other row (UA-858)`() {
        val shared = "INS-33333333-3333-4333-8333-333333333333"
        val sharedPart = "PRT-33333333-3333-4333-8333-333333333333"
        rows[shared to 1] = placing(shared, 1)
        parts.seed(sharedPart, other, "Style", "Be kind.")
        for (id in listOf(shared, sharedPart)) parts.share(id, cid, ShareRole.EDIT)
        val edits = arrayOf(
            "parts" to listOf(part(sharedPart, "The editor's.", moment()), part(macPart, "Cite.", moment())),
            "instructions" to listOf(instruction(shared, saysHi, moment()), instruction(macInstruction, saysHi, moment())),
        )
        store.refuseCommits = { it == "INSTRUCTION#$shared" || it == "PART#$sharedPart" }

        val result = push(*edits)

        // The Mac sends a row refused with this code again (REQUEUE_CODES in genai-engine/hosts/mac/sync/rows.py).
        val again = SyncMessage.SYNC_UNKNOWN_PARENT
        assertEquals(listOf(Triple("parts", sharedPart, again), Triple("instructions", shared, again)), result.rejected.map { Triple(it.table, it.id, it.code) })
        assertEquals(placing(shared, 1), latest(shared))
        assertEquals("Be kind.", parts.latestOf(sharedPart)?.text)
        assertEquals(setOf(macPart) to setOf(macInstruction), result.partIds.keys to result.instructionIds.keys)

        store.refuseCommits = { false }
        assertEquals(emptyList(), push(*edits).rejected)
        assertEquals("Hi." to "The editor's.", latest(shared).instructions to parts.latestOf(sharedPart)?.text)
    }

    @Test
    fun `a part its owner commits while an editor's push is applied keeps the owner's newer text`() {
        val shared = "PRT-33333333-3333-4333-8333-333333333333"
        parts.seed(shared, other, "Style", "Be kind.")
        parts.share(shared, cid, ShareRole.EDIT)
        var reads = 0
        coEvery { parts.repo.getLatest(shared, any()) } answers {
            parts.latestOf(shared).also {
                if (++reads == 1) parts.rows[shared to 2] = it!!.copy(version = 2, text = "The owner's.", createdAt = Instant.now().toString())
            }
        }

        val result = push("parts" to listOf(part(shared, "The editor's.", at(600))))

        assertEquals(emptyList(), result.rejected)
        assertEquals(2 to "The owner's.", parts.latestOf(shared)!!.let { it.version to it.text })
    }

    @Test
    fun `however many boxes an editor pushes of parts they can't see, the history is read once, and a part twice is refused`() {
        val shared = "INS-33333333-3333-4333-8333-333333333333"
        val hidden = (1..300).map { "PRT-%08d-3333-4333-8333-333333333333".format(it) }
        rows[shared to 1] = placing(shared, 1).let { row -> row.copy(blocks = row.blocks!! + hidden.map { PartBlock(it) }, frozen = hidden.associateWith { FrozenPart("Style", 1, "Text of $it.") }) }
        rows[shared to 2] = placing(shared, 2)
        parts.share(shared, cid, ShareRole.EDIT)
        fun boxes(ids: List<String>) = ids.joinToString(",", "[", "]") { """{"type":"part","partId":"$it","version":null}""" }
        val later = Instant.now().plusSeconds(60).toString()

        val twice = push("instructions" to listOf(instruction(shared, boxes(List(300) { hidden[0] }), later)))
        assertEquals(listOf(InstructionMessage.INSTRUCTION_PART_DUPLICATE), twice.rejected.map { it.code })
        coVerify(exactly = 1) { parts.repo.getLatest(any(), any()) }
        coVerify(exactly = 0) { instructionRepo.lastShown(any(), any()) }

        val unknown = push("instructions" to listOf(instruction(shared, boxes(hidden + "PRT-99999999-9999-4999-8999-999999999999"), later)))
        assertEquals(listOf(SyncMessage.SYNC_UNKNOWN_PART to "PRT-99999999-9999-4999-8999-999999999999"), unknown.rejected.map { it.code to it.params["partId"] })
        coVerify(exactly = 1) { instructionRepo.lastShown(any(), any()) }

        assertEquals(emptyList(), push("instructions" to listOf(instruction(shared, boxes(hidden), later))).rejected)
        coVerify(exactly = 2) { instructionRepo.lastShown(any(), any()) }
        assertEquals(hidden.map { TextBlock("Text of $it.") }, latest(shared).blocks)
    }

    @Test
    fun `what an instruction last showed is for those who can see it`() = runBlocking {
        val theirPart = "PRT-33333333-3333-4333-8333-333333333333"
        val id = "INS-33333333-3333-4333-8333-333333333333"
        val shown = FrozenPart("Style", 1, "Be kind.")
        rows[id to 1] = placing(id, 1, theirPart to shown)
        rows[id to 2] = placing(id, 2)

        assertEquals(mapOf(theirPart to shown), instructions.lastShown(other, id, setOf(theirPart)))
        assertEquals(emptyMap(), instructions.lastShown(cid, id, setOf(theirPart)))
        parts.share(id, cid, ShareRole.EDIT)
        assertEquals(mapOf(theirPart to shown), instructions.lastShown(cid, id, setOf(theirPart)))
        coEvery { blocks.isBlockedEitherWay(cid, other) } returns true
        assertEquals(emptyMap(), instructions.lastShown(cid, id, setOf(theirPart)))
        assertEquals(emptyMap(), instructions.lastShown(cid, "INS-nowhere", setOf(theirPart)))
    }

    /** Bo's instruction [id] at [version], with [part] rendered in it when given. */
    private fun placing(id: String, version: Int, part: Pair<String, FrozenPart>? = null, pin: Int? = null) = Instruction(
        id, other, "Shared", listOfNotNull("Hello.", part?.second?.text).joinToString("\n\n"), version = version, createdAt = at(version.toLong()),
        blocks = listOfNotNull(TextBlock("Hello."), part?.let { PartBlock(it.first, pin) }), frozen = listOfNotNull(part).toMap(),
    )

    @Test
    fun `an edit made offline before the owner's sign-in gave the instruction a persona still wins (UA-837)`() = runBlocking {
        DynamoDbLocal.recreate(INSTRUCTION_TABLE)
        val real = InstructionRepository(ddb, logger)
        val id = "INS-33333333-3333-4333-8333-333333333333"
        val executor = mockk<GenerationAgentExecutor>().also {
            coEvery { it.executeWithCustomerFailover<GeneratedPersona>(any(), any(), any(), any(), any(), any(), any()) } returns
                GeneratedPersona("x", "🧪", "#6d3be5", "Analysis", listOf("lab"))
        }
        val signIn = InstructionService(
            real, parts.shareRepo, profiles, resolver, mockk(relaxed = true), executor, encoding, mockk(relaxed = true), scope,
            entitlementServiceWith(), blocks, ContentFilter(emptyList()),
        )
        val row = real.instructionPut(Instruction(id, cid, "Mine", "Old text.", version = 1)).put().item()
        ddb.putItem { it.tableName(INSTRUCTION_TABLE).item(row + ("createdAt" to AttributeValue.builder().s(at(0)).build())) }

        signIn.backfillInstructionsAsync(cid, signIn.getLatestCustomerInstructions(cid))
        backgroundWorkDone()
        rows[id to 1] = InstructionRepository(ddb, logger).getInstruction(id, 1)!!
        assertEquals("🧪", rows.getValue(id to 1).icon)

        push("instructions" to listOf(instruction(id, """[{"type":"text","text":"Written offline."}]""", at(600))))
        assertEquals(2 to "Written offline.", latest(id).let { it.version to it.instructions })
    }

    /** The account's part and the instruction that places it, both known to its Mac by their server ids; nothing else is stored. */
    private fun partAndInstruction(): Pair<String, String> {
        rows.clear()
        parts.rows.clear()
        followers.rows.clear()
        store.versions.clear()
        val first = push(
            "parts" to listOf(part(macPart, "Cite.", at(5))),
            "instructions" to listOf(instruction(macInstruction, """[{"type":"text","text":"Be brief."},{"type":"part","partId":"$macPart","version":null}]""", at(10))),
        )
        return first.partIds.getValue(macPart) to first.instructionIds.getValue(macInstruction)
    }

    private fun writtenWith(partId: String, text: String) = """[{"type":"text","text":"$text"},{"type":"part","partId":"$partId","version":null}]"""

    /** A time after everything stored so far and before everything stored from now on. */
    private fun moment(): String {
        Thread.sleep(5)
        return Instant.now().toString().also { Thread.sleep(5) }
    }

    private fun changedOnTheWebsite(partId: String, text: String) = runBlocking {
        versioning.commitSnapshot(cid, VersionedType.PART, partId, PartSnapshot("Citations", text).toJson(), VersionReason.COMMITTED)
    }

    private fun reasons(id: String) = store.versionsOf(VersionedType.INSTRUCTION, id).map { it.reason }

    @Test
    fun `an edit of an instruction from before versions were kept outlives the re-render of a part changed after it`() {
        val (partId, id) = partAndInstruction()
        store.versions.removeAll { it.first == "INSTRUCTION#$id" }
        val edit = moment()
        changedOnTheWebsite(partId, "Cite all.")
        assertEquals(listOf("BASELINE", "PART_UPDATED"), reasons(id))

        assertEquals(emptyList(), push("instructions" to listOf(instruction(id, writtenWith(partId, "From the Mac."), edit))).rejected)
        assertEquals(listOf("BASELINE", "PART_UPDATED", "IMPORTED"), reasons(id))
        assertEquals("From the Mac.\n\nCite all.", latest(id).instructions)
    }

    @Test
    fun `an edit of an instruction outlives the re-renders of a part changed after it (UA-848)`() {
        fun kept(change: (partId: String, id: String, edit: String) -> BuildSyncService.PushResult) {
            val (partId, id) = partAndInstruction()
            val result = change(partId, id, instruction(id, writtenWith(partId, "Written on the Mac."), moment()))
            assertEquals(emptyList(), result.rejected)
            assertEquals("Written on the Mac.\n\nCite all.", latest(id).instructions)
            assertEquals(listOf("CREATED", "PART_UPDATED", "IMPORTED"), reasons(id))
        }

        kept { partId, _, edit -> push("parts" to listOf(part(partId, "Cite all.", moment())), "instructions" to listOf(edit)) }
        kept { partId, _, edit ->
            changedOnTheWebsite(partId, "Cite all.")
            push("instructions" to listOf(edit))
        }
        kept { partId, id, edit ->
            var changed = false
            store.refuseCommits = { item ->
                (item == "INSTRUCTION#$id" && !changed).also { if (it) { changed = true; changedOnTheWebsite(partId, "Cite all.") } }
            }
            push("instructions" to listOf(edit))
        }
    }

    @Test
    fun `an edit on the website below a part's re-render meets the Mac's by their own times, and the later one stays (UA-848)`() {
        for (macIsLater in listOf(false, true)) {
            val (partId, id) = partAndInstruction()
            val before = moment()
            val website = InstructionSnapshot("Analyst", blocks = listOf(TextBlock("From the website."), PartBlock(partId))).toJson()
            runBlocking { versioning.commitSnapshot(cid, VersionedType.INSTRUCTION, id, website, VersionReason.COMMITTED) }
            val editedAt = if (macIsLater) moment() else before
            changedOnTheWebsite(partId, "Cite all.")

            val result = push("instructions" to listOf(instruction(id, writtenWith(partId, "Written on the Mac."), editedAt)))

            assertEquals(emptyList(), result.rejected)
            assertEquals((if (macIsLater) "Written on the Mac." else "From the website.") + "\n\nCite all.", latest(id).instructions)
            assertEquals(listOf("CREATED", "COMMITTED", "PART_UPDATED") + listOfNotNull("IMPORTED".takeIf { macIsLater }), reasons(id))
        }
    }

    @Test
    fun `a part changed alone makes no version of an instruction but its re-render (UA-848)`() {
        val (partId, id) = partAndInstruction()
        val unchanged = instruction(id, writtenWith(partId, "Be brief."), moment())

        push("parts" to listOf(part(partId, "Cite all.", moment())))
        assertEquals(listOf("CREATED", "PART_UPDATED"), reasons(id))

        push("instructions" to listOf(unchanged))
        assertEquals(listOf("CREATED", "PART_UPDATED"), reasons(id))
        assertEquals("Be brief.\n\nCite all.", latest(id).instructions)
    }

    @Test
    fun `an edit made offline outlives the deletion of a part it places, whose text it keeps (UA-848)`() {
        val (partId, id) = partAndInstruction()
        val edit = instruction(id, writtenWith(partId, "Written on the Mac."), moment())
        runBlocking { partService.deletePart(cid, partId, freezeOwn = true) }
        assertEquals(listOf("CREATED", "PART_REMOVED"), reasons(id))

        assertEquals(emptyList(), push("instructions" to listOf(edit)).rejected)

        assertEquals("Written on the Mac.\n\nCite.", latest(id).instructions)
        assertTrue(latest(id).content.all { it is TextBlock })
    }

    @Test
    fun `a part whose instruction keeps being changed stays, and its deletion goes through when it is asked again (UA-848)`() {
        val (partId, id) = partAndInstruction()
        fun deleted() = push("tombstones" to listOf("""{"table":"parts","id":"$partId"}""")).rejected.map { Triple(it.table, it.id, it.code) }

        store.refuseCommits = { it == "INSTRUCTION#$id" }
        assertEquals(listOf(Triple("tombstones", partId, VersionMessage.VERSION_DRAFT_CHANGED)), deleted())
        assertEquals("Cite.", parts.latestOf(partId)?.text)

        store.refuseCommits = { false }
        assertEquals(emptyList(), deleted())
        assertNull(parts.latestOf(partId))
        assertEquals("Be brief.\n\nCite.", latest(id).instructions)
    }

    @Test
    fun `an instruction keeps a part its author can no longer see, whose box they can't change`() {
        val theirPart = "PRT-33333333-3333-4333-8333-333333333333"
        parts.seed(theirPart, other, "Style", "Be kind.")
        parts.share(theirPart, cid, ShareRole.VIEW)
        val mine = push("instructions" to listOf(instruction(macInstruction, """[{"type":"part","partId":"$theirPart","version":1}]""", at(10))))
            .instructionIds.getValue(macInstruction)
        parts.shares.remove(theirPart)
        val later = Instant.now().plusSeconds(60).toString()

        val kept = push("instructions" to listOf(instruction(mine, """[{"type":"text","text":"New line."},{"type":"part","partId":"$theirPart","version":1}]""", later)))
        assertEquals(emptyList(), kept.rejected)
        assertEquals("New line.\n\nBe kind.", latest(mine).instructions)

        assertEquals(emptyList(), kept.clamped)

        val moved = push("instructions" to listOf(instruction(mine, """[{"type":"part","partId":"$theirPart","version":null}]""", Instant.now().plusSeconds(120).toString())))
        assertEquals(emptyList(), moved.rejected)
        assertEquals(listOf(mine), moved.clamped.map { it.id })
        assertEquals(listOf<InstructionBlock>(PartBlock(theirPart, 1)), latest(mine).blocks)
    }

    @Test
    fun `the pull answers what the account keeps with roles, the parts its instructions place, and after a cursor only what changed`() = runBlocking {
        parts.seed("PRT-33333333-3333-4333-8333-333333333333", other, "Shared", "Shared text.")
        parts.share("PRT-33333333-3333-4333-8333-333333333333", cid, ShareRole.EDIT)
        parts.seed("PRT-44444444-4444-4444-8444-444444444444", other, "Library", "Public text.")
        parts.share("PRT-44444444-4444-4444-8444-444444444444", "PUBLIC")
        parts.seed("PRT-55555555-5555-4555-8555-555555555555", other, "Not placed", "Public too.")
        parts.share("PRT-55555555-5555-4555-8555-555555555555", "PUBLIC")
        val first = sync.push(cid, json("""{"instructions":[${instruction(macInstruction, """[{"type":"part","partId":"PRT-44444444-4444-4444-8444-444444444444","version":1}]""", at(10))}]}"""))
        val instructionId = first.instructionIds.getValue(macInstruction)

        val history = sync.pull(cid, null, 50)
        val pulledParts = history["parts"]!!.jsonArray.associate { it.jsonObject["id"]!!.jsonPrimitive.content to it.jsonObject }
        assertEquals(setOf("PRT-33333333-3333-4333-8333-333333333333", "PRT-44444444-4444-4444-8444-444444444444"), pulledParts.keys)
        assertEquals("EDIT", pulledParts.getValue("PRT-33333333-3333-4333-8333-333333333333")["role"]!!.jsonPrimitive.content)
        assertEquals("VIEW", pulledParts.getValue("PRT-44444444-4444-4444-8444-444444444444")["role"]!!.jsonPrimitive.content)
        val pulled = history["instructions"]!!.jsonArray.single().jsonObject
        assertEquals(Triple(instructionId, "OWNER", macInstruction), Triple(pulled["id"]!!.jsonPrimitive.content, pulled["role"]!!.jsonPrimitive.content, pulled["clientId"]!!.jsonPrimitive.content))
        assertEquals("Public text.", pulled["snapshot"]!!.jsonObject["instruction"]!!.jsonPrimitive.content)

        val quiet = sync.pull(cid, history["cursor"]!!.jsonPrimitive.content, 50)
        assertTrue(quiet["parts"]!!.jsonArray.isEmpty() && quiet["instructions"]!!.jsonArray.isEmpty())

        partService.deletePart(other, "PRT-33333333-3333-4333-8333-333333333333")
        versioning.commitSnapshot(cid, VersionedType.INSTRUCTION, instructionId,
            InstructionSnapshot("Analyst", blocks = listOf(TextBlock("Plain now."))).toJson(), com.genflowly.models.VersionReason.COMMITTED)
        val changed = sync.pull(cid, quiet["cursor"]!!.jsonPrimitive.content, 50)

        assertEquals(listOf("parts" to "PRT-33333333-3333-4333-8333-333333333333"),
            changed["tombstones"]!!.jsonArray.map { it.jsonObject["table"]!!.jsonPrimitive.content to it.jsonObject["id"]!!.jsonPrimitive.content })
        assertEquals(listOf("Plain now."), changed["instructions"]!!.jsonArray.map { it.jsonObject["snapshot"]!!.jsonObject["instruction"]!!.jsonPrimitive.content })
        assertTrue(changed["parts"]!!.jsonArray.isEmpty())
    }

    @Test
    fun `a pushed message and job name the instruction by its server id, and a user message records its use`() {
        val first = push(
            "instructions" to listOf(instruction(macInstruction, """[{"type":"text","text":"Be brief."}]""", at(5))),
            "conversations" to listOf("""{"id":"$macConversation","title":"Build","createdAt":"${at(0)}","updatedAt":"${at(6)}"}"""),
            "messages" to listOf(
                """{"id":"$macMessage","conversationId":"$macConversation","role":"user","text":"Go","previousMessageId":null,"createdAt":"${at(7)}",
                    "instructionId":"$macInstruction","instructionVersion":1}"""
            ),
            "jobs" to listOf("""{"record":{"jobId":"job_sync_1","status":"done","instructionId":"$macInstruction","instructionVersion":1}}"""),
        )
        val instructionId = first.instructionIds.getValue(macInstruction)

        val stored = runBlocking { conversations.storedMessages(macConversation) }.single()
        assertEquals(instructionId to "1", stored.instructionId to stored.instructionVersion)
        coVerify { instructionRepo.markInstructionUsageSeenIfNew(cid, macConversation, instructionId) }
        assertEquals(instructionId, runBlocking { audit.getLocalJob(cid, "job_sync_1") }!!.fields["instructionId"]?.s())
    }

    @Test
    fun `a tombstone deletes the creator's part and instruction, and the account purge takes the feed with it`() = runBlocking {
        val first = sync.push(cid, json("""{"parts":[${part(macPart, "Cite.", at(5))}],"instructions":[${instruction(macInstruction, """[{"type":"text","text":"Hi."}]""", at(5))}]}"""))
        val partId = first.partIds.getValue(macPart)

        val deleted = sync.push(cid, json("""{"tombstones":[{"table":"parts","id":"$partId"},{"table":"instructions","id":"$macInstruction"}]}"""))

        assertEquals(emptyList(), deleted.rejected)
        assertNull(parts.latestOf(partId))
        assertTrue(rows.isEmpty())
        assertTrue(feed.changes(cid, 0, Long.MAX_VALUE).rows.isNotEmpty())
        EntityVersionRepository(ddb, logger).deleteAllOf(cid)
        assertTrue(feed.changes(cid, 0, Long.MAX_VALUE).rows.isEmpty())
    }

    // ─── When an edit was made (UA-857) ───────────────────────────────────────

    private val mine = mapOf("parts" to "PRT-77777777-7777-4777-8777-777777777777", "instructions" to "INS-77777777-7777-4777-8777-777777777777")
    private val typeOf = mapOf("parts" to VersionedType.PART, "instructions" to VersionedType.INSTRUCTION)

    /** The next version of the caller's own item, as made on the web at [madeAt]. */
    private fun web(table: String, text: String, madeAt: String) {
        val id = mine.getValue(table)
        val version = if (table == "parts") {
            val next = (parts.latestOf(id)?.version ?: 0) + 1
            next.also { parts.rows[id to it] = com.genflowly.models.Part(id, cid, "Citations", text, it, createdAt = madeAt) }
        } else {
            val next = (rows.keys.filter { it.first == id }.maxOfOrNull { it.second } ?: 0) + 1
            next.also { rows[id to it] = Instruction(id, cid, "Analyst", text, version = it, createdAt = madeAt) }
        }
        val reason = if (version == 1) VersionReason.CREATED else VersionReason.COMMITTED
        store.versions += "${typeOf.getValue(table).name}#$id" to EntityVersionRepository.VersionRow(version, cid, cid, madeAt, reason.name, snapshot = "{}")
    }

    /** What a Mac pushes as edited at [madeAt], saying that its times are the cloud's unless [corrected] is false. */
    private fun edit(table: String, text: String, madeAt: String, corrected: Boolean = true, id: String = mine.getValue(table)) = runBlocking {
        val row = if (table == "parts") part(id, text, madeAt) else instruction(id, """[{"type":"text","text":"$text"}]""", madeAt)
        sync.push(cid, json("""{${if (corrected) "\"cloudTimes\":true," else ""}"$table":[$row]}"""))
    }

    /** The item's text and the time a pull shows it with. */
    private fun shown(table: String): Pair<String, Instant> = runBlocking {
        val row = sync.pull(cid, null, 50)[table]!!.jsonArray.map { it.jsonObject }.single { it["id"]!!.jsonPrimitive.content == mine.getValue(table) }
        val text = if (table == "parts") parts.latestOf(mine.getValue(table))!!.text else latest(mine.getValue(table)).instructions
        text to Instant.parse(row["updatedAt"]!!.jsonPrimitive.content)
    }

    private fun <T> orders(items: List<T>): List<List<T>> = if (items.isEmpty()) listOf(emptyList()) else items.flatMap { first -> orders(items - first).map { listOf(first) + it } }

    @Test
    fun `of two Macs' edits and one on the web the last made stays, whichever comes first (UA-857)`() {
        val who = listOf("a Mac's", "another Mac's", "the web's")
        for (table in mine.keys) for (made in orders(who)) for (came in orders(who)) {
            val at = made.withIndex().associate { (index, name) -> name to at(100L * (index + 1)) }
            // An edit on the web comes when it is made, so a Mac's that came before it was made before it.
            if (came.takeWhile { it != "the web's" }.any { at.getValue(it) > at.getValue("the web's") }) continue
            parts.rows.clear(); rows.clear(); store.versions.clear()
            web(table, "The first.", at(0))
            var before = shown(table).second
            for (name in came) {
                if (name == "the web's") { if (at.getValue(name) > before.toString()) web(table, name, at.getValue(name)) } else edit(table, name, at.getValue(name))
                val now = shown(table)
                if (now.first == name) assertTrue(now.second > before, "$table made $made came $came: every Mac takes $name") else assertEquals(before, now.second)
                before = now.second
            }
            val (text, time) = shown(table)
            assertEquals(made.last(), text, "$table made $made came $came")
            // What the Macs send again changes nothing.
            who.dropLast(1).forEach { edit(table, it, at.getValue(it)) }
            assertEquals(text to time, shown(table))
        }
    }

    @Test
    fun `an edit of a Mac that doesn't say its times are the cloud's counts from its arrival, as before (UA-857)`() {
        for (table in mine.keys) {
            web(table, "The first.", at(0))
            val before = Instant.now()
            edit(table, "An older Mac's.", at(100), corrected = false)
            assertEquals("An older Mac's.", shown(table).first)
            assertTrue(shown(table).second >= before)

            edit(table, "Made before that came.", at(200))
            assertEquals("An older Mac's.", shown(table).first)
        }
    }

    @Test
    fun `an edit from the future counts from now, and the Mac is told the time it is shown with (UA-857)`() {
        for (table in mine.keys) for (ahead in listOf(60L, 3600L)) {
            parts.rows.clear(); rows.clear(); store.versions.clear()
            web(table, "The first.", at(0))
            val clamped = edit(table, "From the future.", Instant.now().plusSeconds(ahead).toString()).clamped
            val (text, time) = shown(table)
            assertEquals("From the future.", text)
            assertTrue(time <= Instant.now().plusMillis(1))
            assertTrue(clamped.single().let { it.table == table && Instant.parse(it.updatedAt) <= time })
            Thread.sleep(5)
            edit(table, "The next.", Instant.now().toString())
            assertEquals("The next.", shown(table).first)
        }
    }

    @Test
    fun `an edit made before a part's change came wins over the last edit below it, and is shown later than that change (UA-857)`() {
        web("instructions", "The first.", at(0))
        val id = mine.getValue("instructions")
        edit("instructions", "Edited.", at(100))
        val changed = Instant.now()
        rows[id to 3] = latest(id).copy(version = 3, instructions = "Edited, its part changed.", createdAt = changed.toString(), syncUpdatedAt = null)
        store.versions += "INSTRUCTION#$id" to EntityVersionRepository.VersionRow(3, cid, "System", changed.toString(), VersionReason.PART_UPDATED.name, snapshot = "{}")

        edit("instructions", "Too old.", at(50))
        assertEquals(3, latest(id).version)
        edit("instructions", "Edited again.", at(200))
        assertEquals("Edited again.", shown("instructions").first)
        assertTrue(shown("instructions").second > changed)
    }

    @Test
    fun `the time of an edit opens nobody else's item (UA-857)`() {
        val theirs = "PRT-88888888-8888-4888-8888-888888888888"
        parts.seed(theirs, other, "Theirs", "Their text.")
        val refused = edit("parts", "Mine now.", Instant.now().toString(), id = theirs)
        assertEquals(listOf(SyncMessage.SYNC_FORBIDDEN), refused.rejected.map { it.code })
        assertEquals("Their text.", parts.latestOf(theirs)!!.text)
    }
}
