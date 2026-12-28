package com.genflowly.contract

import com.genflowly.DynamoDBConstants.ARCHIVED_AT_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_MEMORY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_NOTES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.MEMORY_ID_KEY
import com.genflowly.di.AppScope
import com.genflowly.models.AIGenerateResult
import com.genflowly.models.AIVendor
import com.genflowly.models.AgentOutputFormat
import com.genflowly.models.Conversation
import com.genflowly.models.RequestType
import com.genflowly.models.ResolvedAgent
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CustomerMemory
import com.genflowly.models.api.EditMemoryRequest
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemorySourceType
import com.genflowly.models.api.NoteData
import com.genflowly.models.api.SaveNoteRequest
import com.genflowly.providers.EncodingServerClient
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.MemoryChangeCause
import com.genflowly.repository.MemoryOpLog
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.NotesRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.StoredMemoryPreferences
import com.genflowly.service.AgentResolutionService
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.ConversationService
import com.genflowly.service.GenerationAgentExecutor
import com.genflowly.service.MemoryExtractionService
import com.genflowly.service.MemoryService
import com.genflowly.service.NotesService
import com.genflowly.service.entitlementServiceWith
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.Job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

/**
 * What a model wrote, on DynamoDB Local, when the person changed the same thing during its call (UA-845): a
 * conversation's title, a note's title and a memory are stored only while they are as the model saw them.
 */
