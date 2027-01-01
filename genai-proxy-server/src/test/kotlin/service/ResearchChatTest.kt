package com.genflowly.service

import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.Routes
import com.genflowly.activity.generation.registerGenerateTextRoutes
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.config.configureRequestErrors
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.AttachmentRef
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.models.retrieval.ConversationMessage as ThreadMessage
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.utils.ActivityFixtures
import com.genflowly.utils.HeapWeight
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import io.mockk.spyk
import java.time.Instant
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag

/**
 * Long chats whose replies carry real activity logs (the apps' own fixtures), with the limits
 * production has: every turn is answered, however many models are asked, and a chat that takes a
 * turn opens (UA-799).
 */
@Tag("contract")
class ResearchChatTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("ResearchChatTest")
    private val ada = "CU-ada"
    private val vendors = listOf(AIVendor.OPENAI, AIVendor.CLAUDE, AIVendor.GEMINI, AIVendor.of("xai"))

    /** The services of one instance over DynamoDB Local; what would leave it is a mock that takes [runMs] to answer. */
    private inner class Instance(limits: ConversationLimits = ConversationLimits(), private val runMs: Long = 300, snapshots: Boolean = true) {
        val reads = ConversationReads(limits)
        val conversations = spyk(ConversationRepository(ddb, logger, mockk(relaxed = true), reads = reads))
        val service = ConversationService(
            conversations, ShareRepository(ddb, logger), CustomerProfileRepository(ddb, logger), ProjectRepository(ddb, logger),
            CustomerBlockRepository(ddb, logger), ContentFilter(emptyList()),
        )
        val threads = CopyOnWriteArrayList<List<ThreadMessage>>()
        val orchestrator = orchestratorOver(service, conversations, reads, runMs, snapshots) { threads += it }

        /** One streamed request per vendor, all at once, as the web app sends a turn; each one's outcome. */
        suspend fun turn(chat: String, after: String, asked: List<AIVendor>): List<String> = coroutineScope {
            asked.map { vendor ->
                async(Dispatchers.Default) {
                    outcome { orchestrator.processTextGenerateStreamRequest(listOf(AIConfig(vendor, "model")), "", "", "And then?", chat, after, "REACT_APP", ada).flow.toList() }
                }
            }.awaitAll()
        }

        suspend fun assertNothingHeld() {
            withTimeout(10_000) { while (reads.threadsInUse > 0) delay(20) }
            assertEquals(0L, reads.inUse)
        }
    }

    private suspend fun outcome(block: suspend () -> Unit): String = try { block(); "ok" } catch (e: ConversationRefusedException) { e.serverMessage.name }

    @BeforeEach
    fun setUp() = DynamoDbLocal.recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE,
    )

    /** Chat [id] of [turns] turns: a short question and an answer of 3 KB that logged [activity]. The ids, in order. */
    private suspend fun Instance.chat(id: String, turns: Int, activity: String?, sources: String? = null, answer: String = "An answer. ".repeat(270)): List<String> {
        conversations.createConversation(Conversation(conversationId = id, customerId = ada, client = "REACT_APP"))
        return addTurns(id, emptyList(), turns, activity, sources, answer)
    }

    private suspend fun Instance.addTurns(id: String, before: List<String>, turns: Int, activity: String?, sources: String? = null, answer: String = "An answer. ".repeat(270)): List<String> {
        val ids = before + List(turns * 2) { UUID.randomUUID().toString() }
        for (i in before.size until ids.size) {
            val reply = i % 2 == 1
            conversations.createMessage(
                Message(
                    messageId = ids[i], conversationId = id, text = if (reply) answer else "And what about ${i / 2}?", client = "REACT_APP",
                    role = if (reply) "assistant" else "user", customerId = ada, sequence = i, systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")),
                    previousMessageId = ids.getOrNull(i - 1), createdAt = Instant.now().toString(), activityJson = activity.takeIf { reply }, webSourcesJson = sources.takeIf { reply },
                ),
                preserveCreatedAt = true,
            )
        }
        return ids
    }

    private suspend fun Instance.stored(id: String) = conversations.storedBytes(id)

    // ─── Turns ────────────────────────────────────────────────────────────────

    @Test
    fun `four models asked at once in a research chat all answer, and see every turn`() = runBlocking<Unit> {
        val instance = Instance()
        val ids = instance.chat("research", 30, ActivityFixtures.activity("completed_six_searches", 4))
        assertTrue(instance.stored("research") > 1_800_000)

        assertEquals(List(4) { "ok" }, instance.turn("research", ids.last(), vendors))

        assertEquals(List(4) { 61 }, instance.threads.map { it.size }, "the 30 turns and the question")
        assertTrue(instance.threads.all { thread -> thread.filter { it.role == "assistant" }.all { it.toolsRun.size == 24 } }, "each turn's searches are named")
        instance.assertNothingHeld()
    }

    @Test
    fun `a long thread read in batches is the one read message by message`() = runBlocking<Unit> {
        val instance = Instance()
        val ids = instance.chat("research", 60, ActivityFixtures.activity("completed_six_searches", 4))
        val last = ids.last()

        val batched = instance.service.getThread("research", last, current = null, ThreadRoom.UNKNOWN).messages

        assertEquals(ids, batched.map { it.messageId })
        assertEquals(ids.map { instance.conversations.getThreadMessage("research", it) }, batched)
        coVerify(atLeast = 11) { instance.conversations.getThreadMessages("research", any()) }
    }

    @Test
    fun `one request for four models answers with all four`() = runBlocking<Unit> {
        val instance = Instance()
        val ids = instance.chat("research", 30, ActivityFixtures.activity("completed_six_searches", 4))

        val replies = instance.orchestrator.processTextGenerateRequest(vendors.map { AIConfig(it, "model") }, "", "", "And then?", "research", ids.last(), "REACT_APP", ada)

        assertEquals(vendors.map { it to "An answer." }, replies.map { it.aiConfig.single().aiVendor to it.text })
        instance.assertNothingHeld()
    }

    @Test
    fun `a model that finds no room leaves the others their answers, and is told why`() = runBlocking<Unit> {
        val weight = Instance(runMs = 0).let { probe ->
            val last = probe.chat("probe", 10, null).last()
            HeapWeight.ofThread(probe.service.getThread("probe", last, current = null, ThreadRoom.UNKNOWN).messages + probe.conversations.getMessage("probe", last)!!.copy(text = "And then?"))
        }
        // A customer's share is two threads.
        val instance = Instance(ConversationLimits(threadBudgetBytes = weight * 9 / 2, wait = 20.milliseconds), runMs = 1_500)
        val last = instance.chat("chat", 10, null).last()
        val effects = mockk<ExchangeSideEffects>(relaxed = true)
        testApplication {
            install(ContentNegotiation) { json() }
            install(Authentication) { for (kind in listOf("auth0", "apiKey")) bearer(kind) { authenticate { ApiKeyPrincipal(ada) } } }
            application { configureRequestErrors() }
            routing { registerGenerateTextRoutes(instance.orchestrator, mockk(relaxed = true), effects) }
            suspend fun ask(): HttpResponse = client.post(Routes.GENERATE_TEXT) {
                bearerAuth("t")
                contentType(ContentType.Application.Json)
                setBody("""{"aiConfig":[${vendors.joinToString(",") { """{"aiVendor":"${it.name}","model":"m"}""" }}],"prompt":{"instructionId":"","instructionVersion":"","prompt":"And then?"},
                    "selectedResponseId":"$last","conversationId":"chat","client":"web"}""")
            }

            val response = ask()

            assertEquals(HttpStatusCode.OK, response.status)
            val results = Json.parseToJsonElement(response.bodyAsText()).jsonObject.getValue("results").jsonArray.map { it.jsonObject }
            assertEquals(vendors.map { it.name }, results.map { it.getValue("aiVendor").jsonPrimitive.content }, "in the order they were asked")
            val (failed, answered) = results.partition { it["error"] is JsonObject }
            assertEquals(2 to 2, answered.size to failed.size)
            assertEquals(setOf("An answer."), answered.map { it.getValue("text").jsonPrimitive.content }.toSet())
            assertEquals(setOf("SERVER_BUSY"), failed.map { it.getValue("error").jsonObject.getValue("code").jsonPrimitive.content }.toSet())
            assertTrue(failed.all { it["messageId"] is JsonNull? }, "nothing was saved for them")
            val saved = answered.map { it.getValue("messageId").jsonPrimitive.content }
            assertTrue(saved.all { instance.conversations.getMessage("chat", it)?.text == "An answer." })
            coVerify(exactly = 1) { effects.launchAsync(ada, "chat", saved.first(), any(), any(), any(), any()) }

            val others = listOf("CU-b", "CU-c").map { instance.reads.holdThread(it, weight * 9 / 4) }
            val busy = ask()
            assertEquals(HttpStatusCode.ServiceUnavailable, busy.status, "when none answers the request is refused")
            assertTrue("SERVER_BUSY" in busy.bodyAsText())
            others.forEach { it.close() }
        }
        instance.assertNothingHeld()
    }

    @Test
    fun `a turn on the engine's path passes the same check of the chat's length`() = runBlocking<Unit> {
        val instance = Instance(ConversationLimits(messages = 80, readHeapBytes = 1_000_000))
        val last = instance.chat("full", 40, null).last()
        instance.chat("short", 2, null)
        instance.chat("long", 39, null)
        suspend fun check(chat: String, customer: String): String {
            var engine = true
            val outcome = outcome { engine = instance.orchestrator.validateCallerInput(customer, vendors.map { AIConfig(it, "m") }, emptyList(), emptyList(), emptyList(), null, null, chat) }
            return if (engine) outcome else "not on the engine"
        }
        assertEquals("CONVERSATION_FULL", check("full", ada))
        assertEquals(listOf("CONVERSATION_FULL"), instance.turn("full", last, vendors.take(1)))
        assertEquals("ok", check("short", ada))
        assertEquals("not on the engine", check("long", ada), "which would read all of it")
        for (chat in listOf("full", "short", "long")) assertEquals(
            ConversationMessage.CONVERSATION_WRITE_FORBIDDEN,
            assertFailsWith<ConversationAccessDeniedException> { check(chat, "CU-stranger") }.serverMessage,
            "who can't write in it hears nothing of its length",
        )
    }

    @Test
    fun `a chat of the densest logs keeps answering up to its last turn`() = runBlocking<Unit> {
        val instance = Instance(runMs = 0)
        val ids = instance.chat("denied", 115, ActivityFixtures.activity("denied_searches", 4))
        assertTrue(instance.stored("denied") > 4_500_000)
        assertEquals(listOf("ok"), instance.turn("denied", ids.last(), vendors.take(1)))
        instance.assertNothingHeld()
    }

    @Test
    fun `a thread larger than a customer's share is sent without its oldest turns, which aren't read`() = runBlocking<Unit> {
        val plain = ConversationRepository(ddb, logger, mockk(relaxed = true))
        val ids = Instance().chat("long", 40, null)
        for (snapshots in listOf(true, false)) {
            val instance = Instance(ConversationLimits(threadBudgetBytes = 200_000, wait = 50.milliseconds), snapshots = snapshots)
            val read = CopyOnWriteArrayList<String>()
            coEvery { instance.conversations.getThreadMessage("long", capture(read)) } coAnswers { plain.getThreadMessage("long", secondArg()) }
            coEvery { instance.conversations.getThreadMessages("long", any()) } coAnswers { secondArg<List<String>>().let { read += it; plain.getThreadMessages("long", it) } }

            assertEquals(listOf("ok"), instance.turn("long", ids.last(), vendors.take(1)))

            assertTrue(read.distinct().size < 40, "the read ends at the share, ${read.distinct().size} of ${ids.size} read")
            val thread = instance.threads.single()
            assertTrue(thread.size in 15..39 && thread.first().role == "user", "${thread.size} messages from a ${thread.first().role}'s")
            assertEquals("And then?", thread.last().content)
            instance.assertNothingHeld()
        }
    }

    @Test
    fun `a turn reads its thread only once there is room for it`() = runBlocking<Unit> {
        val instance = Instance(ConversationLimits(wait = 50.milliseconds))
        val ids = instance.chat("chat", 2, null)
        val busy = listOf("CU-b", "CU-c").map { other -> launch { instance.reads.leased(other) { instance.reads.current()!!.hold(instance.reads.limits.clientBudgetBytes); delay(1_500) } } }
        while (instance.reads.inUse < instance.reads.limits.budgetBytes) delay(5)

        assertEquals(listOf("SERVER_BUSY"), instance.turn("chat", ids.last(), vendors.take(1)))
        busy.forEach { it.join() }
        assertEquals(listOf("ok"), instance.turn("chat", ids.last(), vendors.take(1)))
        instance.assertNothingHeld()
    }

    @Test
    fun `two accounts with 24 threads each leave a third account's message its answer (UA-824)`() = runBlocking<Unit> {
        val instance = Instance(ConversationLimits(wait = 50.milliseconds))
        val ids = instance.chat("chat", 2, null)
        val running = listOf("CU-b", "CU-c").flatMap { other ->
            List(24) { try { instance.reads.holdThread(other, 1024 * 1024) } catch (e: ConversationRefusedException) { null } }
        }.filterNotNull()
        assertTrue(running.size >= 36, "${running.size} of theirs run")

        assertEquals(listOf("ok"), instance.turn("chat", ids.last(), vendors.take(1)))
        running.forEach { it.close() }
        instance.assertNothingHeld()
    }

    // ─── Opening ──────────────────────────────────────────────────────────────

    private suspend fun Instance.takesTurn(id: String) = outcome { service.resolveWritableConversationId(ada, "REACT_APP", id) }
    private suspend fun Instance.opened(id: String, reader: String = ada) = service.getConversationHistory(id, reader)

    @Test
    fun `a research chat takes turns and opens past what one read may hold`() = runBlocking<Unit> {
        val instance = Instance()
        val past = 8L * 1024 * 1024
        val logs = mapOf(
            "completed_six_searches" to ActivityFixtures.activity("completed_six_searches", 1), "denied_searches" to ActivityFixtures.activity("denied_searches", 4),
        )
        for ((name, activity) in logs) {
            var ids = instance.chat(name, 20, activity, ActivityFixtures[name].webSourcesJson)
            while (instance.stored(name) < past) ids = instance.addTurns(name, ids, 20, activity, ActivityFixtures[name].webSourcesJson)
            assertEquals("ok", instance.takesTurn(name))
            assertEquals(listOf("ok"), instance.turn(name, ids.last(), vendors.take(1)))

            val pairs = instance.opened(name).promptAndResponseList
            assertEquals("And then?", pairs.last().prompt.prompt)
            assertEquals(activity, pairs[pairs.size - 2].responses!!.single().activity.toString(), "the whole log of $name")
            assertTrue(pairs.size >= 20, "${pairs.size} of ${ids.size / 2}")
        }
        instance.assertNothingHeld()
    }

    @Test
    fun `a chat of long texts is answered and opens whole`() = runBlocking<Unit> {
        val instance = Instance(runMs = 0)
        // Wide characters: held twice as large as Latin ones.
        val ids = instance.chat("texts", 36, null, answer = "Long — answer. ".repeat(10_000))
        assertEquals("ok", instance.takesTurn("texts"))
        assertEquals(listOf("ok"), instance.turn("texts", ids.last(), vendors.take(1)))
        assertEquals(36, instance.opened("texts").promptAndResponseList.count { pair -> pair.responses.orEmpty().any { it.text.orEmpty().startsWith("Long") } })
        instance.assertNothingHeld()
    }

    @Test
    fun `no message weighs more to open than the rule allows for what it stores`() = runBlocking<Unit> {
        val instance = Instance()
        instance.conversations.createConversation(Conversation(conversationId = "worst", customerId = ada, client = "REACT_APP"))
        val controls = "\u0001".repeat(100_000)
        fun message(id: String, text: String = "", role: String = "user", activityJson: String? = null, webSourcesJson: String? = null, attachments: List<AttachmentRef> = emptyList()) = Message(
            messageId = id, conversationId = "worst", text = text, client = "c", role = role, customerId = ada, sequence = 0, systemPrompt = "", aiConfig = emptyList(),
            previousMessageId = null, activityJson = activityJson, webSourcesJson = webSourcesJson, attachments = attachments, createdAt = Instant.now().toString(),
        )
        val names = mutableMapOf<String, String>()
        val messages = (listOf(
            message("empty"), message("one", "x"), message("controls", controls), message("wide-controls", "$controls—"), message("quotes", "\"".repeat(100_000) + "—"),
            message("wide", "—".repeat(100_000)), message("emoji", "😀".repeat(50_000)), message("half-wide", "x".repeat(100_000) + "—"),
            message("dense", role = "assistant", activityJson = "[" + "0,".repeat(100_000) + "\"—\"]"),
            message("escapes", role = "assistant", activityJson = "[\"" + "\\u0001".repeat(30_000) + "—\"]", webSourcesJson = "[\"" + "\\\"".repeat(90_000) + "—\"]"),
            message("files", attachments = List(200) { AttachmentRef("a$it", "k", "image/png", "f") }),
        ) + ActivityFixtures.all.map { message("fixture-${it.name}", role = "assistant", activityJson = it.activityJson, webSourcesJson = it.webSourcesJson) }).map { message -> message.copy(messageId = UUID.randomUUID().toString().also { names[it] = message.messageId }) }
        messages.forEach { instance.conversations.createMessage(it, preserveCreatedAt = true) }

        val stored = messages.associate { it.messageId to instance.conversations.getStoredBytes("worst", listOf(it.messageId)) }
        val opened = instance.conversations.messagesToOpen("worst").toList().associateBy { it.messageId }
        assertEquals(messages.map { it.messageId }.toSet(), opened.keys)
        for ((id, message) in opened) {
            val ratio = HeapWeight.ofOpened(message).toDouble() / stored.getValue(id)
            assertTrue(ratio <= HeapWeight.OPENED_PER_STORED_BYTE, "${names[id]} weighs $ratio times the ${stored[id]} bytes it stores")
        }
    }

    @Test
    fun `opening reads neither the system prompts nor the tool exchanges, and shows what it showed`() = runBlocking<Unit> {
        val instance = Instance()
        instance.conversations.createConversation(Conversation(conversationId = "chat", customerId = ada, client = "REACT_APP"))
        val six = ActivityFixtures["completed_six_searches"]
        val reply = Message(
            messageId = "a1", conversationId = "chat", text = "It rains [1].", client = "REACT_APP", role = "assistant", customerId = ada, sequence = 1, systemPrompt = "secret persona",
            aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")), previousMessageId = "u1", createdAt = Instant.now().toString(), activityJson = six.activityJson,
            webSourcesJson = six.webSourcesJson ?: "[]", learnedFactsJson = """[{"memoryId":"MEM#1","text":"Likes rain"}]""", errorJson = """{"error":"x","code":"OTHER"}""", stopReason = "end_turn",
            inputTokens = 7, outputTokens = 8, totalTokens = 15, tokensReadFromCache = 2, reasoningTokens = 3, costUsd = 0.5, reasoningCostUsd = 0.1,
            toolCallsJson = """[{"id":"t"}]""", toolResultsJson = "[]", attachments = listOf(AttachmentRef("att", "customers/$ada/att", "application/pdf", "r.pdf")),
        )
        instance.conversations.createMessage(reply.copy(messageId = "u1", role = "user", sequence = 0, previousMessageId = null, instructionId = "INS-1", instructionVersion = "2"), preserveCreatedAt = true)
        instance.conversations.createMessage(reply, preserveCreatedAt = true)

        val read = instance.conversations.messagesToOpen("chat").toList()
        assertTrue(read.all { it.systemPrompt.isEmpty() && it.toolCallsJson == null && it.toolResultsJson == null })
        val whole = instance.conversations.storedMessages("chat")
        assertEquals(whole.map { it.copy(systemPrompt = "", toolCallsJson = null, toolResultsJson = null, updatedAt = null) }, read.map { it.copy(updatedAt = null) }, "and nothing else is missing")

        val shown = instance.opened("chat").promptAndResponseList.single()
        assertEquals("INS-1" to "2", shown.prompt.instructionId to shown.prompt.instructionVersion)
        val answer = shown.responses!!.single()
        assertEquals(listOf(reply.activityJson, reply.webSourcesJson, reply.learnedFactsJson, reply.errorJson), listOf(answer.activity, answer.webSources, answer.learnedFacts, answer.error).map { it.toString() })
        assertEquals(listOf<Any?>(7, 8, 15, 2, 3, 0.5, 0.1, "end_turn"), listOf(answer.inputTokens, answer.outputTokens, answer.totalTokens, answer.tokensReadFromCache, answer.reasoningTokens, answer.costUsd, answer.reasoningCostUsd, answer.stopReason))
        assertEquals(reply.attachments, answer.generatedAttachments)
        assertTrue((shown.responses!!.single().activity.asRead() as JsonArray).all { it is JsonObject })
    }

    @Test
    fun `someone without access learns nothing of a chat, however long it is`() = runBlocking<Unit> {
        val instance = Instance(ConversationLimits(readHeapBytes = 400_000))
        instance.chat("long", 30, ActivityFixtures["completed_six_searches"].activityJson)
        assertFailsWith<ConversationAccessDeniedException> { instance.opened("long", "CU-stranger") }
        ShareRepository(ddb, logger).shareConversationWithCustomer("long", "CU-friend", ada, ShareRole.VIEW)
        assertNotNull(instance.opened("long", "CU-friend").older, "too long to come whole")
        assertFailsWith<ConversationAccessDeniedException>("nor once it is known to be too large") { instance.opened("long", "CU-stranger") }
    }
}
