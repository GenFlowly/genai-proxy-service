package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_SEQUENCE_GSI_KEY
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.di.AppScope
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.SyncMessage
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.CodingPreferenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PendingRun
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.service.AccountDeletionService
import com.genflowly.service.AgentSpecFixture
import com.genflowly.service.BuildSyncService
import com.genflowly.service.CodingPreferenceService
import com.genflowly.service.ContentDeletionService
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.ConversationService
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.spyk
import java.time.Instant
import java.util.UUID
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse

/**
 * A conversation belongs to one account, whatever rows other accounts have by its id: what a push
 * may write, what every read, turn and deletion answers each kind of outsider, and what the
 * account's own Macs, its editors and its forks keep.
 */
@Tag("contract")
class ConversationOwnerContractTest {

    private enum class Outsider { STRANGER, VIEWER, REMOVED_EDITOR, PUBLIC_READER }

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("ConversationOwnerContractTest")
    private val sequence = BuildSyncSequenceRepository(ddb, logger)
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence)
    private val shares = ShareRepository(ddb, logger)
    private val projects = ProjectRepository(ddb, logger, sequence)
    private val purge = PurgeRepository(ddb, logger)
    private val audit = CodingAuditRepository(ddb, logger, { id, askedBy -> conversations.getConversationById(id, askedBy)?.customerId })
    private val deletions = mockk<ContentDeletionService>(relaxed = true)
    private fun service(over: ConversationRepository) = ConversationService(
        over, shares, CustomerProfileRepository(ddb, logger), projects, CustomerBlockRepository(ddb, logger), ContentFilter(emptyList())
    )
    private val service = service(conversations)
    private val management = ConversationManagementService(
        service, conversations, shares, projects, mockk(relaxed = true), mockk(relaxed = true), mockk(), mockk(), deletions, mockk(), mockk(relaxed = true),
        ContentFilter(emptyList()),
    )
    private val fixture = AgentSpecFixture()
    private val sync = BuildSyncService(
        conversations, projects, mockk(), management, fixture.graphRepo, fixture.graphService, fixture.specService, sequence, audit,
    )
    private val ada = "CU-ada"

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE,
        CUSTOMER_PREFERENCES_TABLE, CONTEXT_SNAPSHOTS_TABLE, CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE,
    )

    private fun s(value: String): AttributeValue = AttributeValue.fromS(value)
    private fun rows(table: String, id: String) = ddb.scan { it.tableName(table).consistentRead(true) }.items().filter { it["conversationId"]?.s() == id }
    private fun texts(id: String) = rows(MESSAGE_TABLE, id).mapNotNull { it["text"]?.s() }.toSet()
    private fun owners(id: String) = rows(CONVERSATION_TABLE, id).mapNotNull { it["customerId"]?.s() }.toSet()

    private fun message(id: String, author: String, role: String, text: String) = Message(
        messageId = UUID.randomUUID().toString(), conversationId = id, text = text, client = "REACT_APP", role = role, customerId = author,
        systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.CLAUDE, "claude-haiku")), previousMessageId = "",
    )

    /** Ada's conversation in [space] with a question and its answer, reachable by [who] as each kind of outsider is. */
    private suspend fun adasChat(space: Space, who: Outsider): String {
        val id = UUID.randomUUID().toString()
        conversations.createConversation(Conversation(conversationId = id, customerId = ada, client = "REACT_APP", space = space))
        conversations.updateConversationTitle(id, ada, ADAS_TITLE)
        val question = message(id, ada, "user", ADAS_QUESTION)
        conversations.createMessage(question)
        conversations.createMessage(message(id, ada, "assistant", ADAS_ANSWER).copy(previousMessageId = question.messageId, sequence = 1))
        when (who) {
            Outsider.STRANGER -> Unit
            Outsider.VIEWER -> shares.shareConversationWithCustomer(id, who.name, ada, ShareRole.VIEW)
            Outsider.REMOVED_EDITOR -> {
                shares.shareConversationWithCustomer(id, who.name, ada, ShareRole.EDIT)
                conversations.createMessage(message(id, who.name, "user", "while an editor"))
                shares.unshareConversationWithCustomer(id, who.name)
            }
            Outsider.PUBLIC_READER -> shares.shareConversationWithCustomer(id, PUBLIC, ada, ShareRole.VIEW)
        }
        return id
    }

    /** [who]'s own row by the id of Ada's conversation, older than hers by its own word. */
    private suspend fun ownRow(id: String, who: String, space: Space, message: Boolean = true) {
        val longAgo = "2020-01-01T00:00:00Z"
        ddb.putItem { put ->
            put.tableName(CONVERSATION_TABLE).item(
                mapOf(
                    "customerId" to s(who), "conversationId" to s(id), "client" to s("MAC_APP"), "title" to s("Theirs"),
                    "createdAt" to s(longAgo), "updatedAt" to s(Instant.now().toString()), "syncUpdatedAt" to s(longAgo),
                ) + if (space == Space.BUILD) mapOf("space" to s("build"), "buildCustomerId" to s(who), "syncSeq" to AttributeValue.fromN("1")) else emptyMap()
            )
        }
        if (message) conversations.createMessage(message(id, who, "user", THEIR_TEXT).copy(createdAt = longAgo), preserveCreatedAt = true)
    }

    private fun push(id: String, space: Space, messageId: String = UUID.randomUUID().toString()): JsonObject {
        val now = Instant.now()
        return Json.parseToJsonElement(
            """{"conversations":[{"id":"$id","title":"Mine","space":"${space.wire}","createdAt":"2020-01-01T00:00:00Z","updatedAt":"$now"}],
                "pins":[{"id":"$id","space":"${space.wire}","pinnedAt":"$now","updatedAt":"$now"}],
                "messages":[{"id":"$messageId","conversationId":"$id","role":"user","text":"$THEIR_TEXT","createdAt":"$now"}],
                "jobs":[{"record":{"jobId":"job_$messageId","conversationId":"$id","prompt":"$THEIR_TEXT","status":"finished"},"diffChunks":["+ diff"]}]}"""
        ) as JsonObject
    }

    /** Everything [who]'s Mac gets when it pulls from the start. */
    private suspend fun pulled(who: String): Map<String, List<String>> {
        val got = listOf("conversations", "messages", "pins", "tombstones").associateWith { mutableListOf<String>() }
        var cursor: String? = null
        do {
            val page = sync.pull(who, cursor, 100, spaces = Space.entries.toSet())
            for ((table, rows) in got) page.getValue(table).jsonArray.mapTo(rows) { it.toString() }
            cursor = page.getValue("cursor").jsonPrimitive.content
        } while (page.getValue("hasMore").jsonPrimitive.boolean)
        return got
    }

    private suspend fun code(block: suspend () -> Any?): String = try {
        block()
        "taken"
    } catch (e: Exception) {
        (e as? HasServerMessage)?.serverMessage?.name ?: throw e
    }

    private suspend fun forEachOutsider(block: suspend (Space, Outsider) -> Unit) {
        for (space in Space.entries) for (who in Outsider.entries) block(space, who)
    }

    @Test
    fun `a push takes only conversations of the account itself`() = runBlocking<Unit> {
        forEachOutsider { space, who ->
            val id = adasChat(space, who)
            val before = rows(CONVERSATION_TABLE, id) to rows(MESSAGE_TABLE, id).toSet()

            val answer = sync.push(who.name, push(id, space))
            assertEquals(
                listOf("conversations", "pins", "messages", "jobs"), answer.rejected.map { it.table }, "$space $who"
            )
            // What an id the server has no conversation by answers for its pins and messages.
            assertEquals(setOf<Any>(SyncMessage.SYNC_UNKNOWN_CONVERSATION), answer.rejected.map { it.code }.toSet())
            assertTrue(answer.rejected.all { it.params.isEmpty() })

            sync.push(who.name, Json.parseToJsonElement("""{"tombstones":[{"table":"conversations","id":"$id","deletedAt":"${Instant.now()}"}]}""") as JsonObject)
            assertEquals(before, rows(CONVERSATION_TABLE, id) to rows(MESSAGE_TABLE, id).toSet(), "$space $who")
            assertTrue(rows(CODING_JOBS_TABLE, id).isEmpty())
            assertEquals(0, pulled(who.name).getValue("conversations").size)
        }
        coVerify(exactly = 0) { deletions.requestConversationDeletion(any(), any(), any()) }
    }

    @Test
    fun `an account's own row by the id of another's conversation gives it nothing of it`() = runBlocking<Unit> {
        forEachOutsider { space, who ->
            val id = adasChat(space, who)
            ownRow(id, who.name, space)
            val reads = who == Outsider.VIEWER || who == Outsider.PUBLIC_READER
            val at = "$space $who"

            assertEquals(ada, conversations.getConversationById(id, ada)?.customerId, at)
            for ((table, rows) in pulled(who.name)) assertTrue(rows.isEmpty(), "$at $table: $rows")
            val listed = conversations.getConversationsByCustomerPaginated(who.name, 10, null, space = space).conversations.single()
            assertEquals("Theirs" to null, listed.title to listed.vendors, at)
            assertEquals(if (reads) ShareRole.VIEW else null, service.getConversationRole(id, who.name), at)
            if (!reads) assertEquals("CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED", code { service.getConversationHistory(id, who.name) }, at)
            if (!reads) assertEquals("CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED", code { service.pendingRunIdsIfAccessible(id, who.name) }, at)
            if (!reads) assertEquals("CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED", code { management.forkConversation(id, "any", who.name) }, at)

            for (toStoredPrompt in listOf(false, true)) {
                assertEquals("CONVERSATION_WRITE_FORBIDDEN", code { service.mayEngineRunTurn(id, who.name, toStoredPrompt) }, at)
            }
            assertEquals("CONVERSATION_WRITE_FORBIDDEN", code { service.resolveWritableConversationId(who.name, "REACT_APP", id, space = space) }, at)
            assertEquals("CONVERSATION_RENAME_FORBIDDEN", code { management.updateConversationTitle(id, who.name, "Theirs now") }, at)
            assertEquals("CONVERSATION_PIN_FORBIDDEN", code { management.pinConversation(id, who.name) }, at)

            val before = texts(id)
            assertEquals(listOf("conversations", "pins", "messages", "jobs"), sync.push(who.name, push(id, space)).rejected.map { it.table }, at)
            assertEquals(before, texts(id), at)

            code { management.deleteConversation(id, who.name) }
            assertEquals(before, texts(id), at)
            assertEquals(ADAS_TITLE, service.getConversationTitle(id, ada), at)
            val opened = service.getConversationHistory(id, ada).toString()
            assertTrue(ADAS_QUESTION in opened && ADAS_ANSWER in opened, at)
        }
        coVerify(exactly = 0) { deletions.requestConversationDeletion(any(), any(), any()) }
    }

    @Test
    fun `a page, an outline and a fork go by the row of the account the conversation belongs to`() = runBlocking<Unit> {
        forEachOutsider { space, who ->
            val id = adasChat(space, who)
            val last = service.addMessageInConversation(message(id, ada, "user", ADAS_LAST_QUESTION))
            ownRow(id, who.name, space, message = false)
            ddb.updateItem {
                it.tableName(CONVERSATION_TABLE).key(mapOf("customerId" to s(who.name), "conversationId" to s(id)))
                    .updateExpression("SET pinnedAt = :p, projectId = :p").expressionAttributeValues(mapOf(":p" to s("2020-01-01T00:00:00Z")))
            }
            val at = "$space $who"
            val cursor = assertNotNull(service.getConversationPage(id, ada, limit = 1).older, at).cursor
            val ways = mapOf<String, suspend () -> Any?>(
                "a page" to { service.getConversationPage(id, who.name) },
                "the page before" to { service.getConversationPage(id, who.name, cursor = cursor) },
                "the outline" to { service.getConversationOutline(id, who.name) },
                "a fork" to { management.forkConversation(id, last, who.name) },
            )
            if (who == Outsider.STRANGER || who == Outsider.REMOVED_EDITOR) {
                for ((way, read) in ways) assertEquals("CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED", code(read), "$way: $at")
                return@forEachOutsider
            }
            for ((page, text) in listOf(service.getConversationPage(id, who.name, limit = 1) to ADAS_LAST_QUESTION, service.getConversationPage(id, who.name, cursor = cursor) to ADAS_QUESTION)) {
                assertEquals(ADAS_TITLE to ShareRole.VIEW, page.title to page.role, at)
                assertEquals(listOf(text), page.promptAndResponseList.map { it.prompt.prompt }, at)
                assertFalse(ada in page.toString(), at)
            }
            assertEquals(listOf(ADAS_QUESTION, ADAS_LAST_QUESTION), service.getConversationOutline(id, who.name).turns.map { it.preview }, at)
            val fork = management.forkConversation(id, last, who.name)
            assertEquals(listOf("Forked $ADAS_TITLE", null, null), listOf(fork.title, fork.pinnedAt, fork.projectId), at)
            assertEquals(texts(id), texts(fork.conversationId), at)
        }
    }

    @Test
    fun `what an editor with a row of their own adds is new to everyone, before the index lists it`() = runBlocking<Unit> {
        val eve = "CU-eve"
        for (space in Space.entries) {
            val id = adasChat(space, Outsider.STRANGER)
            val listed = rows(MESSAGE_TABLE, id).map { it.getValue("messageId").s() }
            shares.shareConversationWithCustomer(id, eve, ada, ShareRole.EDIT)
            ownRow(id, eve, space, message = false)
            val hers = conversations.getConversationRow(eve, id)
            val behind = spyk(ddb) {
                every { query(any<QueryRequest>()) } answers {
                    val page = ddb.query(firstArg<QueryRequest>())
                    if (firstArg<QueryRequest>().indexName() != MESSAGE_SEQUENCE_GSI_KEY) page
                    else page.toBuilder().items(page.items().filter { it.getValue("messageId").s() in listed }).build()
                }
            }
            val lagging = service(ConversationRepository(behind, logger, mockk(relaxed = true), sequence, ConversationReads(ConversationLimits(messages = 3))))
            assertTrue(lagging.mayEngineRunTurn(id, eve, toStoredPrompt = false), "$space")

            val added = lagging.addMessageInConversation(message(id, eve, "user", "the editor's turn"))
            assertEquals(hers, conversations.getConversationRow(eve, id), "$space")
            for (who in listOf(ada, eve)) {
                assertEquals(added, lagging.getLatestMessageId(id, who), "$space $who")
                assertEquals("the editor's turn", lagging.getConversationPage(id, who, limit = 1).promptAndResponseList.single().prompt.prompt, "$space $who")
                assertEquals("CONVERSATION_FULL", code { lagging.mayEngineRunTurn(id, who, toStoredPrompt = false) }, "$space $who")
                assertEquals("CONVERSATION_FULL", code { lagging.resolveWritableConversationId(who, "REACT_APP", id, space = space) }, "$space $who")
            }
        }
    }

    @Test
    fun `deleting an account leaves another's conversation as it is`() = runBlocking<Unit> {
        val partial = mockk<PurgeRepository>(relaxed = true) {
            coEvery { ownedConversationIds(any()) } coAnswers { purge.ownedConversationIds(firstArg()) }
            coEvery { deleteConversation(any(), any()) } coAnswers { purge.deleteConversation(firstArg(), secondArg()) }
            coEvery { deleteConversationRows(any(), any()) } coAnswers { purge.deleteConversationRows(firstArg(), secondArg()) }
        }
        val accounts = AccountDeletionService(
            mockk(relaxed = true), mockk(relaxed = true), partial, conversations, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
            mockk(relaxed = true), mockk(relaxed = true), AppScope(), codingAudit = audit,
        )
        suspend fun deleted(customerId: String) {
            val job = PurgeJob(PurgeJobType.ACCOUNT, customerId, requestedAt = Instant.now(), stage = AccountDeletionService.STAGE_DISCONNECTED)
            runCatching { accounts.run(job) }
        }
        for (space in Space.entries) {
            val who = Outsider.VIEWER
            val id = adasChat(space, who)
            ownRow(id, who.name, space)
            audit.putLocalJob(ada, Json.parseToJsonElement("""{"jobId":"job_ada_${space.wire}","conversationId":"$id"}""") as JsonObject)
            val before = texts(id)

            deleted(who.name)
            assertEquals(setOf(ada), owners(id))
            assertEquals(before, texts(id))
            assertEquals(1, rows(SHARED_CONVERSATIONS_TABLE, id).size)
            assertNotNull(audit.getLocalJob(ada, "job_ada_${space.wire}"))

            ownRow(id, who.name, space, message = false)
            deleted(ada)
            assertEquals(setOf(who.name), owners(id))
            assertTrue(texts(id).isEmpty())
        }
    }

    @Test
    fun `whose a conversation is follows what no client can choose`() = runBlocking<Unit> {
        val eve = "CU-eve"
        val chat = adasChat(Space.CHAT, Outsider.STRANGER)
        assertTrue(conversations.isAnotherAccounts(eve, chat))
        assertFalse(conversations.isAnotherAccounts(ada, chat))
        ownRow(chat, eve, Space.CHAT)
        assertEquals(ada, conversations.getConversationById(chat, ada)?.customerId)

        // A fork may hold no message of its account at all: its parent is on its row.
        val fork = Conversation(customerId = ada, client = "REACT_APP")
        conversations.createForkedConversation(fork, "Forked", null, parentConversationId = chat, newest = emptyList())
        conversations.createMessage(message(fork.conversationId, "CU-someone", "user", "copied"))
        ownRow(fork.conversationId, eve, Space.CHAT)
        assertEquals(ada, conversations.getConversationById(fork.conversationId, ada)?.customerId)

        // Two rows and no message: nobody's, so neither may add to it.
        val empty = Conversation(customerId = ada, client = "REACT_APP")
        conversations.createConversation(empty)
        ownRow(empty.conversationId, eve, Space.CHAT, message = false)
        assertNull(conversations.getConversationById(empty.conversationId, ada))
        assertTrue(conversations.isAnotherAccounts(eve, empty.conversationId))

        assertFalse(conversations.isAnotherAccounts(eve, UUID.randomUUID().toString()))
    }

    @Test
    fun `whose a conversation is doesn't wait for the index`() = runBlocking<Unit> {
        val behind = mockk<DynamoDbClient> {
            every { query(any<QueryRequest>()) } answers {
                if (firstArg<QueryRequest>().indexName() == null) ddb.query(firstArg<QueryRequest>()) else QueryResponse.builder().items(emptyList()).build()
            }
            every { getItem(any<GetItemRequest>()) } answers { ddb.getItem(firstArg<GetItemRequest>()) }
        }
        val unlisted = ConversationRepository(behind, logger, mockk(relaxed = true), sequence)
        val chat = adasChat(Space.CHAT, Outsider.STRANGER)
        assertTrue(unlisted.isAnotherAccounts("CU-eve", chat))
        assertFalse(unlisted.isAnotherAccounts(ada, chat))
        assertFalse(unlisted.isAnotherAccounts("CU-eve", UUID.randomUUID().toString()))
    }

    /** Makes every message of [id] look [minutes] older than it is, in the order they were received. */
    private fun age(id: String, minutes: Long) {
        for (row in rows(MESSAGE_TABLE, id)) ddb.updateItem {
            it.tableName(MESSAGE_TABLE).key(row.filterKeys { key -> key == "conversationId" || key == "messageId" }).updateExpression("SET updatedAt = :at")
                .expressionAttributeValues(mapOf(":at" to s(Instant.parse(row.getValue("updatedAt").s()).minusSeconds(60 * minutes).toString())))
        }
    }

    @Test
    fun `whose a conversation with two rows is takes one read of it for many openings, on the share of everyone with a link`() = runBlocking<Unit> {
        val id = adasChat(Space.CHAT, Outsider.PUBLIC_READER)
        repeat(40) { conversations.createMessage(message(id, ada, "user", "more of it")) }
        ownRow(id, "CU-eve", Space.CHAT)
        age(id, minutes = 5)
        val reads = ConversationReads(ConversationLimits(wait = 20.milliseconds))
        val held = mutableListOf<Long>()
        var rowsRead = 0
        val counting = spyk(ddb) {
            every { query(any<QueryRequest>()) } answers {
                val asked = firstArg<QueryRequest>()
                ddb.query(asked).also { if (asked.tableName() == MESSAGE_TABLE && asked.indexName() == null) { rowsRead += it.scannedCount(); held += reads.inUse } }
            }
        }
        // Each remembers for itself.
        fun instance() = service(ConversationRepository(counting, logger, mockk(relaxed = true), sequence, reads))
        var opened = instance()
        val gotAll = CompletableDeferred<Unit>()
        val done = CompletableDeferred<Unit>()
        val crowd = launch { reads.leased(PUBLIC) { reads.current()!!.hold(reads.limits.clientBudgetBytes); gotAll.complete(Unit); done.await() } }
        gotAll.await()
        val saved = opened.addMessageInConversation(message(id, ada, "assistant", "a reply").copy(previousMessageId = "asked"))
        assertEquals(43, rowsRead, "a message is saved on its author's share")
        assertTrue(rows(MESSAGE_TABLE, id).any { it.getValue("messageId").s() == saved })
        rowsRead = 0
        assertEquals("SERVER_BUSY", code { instance().getConversationPage(id, PUBLIC, limit = 1) })
        assertEquals(0, rowsRead)
        shares.shareConversationWithCustomer(id, "CU-editor", ada, ShareRole.EDIT)
        for (who in listOf(ada, "CU-editor")) {
            assertEquals(id, instance().resolveWritableConversationId(who, "REACT_APP", id, prompt = "one more"), who)
            assertTrue(instance().mayEngineRunTurn(id, who, toStoredPrompt = false), who)
        }
        for (reader in listOf(ada, "CU-editor", "CU-anyone")) assertEquals(ADAS_TITLE, instance().getConversationPage(id, reader, limit = 1).title, reader)
        // Its owner isn't remembered yet, so the last question of whose it is takes a read as well.
        val young = adasChat(Space.CHAT, Outsider.STRANGER)
        ownRow(young, "CU-eve", Space.CHAT)
        assertEquals("CONVERSATION_WRITE_FORBIDDEN", code { instance().mayEngineRunTurn(young, "CU-eve", toStoredPrompt = false) })
        done.complete(Unit)
        crowd.join()

        rowsRead = 0
        opened = instance()
        repeat(5) { assertEquals(ADAS_TITLE, opened.getConversationPage(id, PUBLIC, limit = 1).title) }
        assertEquals(ShareRole.OWNER, opened.getConversationRole(id, ada))
        assertEquals(44, rowsRead)
        assertTrue(held.all { it >= ConversationReads.PAGE_HEAP_BYTES }, "$held")
        assertEquals(0L, reads.inUse)
    }

    @Test
    fun `whatever someone signed in does with a conversation of two rows goes on while the readers without an account have their share in use`() = runBlocking<Unit> {
        val id = adasChat(Space.CHAT, Outsider.PUBLIC_READER)
        ownRow(id, "CU-eve", Space.CHAT)
        val answer = rows(MESSAGE_TABLE, id).single { it.getValue("role").s() == "assistant" }.getValue("messageId").s()
        conversations.addPendingRun(ada, id, PendingRun("the-reply", "RUN-1", "CLAUDE", "claude-haiku", author = ada))
        val reads = ConversationReads(ConversationLimits(wait = 20.milliseconds))
        // Each asks for itself whose the conversation is: none has been told before.
        fun rows() = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence, reads)
        fun manages() = rows().let {
            ConversationManagementService(
                service(it), it, shares, projects, mockk(relaxed = true), mockk(relaxed = true), mockk(), mockk(), deletions, mockk(), mockk(relaxed = true),
                ContentFilter(emptyList()),
            )
        }
        val preferences = mockk<CodingPreferenceRepository>(relaxed = true) { coEvery { get(any(), any(), any()) } returns null }
        val whatAdaDoes = buildMap<String, suspend () -> Any?> {
            put("answers an approval") { service(rows()).pendingRunIdsIfCanAnswer(id, ada).runIds }
            put("watches its run") { service(rows()).pendingRunIdsIfAccessible(id, ada).runIds }
            put("has a role") { service(rows()).getConversationRole(id, ada) }
            put("opens the activity of a reply") { service(rows()).messageIfAuthor(id, answer, ada)?.messageId }
            put("opens what was learned from it") { service(rows()).requireContentReadable(id, ada, withholdBuildContent = true) }
            put("changes the title") { manages().updateConversationTitle(id, ada, "Another") }
            put("pins it") { manages().pinConversation(id, ada) }
            put("lists who has it") { manages().getSharedUsersForConversation(id, ada) }
            put("sets what a coding agent may do") { rows().let { CodingPreferenceService(preferences, service(it), it, projects, mockk()).save(ada, "chat", id, "read").level } }
            put("stores a message as someone who has no row of it") {
                shares.shareConversationWithCustomer(id, "CU-editor", ada, ShareRole.EDIT)
                rows().createMessage(message(id, "CU-editor", "user", "from the editor"))
            }
        }
        val full = CompletableDeferred<Unit>()
        val done = CompletableDeferred<Unit>()
        val crowd = launch { reads.leased(PUBLIC) { reads.current()!!.hold(reads.limits.clientBudgetBytes); full.complete(Unit); done.await() } }
        full.await()
        try {
            assertEquals("SERVER_BUSY", code { service(rows()).getConversationRole(id, PUBLIC) })
            for ((what, does) in whatAdaDoes) assertEquals("taken", code(does), what)
            assertEquals(setOf("RUN-1"), whatAdaDoes.getValue("answers an approval")())
            assertEquals(answer, whatAdaDoes.getValue("opens the activity of a reply")())
            assertTrue("from the editor" in texts(id))
        } finally {
            done.complete(Unit)
            crowd.join()
        }
        assertEquals(0L, reads.inUse)
    }

    @Test
    fun `whose a conversation is isn't remembered while its first message may still be on its way`() = runBlocking<Unit> {
        val eve = "CU-eve"
        val id = UUID.randomUUID().toString()
        conversations.createConversation(Conversation(conversationId = id, customerId = ada, client = "REACT_APP"))
        ownRow(id, eve, Space.CHAT)
        assertEquals(eve, conversations.getConversationById(id, ada)?.customerId)

        // Ada's was sent before Eve's, and is stored after it.
        val hers = message(id, ada, "user", ADAS_QUESTION)
        conversations.createMessage(hers)
        ddb.updateItem {
            it.tableName(MESSAGE_TABLE).key(mapOf("conversationId" to s(id), "messageId" to s(hers.messageId))).updateExpression("SET updatedAt = :at")
                .expressionAttributeValues(mapOf(":at" to s(Instant.now().minusSeconds(20).toString())))
        }
        assertEquals(ada, conversations.getConversationById(id, ada)?.customerId)
        assertTrue(conversations.isAnotherAccounts(eve, id))
    }

    @Test
    fun `whose a conversation is isn't remembered while one of its accounts deletes it`() = runBlocking<Unit> {
        val eve = "CU-eve"
        val id = adasChat(Space.CHAT, Outsider.STRANGER)
        val adas = rows(MESSAGE_TABLE, id).map { it.getValue("messageId").s() }
        ownRow(id, eve, Space.CHAT)
        conversations.createMessage(message(id, ada, "user", ADAS_LAST_QUESTION))
        age(id, minutes = 5)
        ddb.updateItem {
            it.tableName(CONVERSATION_TABLE).key(mapOf("customerId" to s(ada), "conversationId" to s(id))).updateExpression("SET archivedAt = :at")
                .expressionAttributeValues(mapOf(":at" to s(Instant.now().toString())))
        }
        suspend fun delete(ids: List<String>) = ids.forEach { conversations.deleteMessage(id, it) }
        delete(adas)
        assertEquals(eve, conversations.getConversationById(id, ada)?.customerId)
        delete(rows(MESSAGE_TABLE, id).filter { it.getValue("customerId").s() == eve }.map { it.getValue("messageId").s() })
        assertEquals(ada, conversations.getConversationById(id, ada)?.customerId)
    }

    @Test
    fun `an account's own conversations, its forks and its editors work as before`() = runBlocking<Unit> {
        val eve = "CU-eve"
        for (space in Space.entries) {
            val own = UUID.randomUUID().toString()
            val first = UUID.randomUUID().toString()
            assertEquals(emptyList(), sync.push(ada, push(own, space, first)).rejected, "$space")
            // The same again, as after an answer the Mac never got, and a later message.
            assertEquals(emptyList(), sync.push(ada, push(own, space, first)).rejected)
            assertEquals(emptyList(), sync.push(ada, push(own, space)).rejected)
            assertEquals(2, rows(MESSAGE_TABLE, own).size)
            assertEquals(1, pulled(ada).getValue("conversations").count { own in it })

            // Another account of the same Mac pushes its own.
            val hers = UUID.randomUUID().toString()
            assertEquals(emptyList(), sync.push(eve, push(hers, space)).rejected)

            shares.shareConversationWithCustomer(own, eve, ada, ShareRole.EDIT)
            assertTrue(service.mayEngineRunTurn(own, eve, toStoredPrompt = false))
            assertEquals(own, service.resolveWritableConversationId(eve, "REACT_APP", own, space = space))
            service.addMessageInConversation(
                message(own, eve, "user", "the editor's turn").copy(
                    activityJson = """[{"type":"step.end","kind":"coding","job":"job_eves"}]""", errorJson = """{"error":"Ended","params":{"job":"job_eves"}}""",
                )
            )
            val editorsTurn = pulled(ada).getValue("messages").single { own in it && "the editor's turn" in it }
            assertTrue("step.end" in editorsTurn && "Ended" in editorsTurn)
            assertFalse("job_eves" in editorsTurn)

            val fork = Conversation(customerId = eve, client = "REACT_APP", space = space)
            conversations.createForkedConversation(fork, "Forked", null, parentConversationId = own, newest = emptyList())
            conversations.createMessage(message(fork.conversationId, ada, "user", "copied from Ada"))
            assertEquals(emptyList(), sync.push(eve, push(fork.conversationId, space)).rejected)
            assertTrue("copied from Ada" in pulled(eve).getValue("messages").toString())
        }
        // A turn in a conversation the index doesn't list yet is left to whoever keeps its row.
        assertTrue(service.mayEngineRunTurn(UUID.randomUUID().toString(), ada, toStoredPrompt = false))
    }

    @Test
    fun `a push writes only the account's own coding jobs`() = runBlocking<Unit> {
        val eve = "CU-eve"
        fun push(diff: String, events: String = "") = Json.parseToJsonElement(
            """{"jobs":[{"record":{"jobId":"job_1","prompt":"Fix it","status":"finished"},"events":[$events],"diffChunks":["$diff"]}]}"""
        ) as JsonObject
        assertEquals(emptyList(), sync.push(ada, push("+ Ada's", """{"seq":1,"text":"Ada's"}""")).rejected)
        assertEquals(emptyList(), sync.push(eve, push("+ Eve's", """{"seq":1,"text":"Eve's"},{"seq":2,"text":"Eve's"}""")).rejected)

        // The same again, with an event more: the account's own job goes on.
        assertEquals(emptyList(), sync.push(ada, push("+ Ada's", """{"seq":1,"text":"Ada's"},{"seq":2,"text":"Ada's"}""")).rejected)
        for ((who, whose) in listOf(ada to "Ada's", eve to "Eve's")) {
            val record = assertNotNull(audit.getJob(who, "job_1"))
            assertEquals("+ $whose", audit.diff(record))
            assertEquals(listOf(whose, whose), audit.events(record).events.map { Json.parseToJsonElement(it).jsonObject.getValue("text").jsonPrimitive.content })
        }
    }

    private companion object {
        const val ADAS_TITLE = "Ada's title"
        const val ADAS_QUESTION = "Ada's question"
        const val ADAS_ANSWER = "Ada's answer"
        const val ADAS_LAST_QUESTION = "Ada's last question"
        const val THEIR_TEXT = "from the other account"
        const val PUBLIC = "PUBLIC"
    }
}