@Tag("contract")
class ChangedWhileGeneratingContractTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("ChangedWhileGeneratingContractTest")
    private val cid = "CU-ada"
    private val scope = AppScope()
    private val sequence = BuildSyncSequenceRepository(ddb, logger)
    private val purge = PurgeRepository(ddb, logger)

    /** What the person does while the model works. */
    private var meanwhile: suspend () -> Unit = {}
    private var answer = ""
    private val agents = mockk<AgentResolutionService>().also {
        coEvery { it.resolve(any(), any()) } answers { ResolvedAgent(requestType = firstArg(), mapKey = "k", graphId = "GRP1", outputFormat = AgentOutputFormat.JSON) }
    }
    private val executor = mockk<GenerationAgentExecutor>().also {
        coEvery { it.executeWithCustomerKey(any(), any(), any(), any()) } coAnswers {
            meanwhile()
            AIGenerateResult(answer, null, null, null, null)
        }
        coEvery { it.executeWithCustomerFailoverDetailed<Any>(any(), any(), any(), any(), any(), any(), any()) } coAnswers {
            meanwhile()
            GenerationAgentExecutor.FailoverOutcome(arg<(String) -> Any>(6)(answer), AIVendor.OPENAI, "gpt-5", 1, 1, null)
        }
    }

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(CONVERSATION_TABLE, CUSTOMER_NOTES_TABLE, CUSTOMER_MEMORY_TABLE, ENTITY_VERSIONS_TABLE, CUSTOMER_PREFERENCES_TABLE)

    /** Waits for what the services left running, and for what that starts. */
    private suspend fun backgroundWorkDone() {
        val running = scope.coroutineContext[Job]!!
        while (true) running.children.toList().ifEmpty { return }.joinAll()
    }

    // ── Conversation titles ────────────────────────────────────────────────

    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence)
    private val management = ConversationManagementService(
        mockk<ConversationService> { coEvery { getConversationRole(any(), cid) } returns ShareRole.OWNER }, conversations, mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), agents, executor, mockk(relaxed = true), scope, mockk(relaxed = true), ContentFilter(emptyList()),
    )

    private suspend fun started(space: Space): String =
        Conversation(customerId = cid, client = "REACT_APP", space = space).also { conversations.createConversation(it) }.conversationId

    private suspend fun titled(id: String): String? {
        answer = "\"Baking Bread\""
        return management.launchTitleGenerationAsync(id, cid, "How do I bake bread?").await()
    }

    /** A rename as another device of the account pushes it. */
    private suspend fun rename(id: String, title: String?, space: Space) = conversations.upsertSyncedConversation(
        cid,
        ConversationRepository.SyncedConversation(
            id, title, projectId = null, lastReadAt = null, agentId = null, client = "MAC_APP",
            createdAt = Instant.now().toString(), updatedAt = Instant.now().plusMillis(5).toString(), space = space,
        ),
    )

    @Test
    fun `a conversation renamed while its title is generated keeps the name, which the caller gets too`() = runBlocking {
        for (space in Space.entries) {
            meanwhile = {}
            val untouched = started(space)
            assertEquals("Baking Bread", titled(untouched))
            assertEquals("Baking Bread", conversations.getConversationTitle(untouched, cid))

            val renamed = started(space)
            meanwhile = { assertEquals(true, rename(renamed, "Grandma's sourdough", space)) }
            assertEquals("Grandma's sourdough", titled(renamed))
            assertEquals("Grandma's sourdough", conversations.getConversationTitle(renamed, cid))

            val blank = started(space)
            meanwhile = { assertEquals(true, rename(blank, "", space)) }
            assertEquals("Baking Bread", titled(blank))
            assertEquals("Baking Bread", conversations.getConversationTitle(blank, cid))
        }
    }

    @Test
    fun `a conversation deleted while its title is generated gets none, not even its tombstone`() = runBlocking {
        for (space in Space.entries) {
            val id = started(space)
            meanwhile = {
                conversations.tombstoneBuildConversation(cid, id, Instant.now().toString())
                purge.deleteConversationRow(cid, id)
            }
            assertNull(titled(id))
            val row = conversations.getConversationRow(cid, id).orEmpty()
            assertNull(row["title"], "$space ${row.keys}")
            assertEquals(true, row.isEmpty() || ARCHIVED_AT_KEY in row)
        }
        val gone = started(Space.CHAT)
        meanwhile = { ddb.deleteItem { it.tableName(CONVERSATION_TABLE).key(mapOf(CUSTOMER_ID_KEY to s(cid), "conversationId" to s(gone))) } }
        assertNull(titled(gone))
        assertNull(conversations.updateConversationTitle(gone, cid, "Baking Bread"))
        assertNull(conversations.getConversationRow(cid, gone))
    }

    // ── Note titles ────────────────────────────────────────────────────────

    private val notes = NotesRepository(ddb, logger)
    private val encoding = mockk<EncodingServerClient>(relaxed = true)
    private val noteService = NotesService(
        encoding, mockk(relaxed = true), notes, mockk(relaxed = true) { coEvery { getAIConfigPreferences(any()) } returns null }, agents, executor,
        mockk(relaxed = true), entitlementServiceWith(), mockk(relaxed = true), scope,
    )

    private suspend fun saved(key: String, title: String = "Untitled"): String? {
        answer = "Home office"
        return noteService.saveNoteAsync(cid, SaveNoteRequest(client = "web", data = NoteData(note_key = key, note_value = "Deduct the home office.", title = title, created_at = "t"), encode = true), "token")
            .also { backgroundWorkDone() }
    }

    private suspend fun titleOf(key: String) = notes.getNote(cid, key)?.get("title")?.s()

    @Test
    fun `a note titled by its writer while a title is generated keeps theirs, and search gets that one`() = runBlocking {
        assertEquals("Home office", saved("N-plain"))
        assertEquals("Home office", titleOf("N-plain"))

        meanwhile = { notes.saveNote(cid, "N-typed", "Deduct the home office.", "Taxes 2026", "t") }
        assertEquals("Taxes 2026", saved("N-typed"))
        assertEquals("Taxes 2026", titleOf("N-typed"))
        coVerify { encoding.encodeNote(match { it.data.note_key == "N-typed" && it.data.title == "Taxes 2026" }, any()) }

        meanwhile = {}
        assertEquals("Taxes 2026", saved("N-typed"), "a client that never learned the title")
        assertEquals("Taxes 2026", titleOf("N-typed"))
    }

    @Test
    fun `a note deleted while its title is generated stays deleted, and nothing of it is embedded`() = runBlocking {
        meanwhile = { purge.deleteNoteRow(cid, "N-gone") }

        assertNull(saved("N-gone"))

        assertNull(notes.getNote(cid, "N-gone"))
        coVerify(exactly = 0) { encoding.encodeNote(any(), any()) }
    }

    // ── Memories ───────────────────────────────────────────────────────────

    private val versions = EntityVersionRepository(ddb, logger)
    private val profile = MemoryPlacement(null, MemoryKind.CORE)

    /** One account's memories, with the operation log the Macs pull from or without it. */
    private inner class Learning(withLog: Boolean) {
        val memories = MemoryRepository(ddb, logger, versions, if (withLog) MemoryOpLog(ddb, sequence, logger) else null)
        val service = MemoryService(
            memories, mockk { coEvery { getMemoryPreferences(any()) } returns StoredMemoryPreferences() }, mockk(relaxed = true), purge,
            mockk(relaxed = true), mockk(relaxed = true), scope,
        )
        val extraction = MemoryExtractionService(agents, executor, memories, service, mockk(relaxed = true), mockk(relaxed = true), scope, mockk(relaxed = true), logContent = false)

        suspend fun remembers(text: String, vararg placements: MemoryPlacement = arrayOf(profile)): CustomerMemory =
            memories.createMemory(cid, text, placements.toList(), null, MemorySourceType.USER, null, MemoryChangeCause(MemoryChangeType.ADDED_BY_YOU))

        /** The model answers [operation] about [memory] while the person does [change]. */
        suspend fun learns(memory: CustomerMemory, operation: String, change: suspend () -> Unit): CustomerMemory? {
            answer = """{"operations":[{"op":"$operation","memoryId":"${memory.memoryId}","text":"What the model wrote.","reason":"r"}]}"""
            meanwhile = change
            extraction.maybeExtractFromNoteAsync(cid, "N1", "Diet", "I stopped eating meat last month, only fish now.")
            backgroundWorkDone()
            return memories.getMemory(cid, memory.memoryId)
        }

        suspend fun edit(memory: CustomerMemory) =
            service.editMemory(cid, memory.memoryId, EditMemoryRequest("What the person wrote.", service.versionedMemory(cid, memory.memoryId).version))
    }

    @Test
    fun `a memory the person changed while the model worked keeps their text, whatever the model decided`() = runBlocking {
        for (log in listOf(true, false)) with(Learning(log)) {
            for (operation in listOf("UPDATE", "DELETE")) {
                val memory = remembers("Eats everything.")
                val after = assertNotNull(learns(memory, operation) { edit(memory) }, "$operation deleted it")
                assertEquals("What the person wrote." to 2, after.text to after.version, operation)
                assertEquals(2, memories.versionsOf(memory.memoryId).size)
            }
        }
    }

    @Test
    fun `a memory the person deleted while the model worked stays deleted`() = runBlocking {
        for (log in listOf(true, false)) with(Learning(log)) {
            for (operation in listOf("UPDATE", "DELETE")) {
                val memory = remembers("Eats everything.")
                assertNull(learns(memory, operation) { service.deleteMemory(cid, memory.memoryId) })
                assertEquals(emptyList(), memories.versionsOf(memory.memoryId))
            }
        }
    }

    @Test
    fun `a memory nobody changed meanwhile, only used in a reply, is updated or deleted as the model decided`() = runBlocking {
        for (log in listOf(true, false)) with(Learning(log)) {
            suspend fun used(memory: CustomerMemory) = ddb.updateItem {
                it.tableName(CUSTOMER_MEMORY_TABLE).key(mapOf(CUSTOMER_ID_KEY to s(cid), MEMORY_ID_KEY to s(memory.memoryId)))
                    .updateExpression("SET lastUsedAt = :now ADD hitCount :one").expressionAttributeValues(mapOf(":now" to s("t2"), ":one" to n(1)))
            }.let { }
            val updated = remembers("Eats everything.")
            assertEquals("What the model wrote." to 2, learns(updated, "UPDATE") { used(updated) }?.let { it.text to it.version })
            val deleted = remembers("Eats everything.")
            assertNull(learns(deleted, "DELETE") { used(deleted) })
        }
    }

    @Test
    fun `an old memory without versions keeps the person's text too`() = runBlocking {
        with(Learning(withLog = true)) {
            for (operation in listOf("UPDATE", "DELETE")) {
                val memory = remembers("Eats everything.")
                val key = mapOf(CUSTOMER_ID_KEY to s(cid), MEMORY_ID_KEY to s(memory.memoryId))
                ddb.updateItem { it.tableName(CUSTOMER_MEMORY_TABLE).key(key).updateExpression("REMOVE #h").expressionAttributeNames(mapOf("#h" to "history")) }
                versions.deleteItem(VersionedType.MEMORY, memory.memoryId)

                val after = assertNotNull(learns(memory, operation) { edit(memory) }, "$operation deleted it")
                assertEquals("What the person wrote.", after.text, operation)
            }
        }
    }

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()
    private fun n(value: Int): AttributeValue = AttributeValue.builder().n(value.toString()).build()
}
