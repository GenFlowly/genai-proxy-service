package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CONTENT_REPORTS_TABLE
import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.PURGE_JOBS_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.config.ConversationReads
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.DynamoDbRetries
import com.genflowly.repository.LocalEventsResult
import com.genflowly.repository.PendingRun
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.TouchResult
import com.genflowly.repository.UsageRollupRepository
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationAccessDeniedException
import com.genflowly.service.ContentDeletionService
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.ConversationService
import com.genflowly.service.orchestratorOver
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.CancellationReason
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/**
 * A deleted conversation stores nothing any more (UA-842), on DynamoDB Local: the row a deletion
 * leaves behind refuses every message, whoever writes it and however late, and a deletion asked
 * for again runs again.
 */
@Tag("contract")
class DeletedConversationContractTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("DeletedConversationContractTest")
    private val ada = "CU-ada"
    private val editor = "CU-editor"
    private val stranger = "CU-stranger"

    private val syncSequence = BuildSyncSequenceRepository(ddb, logger)
    private val reads = ConversationReads()
    private val usage = mockk<UsageRollupRepository>(relaxed = true)
    private val conversations = ConversationRepository(ddb, logger, usage, syncSequence, reads)
    private val shares = ShareRepository(ddb, logger)
    private val projects = ProjectRepository(ddb, logger, syncSequence)
    private val purge = PurgeRepository(ddb, logger)
    private val jobs = PurgeJobRepository(ddb)
    private val audit = auditOver(ddb)
    private val service = ConversationService(
        conversations, shares, CustomerProfileRepository(ddb, logger), projects, CustomerBlockRepository(ddb, logger), ContentFilter(emptyList())
    )
    private val management = ConversationManagementService(
        service, conversations, shares, projects, mockk(relaxed = true), mockk(), mockk(), mockk(), mockk(), mockk(), mockk(relaxed = true),
        ContentFilter(emptyList()), reads = reads,
    )

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE,
        CUSTOMER_PREFERENCES_TABLE, PURGE_JOBS_TABLE, CONTEXT_SNAPSHOTS_TABLE, CONTENT_REPORTS_TABLE, CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE,
    )

    private fun auditOver(client: DynamoDbClient) =
        CodingAuditRepository(client, logger, { id, askedBy -> conversations.getConversationById(id, askedBy)?.customerId })

    private fun s(value: String): AttributeValue = AttributeValue.fromS(value)

    private fun messagesOf(conversationId: String): List<Map<String, AttributeValue>> = ddb.query {
        it.tableName(MESSAGE_TABLE).consistentRead(true).keyConditionExpression("conversationId = :c").expressionAttributeValues(mapOf(":c" to s(conversationId)))
    }.items()

    private fun row(conversationId: String, owner: String = ada): Map<String, AttributeValue> = ddb.getItem {
        it.tableName(CONVERSATION_TABLE).consistentRead(true).key(mapOf("customerId" to s(owner), "conversationId" to s(conversationId)))
    }.item()

    private fun message(conversationId: String, author: String = ada, role: String = "assistant", id: String = "m-$role-$author") = Message(
        messageId = id, conversationId = conversationId, text = "text of $id", client = "REACT_APP", role = role, customerId = author,
        systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "model")), previousMessageId = ""
    )

    private suspend fun conversation(id: String, space: Space = Space.CHAT) =
        conversations.createConversation(Conversation(conversationId = id, customerId = ada, client = "REACT_APP", space = space))

    /** What a deletion does to the store, with the row it leaves. */
    private suspend fun delete(id: String) {
        conversations.tombstoneBuildConversation(ada, id, Instant.now().toString())
        purge.deleteConversationRow(ada, id)
        purge.deleteMessages(id)
    }

    private suspend fun assertRefused(block: suspend () -> Unit) {
        val refusal = assertFailsWith<ConversationRefusedException> { block() }
        assertEquals("CONVERSATION_DELETED", refusal.serverMessage.name)
        assertEquals(403, refusal.status.value)
    }

    @Test
    fun `the store takes a message only while the conversation is live`() = runBlocking<Unit> {
        for (space in Space.entries) {
            val id = "chat-$space"
            assertRefused { conversations.createMessage(message(id)) }

            conversation(id, space)
            conversations.createMessage(message(id))
            assertEquals(1, messagesOf(id).size, "a new conversation's first message")

            delete(id)
            for (late in listOf(message(id), message(id, role = "user"), message(id, author = editor))) {
                assertRefused { conversations.createMessage(late) }
            }
            assertEquals(emptyList(), messagesOf(id))
        }
        coVerify(exactly = 10) { usage.incrementLlmUsage(any()) }
    }

    @Test
    fun `a message is stored under its conversation's owner, and under nobody else`() = runBlocking<Unit> {
        conversation("shared")
        shares.shareConversationWithCustomer("shared", editor, ada, ShareRole.EDIT)
        conversations.createMessage(message("shared", author = editor))
        assertEquals(listOf(editor), messagesOf("shared").map { it.getValue("customerId").s() })

        assertRefused { conversations.createMessage(message("shared", id = "x"), owner = stranger) }
        conversations.createMessage(message("shared", author = stranger, id = "copy"), preserveCreatedAt = true, owner = ada)
        assertEquals(setOf("m-assistant-$editor", "copy"), messagesOf("shared").map { it.getValue("messageId").s() }.toSet())
    }

    @Test
    fun `what the deletion left of the row stays as it is`() = runBlocking<Unit> {
        for (space in Space.entries) {
            val id = "chat-$space"
            conversation(id, space)
            delete(id)
            val left = row(id)

            assertEquals(TouchResult.NO_ROW, conversations.touchConversation(ada, id, setOf("OPENAI")))
            assertFalse(conversations.addPendingRun(ada, id, PendingRun("m", "run", "OPENAI", "model")))
            conversations.updateConversationTitle(id, ada, "What it was about")
            assertEquals(left, row(id))

            conversations.updateConversationTitle("never-$id", ada, "A title")
            assertEquals(emptyMap(), row("never-$id"))
            conversation("live-$id", space)
            conversations.updateConversationTitle("live-$id", ada, "A title")
            assertEquals("A title", row("live-$id").getValue("title").s())
        }
    }

    @Test
    fun `replies saved at the same moment are all stored`() = runBlocking<Unit> {
        conversation("busy")
        val retrying = DynamoDbLocal.clientWith { it.retryPolicy(DynamoDbRetries.policy()) }
        val instance = ConversationRepository(retrying, logger, usage, syncSequence, reads)
        (1..24).map { i ->
            async(Dispatchers.IO) {
                instance.createMessage(message("busy", id = "m$i"))
                assertEquals(TouchResult.TOUCHED, instance.touchConversation(ada, "busy", setOf("V$i")))
            }
        }.awaitAll()
        assertEquals(24, messagesOf("busy").size)
        assertEquals((1..24).map { "V$it" }.toSet(), row("busy").getValue("vendors").ss().toSet())
    }

    @Test
    fun `a write that only met another one is a failure, never a refusal`() = runBlocking<Unit> {
        val busy = mockk<DynamoDbClient> {
            every { transactWriteItems(any<TransactWriteItemsRequest>()) } throws TransactionCanceledException.builder()
                .cancellationReasons(listOf("TransactionConflict", "None").map { CancellationReason.builder().code(it).build() }).build()
        }
        assertFailsWith<TransactionCanceledException> {
            ConversationRepository(busy, logger, usage, syncSequence, reads).createMessage(message("busy"))
        }
        assertFailsWith<TransactionCanceledException> { auditOver(busy).putLocalJob(ada, JsonObject(mapOf("jobId" to JsonPrimitive("job_1")))) }
    }

    @Test
    fun `a message whose chat is deleted between its two writes is taken back and refused`() = runBlocking<Unit> {
        for ((chat, author) in listOf("own" to ada, "shared" to editor)) for (role in listOf("user", "assistant")) {
            conversation("$chat-$role")
            var deleted = false
            val deletedMeanwhile = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(DynamoDbClient::class.java)) { _, method, args ->
                try {
                    method.invoke(ddb, *args.orEmpty())
                } catch (e: InvocationTargetException) {
                    throw e.targetException
                }.also {
                    val stores = (args?.firstOrNull() as? TransactWriteItemsRequest)?.transactItems().orEmpty().any { it.put()?.tableName() == MESSAGE_TABLE }
                    if (stores && !deleted) {
                        deleted = true
                        // The deletion has listed the chat's messages already: it doesn't see this one.
                        runBlocking { purge.deleteConversationRow(ada, "$chat-$role") }
                    }
                }
            } as DynamoDbClient
            val between = ConversationRepository(deletedMeanwhile, logger, usage, syncSequence, reads)
            val writer = ConversationService(
                between, shares, CustomerProfileRepository(ddb, logger), projects, CustomerBlockRepository(ddb, logger), ContentFilter(emptyList())
            )

            assertTrue(assertFailsWith<ConversationRefusedException> { writer.addMessageInConversation(message("$chat-$role", author, role)) }.isDeleted)

            assertTrue(deleted)
            assertEquals(emptyList(), messagesOf("$chat-$role"))
        }
    }

    private suspend fun turn(
        conversationId: String?, runMs: Long = 0, sent: () -> Unit = {}, after: String? = null,
    ) = orchestratorOver(service, conversations, reads, runMs, snapshots = false) { sent() }.processTextGenerateRequest(
        listOf(AIConfig(AIVendor.OPENAI, "model")), "", "", "And then?", conversationId, after, "REACT_APP", ada
    ).single()

    private suspend fun stream(conversationId: String?, regenerate: String? = null, sent: () -> Unit = {}) =
        orchestratorOver(service, conversations, reads, runMs = 0, snapshots = false, streamed = listOf(StreamChunk.Content("An answer."))) { sent() }.processTextGenerateStreamRequest(
            listOf(AIConfig(AIVendor.OPENAI, "model")), "", "", "And then?", conversationId, null, "REACT_APP", ada, regenerateMessageId = regenerate,
        )

    @Test
    fun `a turn in a deleted conversation is refused before a model is called`() = runBlocking<Unit> {
        val first = turn(null)
        val chat = first.conversationId
        assertEquals(2, messagesOf(chat).size, "a new conversation's first turn")
        val prompt = messagesOf(chat).single { it.getValue("role").s() == "user" }
        delete(chat)

        var calls = 0
        assertRefused { turn(chat, sent = { calls++ }) }
        assertRefused { turn(chat, sent = { calls++ }, after = first.messageId) }
        assertRefused { stream(chat, sent = { calls++ }) }
        assertEquals(emptyList(), messagesOf(chat))

        // A prompt the deletion hasn't reached yet is not answered again either.
        ddb.putItem { it.tableName(MESSAGE_TABLE).item(prompt) }
        assertRefused { stream(chat, regenerate = prompt.getValue("messageId").s(), sent = { calls++ }) }
        assertEquals(listOf(prompt), messagesOf(chat))
        assertEquals(0, calls)
    }

    @Test
    fun `so is a turn the engine would run`() = runBlocking<Unit> {
        val chat = turn(null).conversationId
        for (toStoredPrompt in listOf(false, true)) assertTrue(service.mayEngineRunTurn(chat, ada, toStoredPrompt))
        delete(chat)
        for (toStoredPrompt in listOf(false, true)) {
            assertRefused { service.mayEngineRunTurn(chat, ada, toStoredPrompt) }
            assertFailsWith<ConversationAccessDeniedException> { service.mayEngineRunTurn(chat, stranger, toStoredPrompt) }
        }
    }

    @Test
    fun `a deleted conversation is not forked, and tells someone else nothing`() = runBlocking<Unit> {
        val first = turn(null)
        delete(first.conversationId)
        assertRefused { management.forkConversation(first.conversationId, first.messageId, ada) }
        assertFailsWith<ConversationAccessDeniedException> { management.forkConversation(first.conversationId, first.messageId, stranger) }
    }

    @Test
    fun `a deleted conversation gets no new title`() = runBlocking<Unit> {
        val chat = turn(null).conversationId
        delete(chat)
        assertRefused { management.createConversationTitle(chat, ada, "And then?") }
    }

    @Test
    fun `a reply that ends after the deletion is not stored`() = runBlocking<Unit> {
        val chat = turn(null).conversationId
        assertEquals("An answer.", turn(chat, sent = { runBlocking { delete(chat) } }).text, "whoever asked still gets it")
        assertEquals(emptyList(), messagesOf(chat))

        val streamed = turn(null).conversationId
        stream(streamed).flow.toList()
        assertEquals(4, messagesOf(streamed).size)
        stream(streamed, sent = { runBlocking { delete(streamed) } }).flow.toList()
        assertEquals(emptyList(), messagesOf(streamed))
        assertFalse(row(streamed).containsKey("pendingRuns"))
    }

    @Test
    fun `a fork deleted while it is copied keeps no message`() = runBlocking<Unit> {
        val first = turn(null)
        val fork = management.forkConversation(first.conversationId, first.messageId, ada).conversationId
        assertEquals(2, messagesOf(fork).size)
        delete(fork)
        assertRefused { conversations.createMessage(message(fork, author = editor), preserveCreatedAt = true, owner = ada) }
        assertEquals(emptyList(), messagesOf(fork))
    }

    @Test
    fun `a fork deleted between two of its batches is refused and leaves none of its copies, whether its row stays or goes`() = runBlocking<Unit> {
        conversation("long")
        conversations.createCopies("CU-owner", (0 until 60).map { message("long", role = if (it % 2 == 0) "user" else "assistant", id = "m$it").copy(sequence = it) })
        for (deletion in listOf<suspend (String) -> Unit>(::delete, { purge.deleteConversation(ada, it) })) {
            var fork: String? = null
            val deletedMeanwhile = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(DynamoDbClient::class.java)) { _, method, args ->
                try {
                    method.invoke(ddb, *args.orEmpty())
                } catch (e: InvocationTargetException) {
                    throw e.targetException
                }.also {
                    val copy = (args?.firstOrNull() as? BatchWriteItemRequest)?.requestItems()?.get(MESSAGE_TABLE)?.firstNotNullOfOrNull { it.putRequest() }
                    if (copy != null && fork == null) runBlocking { deletion(copy.item().getValue("conversationId").s().also { fork = it }) }
                }
            } as DynamoDbClient
            val between = ConversationRepository(deletedMeanwhile, logger, usage, syncSequence, reads)
            val contentDeletion = mockk<ContentDeletionService>(relaxed = true)
            val forking = ConversationManagementService(
                service, between, shares, projects, mockk(relaxed = true), mockk(), mockk(), mockk(), contentDeletion, mockk(), mockk(relaxed = true),
                ContentFilter(emptyList()), reads = reads,
            )

            assertRefused { forking.forkConversation("long", "m59", ada) }

            assertEquals(emptyList(), messagesOf(fork!!))
            coVerify(exactly = 1) { contentDeletion.requestConversationDeletion(ada, fork!!, "long") }
        }
        assertEquals(60, messagesOf("long").size)
    }

    @Test
    fun `a deleted conversation reads as none, to its owner too`() = runBlocking<Unit> {
        val reply = turn(null)
        val chat = reply.conversationId
        assertEquals(1, service.getConversationHistory(chat, ada).promptAndResponseList.size)
        val leftover = messagesOf(chat).first()
        delete(chat)
        ddb.putItem { it.tableName(MESSAGE_TABLE).item(leftover) }

        val reads = listOf<suspend () -> Any>(
            { service.getConversationHistory(chat, ada) }, { service.getConversationPage(chat, ada) }, { service.getConversationOutline(chat, ada) },
        )
        for (read in reads) {
            val refusal = assertFailsWith<ConversationAccessDeniedException> { read() }
            assertEquals("CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED", refusal.serverMessage.name)
        }
        assertFailsWith<ConversationAccessDeniedException> { service.getConversationTitle(chat, ada) }
        assertEquals(null, service.messageIfAuthor(chat, leftover.getValue("messageId").s(), ada))
    }

    @Test
    fun `a finished deletion starts again, once however many ask at the same moment`() = runBlocking<Unit> {
        val later = Instant.parse("2027-01-01T00:00:00Z")
        val otherServer = PurgeJobRepository(DynamoDbLocal.clientWith { })
        for ((type, item) in listOf(PurgeJobType.CONVERSATION to "C1", PurgeJobType.NOTE to "N1", PurgeJobType.TEST_RUN to "test_1")) {
            fun requested(at: Instant) = PurgeJob(type, ada, item, at)
            suspend fun atOnce(at: Instant) = (1..12).map { i ->
                async(Dispatchers.IO) { (if (i % 2 == 0) jobs else otherServer).createOrRestart(requested(at), at.plusSeconds(1800)) }
            }.awaitAll().count { it }

            val first = Instant.parse("2026-12-28T10:00:00Z")
            assertEquals(1, atOnce(first), "$type: the first deletion")
            jobs.recordStage(requested(first), 2, first)
            assertEquals(0, atOnce(first.plusSeconds(60)), "$type: one still to finish")
            assertEquals(2, jobs.get(type, ada, item)!!.stage)

            jobs.complete(requested(first), first.plusSeconds(900))
            assertTrue(jobs.dueJobs(later, 100).none { it.itemId == item })
            val again = Instant.parse("2026-12-28T12:00:00Z")
            assertEquals(1, atOnce(again), "$type: deleted again")
            val job = jobs.dueJobs(later, 100).single { it.itemId == item }
            assertEquals(0 to again, job.stage to job.requestedAt)
        }
        val account = PurgeJob(PurgeJobType.ACCOUNT, ada, requestedAt = Instant.now())
        assertTrue(jobs.createIfAbsent(account, Instant.now()))
        jobs.complete(account, Instant.now())
        assertFalse(jobs.createIfAbsent(account, Instant.now()))
    }

    @Test
    fun `an account deletion takes what was left in its deleted conversations`() = runBlocking<Unit> {
        val leftover = turn(null).conversationId
        val live = turn(null).conversationId
        val messages = messagesOf(leftover)
        delete(leftover)
        messages.forEach { m -> ddb.putItem { it.tableName(MESSAGE_TABLE).item(m) } }
        conversations.createConversation(Conversation(conversationId = "theirs", customerId = stranger, client = "REACT_APP"))
        conversations.createMessage(message("theirs", author = stranger))

        val owned = purge.ownedConversationIds(ada)
        assertEquals(setOf(leftover, live), owned.toSet())
        owned.forEach { purge.deleteConversation(ada, it) }

        for (id in listOf(leftover, live)) {
            assertEquals(emptyList(), messagesOf(id))
            assertEquals(emptyMap(), row(id))
            assertRefused { conversations.createMessage(message(id)) }
        }
        assertEquals(1, messagesOf("theirs").size)
    }

    @Test
    fun `vectors an admin waived stay waived when the deletion starts again, a conversation's only`() = runBlocking<Unit> {
        val at = Instant.parse("2026-12-28T10:00:00Z")
        for ((type, item, waives) in listOf(
            Triple(PurgeJobType.CONVERSATION, "gone", true), Triple(PurgeJobType.CONVERSATION, "there", false), Triple(PurgeJobType.NOTE, "gone", true),
        )) {
            val job = PurgeJob(type, ada, item, at)
            assertTrue(jobs.createOrRestart(job, at))
            jobs.addWarning(job, "unreachable")
            jobs.recordStep(job, "files")
            if (waives) assertTrue(jobs.waiveVectors(job.jobKey, listOf("unreachable"), "CU-admin", "The vector DB is gone", at))
            jobs.complete(job, at)
            assertTrue(jobs.createOrRestart(job, at.plusSeconds(60)))
            val again = jobs.get(type, ada, item)!!
            val stays = waives && type == PurgeJobType.CONVERSATION
            assertEquals(stays, again.vectorsWaived, "$type $item")
            assertEquals(emptySet(), again.steps, "what the finished deletion did is done again")
            val row = ddb.getItem { it.tableName(PURGE_JOBS_TABLE).key(mapOf("jobKey" to s(job.jobKey))) }.item()
            assertEquals(if (stays) "CU-admin" to "The vector DB is gone" else null to null, row["vectorsWaivedBy"]?.s() to row["vectorsWaivedReason"]?.s())
        }
    }

    private fun job(id: String, conversationId: String) = JsonObject(
        mapOf("jobId" to JsonPrimitive(id), "conversationId" to JsonPrimitive(conversationId), "prompt" to JsonPrimitive("Fix it"))
    )
    private fun claimed(id: String, conversationId: String?) = JsonObject(
        mapOf("jobId" to JsonPrimitive(id), "preferences" to JsonObject(mapOf("conversationId" to JsonPrimitive(conversationId))))
    )
    private fun event(seq: Int) = JsonObject(mapOf("seq" to JsonPrimitive(seq), "text" to JsonPrimitive("event $seq")))
    private val ended = JsonObject(mapOf("finalAnswer" to JsonPrimitive("Done."), "diff" to JsonPrimitive("+ late")))
    private fun rows(table: String) = ddb.scan { it.tableName(table).consistentRead(true) }.items()

    @Test
    fun `a job in someone else's chat is recorded while that chat is there`() = runBlocking<Unit> {
        conversation("shared")
        shares.shareConversationWithCustomer("shared", editor, ada, ShareRole.EDIT)
        audit.recordClaim(editor, "runner", claimed("job_live", "shared"))
        assertTrue(audit.putLocalJob(editor, job("job_mac", "shared")))
        assertEquals(setOf("job_live", "job_mac"), rows(CODING_JOBS_TABLE).map { it.getValue("jobId").s() }.toSet())

        delete("shared")
        audit.deleteJobsOfConversation("shared")
        audit.recordClaim(editor, "runner", claimed("job_late", "shared"))
        assertFalse(audit.putLocalJob(editor, job("job_mac_late", "shared")))
        assertEquals(emptyList(), rows(CODING_JOBS_TABLE))

        // Its owner's whole account is gone: no row says whose the chat was.
        purge.deleteConversation(ada, "shared")
        audit.recordClaim(editor, "runner", claimed("job_late", "shared"))
        assertEquals(emptyList(), rows(CODING_JOBS_TABLE))

        // A Mac pushes a job of a chat the server hasn't got yet, and a test run has no chat.
        assertTrue(audit.putLocalJob(editor, job("job_first", "not-here-yet")))
        audit.recordClaim(editor, "runner", claimed("job_try", null))
        assertEquals(setOf("job_first", "job_try"), rows(CODING_JOBS_TABLE).map { it.getValue("jobId").s() }.toSet())
    }

    @Test
    fun `nothing of a job is stored once its record is deleted`() = runBlocking<Unit> {
        conversation("build", Space.BUILD)
        audit.recordClaim(ada, "runner", claimed("job_cloud", "build"))
        assertTrue(audit.putLocalJob(ada, job("job_mac", "build")))
        assertEquals(1, audit.reserveMcpCall(ada, "job_cloud", 10))
        assertTrue(audit.putMcpCall(ada, "job_cloud", 1, event(1)))
        assertEquals(1, audit.putEvents(ada, "runner", "job_cloud", listOf(event(1))))
        assertEquals(LocalEventsResult.Stored(listOf(1)), audit.putLocalEvents(ada, "job_mac", listOf(event(1))))
        delete("build")
        assertEquals(2, audit.deleteJobsOfConversation("build"))

        assertFalse(audit.recordStart(ada, "runner", "job_cloud", event(1)))
        assertEquals(null, audit.putEvents(ada, "runner", "job_cloud", listOf(event(2))))
        assertEquals(null, audit.reserveMcpCall(ada, "job_cloud", 10))
        assertFalse(audit.putMcpCall(ada, "job_cloud", 1, event(1)))
        audit.recordEnd(ada, "job_cloud", "finished", result = ended)
        assertEquals(null, audit.putDiff(ada, "job_cloud", "+ late"))
        assertEquals(LocalEventsResult.NotFound, audit.putLocalEvents(ada, "job_mac", listOf(event(1), event(2))))
        assertFalse(audit.putLocalDiff(ada, "job_mac", listOf("+ late")))
        assertEquals(emptyList(), rows(CODING_JOBS_TABLE) + rows(CODING_JOB_EVENTS_TABLE))
    }

    /** [ddb], running [then] once, right after its first [call] on [table]; a transaction counts as one on the jobs. */
    private fun after(call: String, table: String, then: suspend () -> Unit): DynamoDbClient {
        var done = false
        return Proxy.newProxyInstance(javaClass.classLoader, arrayOf(DynamoDbClient::class.java)) { _, method, args ->
            val answer = try { method.invoke(ddb, *(args ?: emptyArray())) } catch (e: InvocationTargetException) { throw e.targetException }
            val on = args?.firstOrNull().let { (it as? GetItemRequest)?.tableName() ?: (it as? QueryRequest)?.tableName() ?: (it as? UpdateItemRequest)?.tableName() ?: (it as? TransactWriteItemsRequest)?.let { CODING_JOBS_TABLE } }
            if (!done && method.name == call && on == table) { done = true; runBlocking { then() } }
            answer
        } as DynamoDbClient
    }

    private val writes: Map<String, suspend (CodingAuditRepository, String) -> Unit> = mapOf(
        "events" to { on, id -> on.putEvents(ada, "runner", id, listOf(event(1))) },
        "the end" to { on, id -> on.recordEnd(ada, id, "finished", result = ended) },
        "a call" to { on, id -> on.reserveMcpCall(ada, id, 10); on.putMcpCall(ada, id, 1, event(1)) },
        "a Mac's events" to { on, id -> on.putLocalEvents(ada, id, listOf(event(1))) },
        "a Mac's diff" to { on, id -> on.putLocalDiff(ada, id, listOf("+ late")) },
    )

    private suspend fun newJob(name: String, chat: String): String {
        val id = "job-${name.filter { it.isLetter() }}"
        if ("Mac" in name) audit.putLocalJob(ada, job(id, chat)) else audit.recordClaim(ada, "runner", claimed(id, chat))
        return id
    }

    @Test
    fun `a write that a deletion overtakes leaves nothing behind`() = runBlocking<Unit> {
        for ((name, write) in writes) for (call in listOf("getItem", "updateItem", "transactWriteItems")) {
            conversation("c-$name-$call")
            val id = newJob(name, "c-$name-$call")
            write(auditOver(after(call, CODING_JOBS_TABLE) { audit.deleteJobsOfConversation("c-$name-$call") }), id)
            audit.deleteJobsOfConversation("c-$name-$call")
            assertEquals(emptyList(), rows(CODING_JOBS_TABLE) + rows(CODING_JOB_EVENTS_TABLE), "$name, deleted after its $call")
        }
    }

    @Test
    fun `so does one that comes while the deletion runs, and a deletion that stops halfway is found again`() = runBlocking<Unit> {
        for ((name, write) in writes) {
            conversation("c-$name")
            val id = newJob(name, "c-$name")
            auditOver(after("query", CODING_JOB_EVENTS_TABLE) { write(audit, id) }).deleteJobsOfConversation("c-$name")
            assertEquals(emptyList(), rows(CODING_JOBS_TABLE) + rows(CODING_JOB_EVENTS_TABLE), name)

            newJob(name, "c-$name")
            assertFailsWith<IllegalStateException> {
                auditOver(after("query", CODING_JOB_EVENTS_TABLE) { error("the server stopped") }).deleteJobsOfConversation("c-$name")
            }
            write(audit, id)
            assertEquals(null, audit.getJob(ada, id), "a job being deleted reads as none")
            assertEquals(1, audit.deleteJobsOfConversation("c-$name"))
            assertEquals(emptyList(), rows(CODING_JOBS_TABLE) + rows(CODING_JOB_EVENTS_TABLE), "$name, deleted again")
        }
    }

    @Test
    fun `a deleted conversation keeps no coding record`() = runBlocking<Unit> {
        conversation("build", Space.BUILD)
        audit.recordClaim(ada, "runner", claimed("job_1", "build"))
        assertEquals("build", audit.getJob(ada, "job_1")!!.fields.getValue("conversationId").s())
        assertTrue(audit.putLocalJob(ada, job("job_2", "build")))
        assertFalse(audit.putLocalJob(ada, job("job_2", "build")))

        delete("build")
        audit.recordClaim(ada, "runner", claimed("job_3", "build"))
        assertFalse(audit.putLocalJob(ada, job("job_4", "build")))
        audit.recordEnd(ada, "job_3", "finished", result = JsonObject(mapOf("diff" to JsonPrimitive("+ late"))))
        for (id in listOf("job_3", "job_4")) assertEquals(null, audit.getJob(ada, id))
        assertEquals(0, ddb.scan { it.tableName(CODING_JOB_EVENTS_TABLE) }.count())
        audit.recordEnd(stranger, "job_1", "finished")
        assertEquals(null, audit.getJob(stranger, "job_1"))
    }
}
