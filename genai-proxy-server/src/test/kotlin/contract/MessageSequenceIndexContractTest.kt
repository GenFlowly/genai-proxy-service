package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.config.ConversationReads
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Prompt
import com.genflowly.models.ShareRole
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.service.AgentSpecFixture
import com.genflowly.service.BuildSyncService
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.ConversationService
import com.genflowly.service.GenerationRequestValidator
import com.genflowly.service.MAX_TURN_FIELD_CHARS
import com.genflowly.service.MAX_TURN_MODELS
import com.genflowly.service.VoiceSessionService
import com.genflowly.service.orchestratorOver
import io.mockk.coEvery
import io.mockk.mockk
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException

/**
 * Message's conversationSequenceIndex on DynamoDB Local (UA-816). DynamoDB refuses a write whose
 * `sequence` is there but no number, so every way the cloud saves a message writes a number: each
 * one runs here with the index in place, and the index then lists the chat whole.
 */
@Tag("contract")
class MessageSequenceIndexContractTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("MessageSequenceIndexContractTest")
    private val ada = "CU-ada"
    private val reader = "CU-reader"

    private val syncSequence = BuildSyncSequenceRepository(ddb, logger)
    private val reads = ConversationReads()
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), syncSequence, reads)
    private val shares = ShareRepository(ddb, logger)
    private val projects = ProjectRepository(ddb, logger, syncSequence)
    private val service = ConversationService(
        conversations, shares, CustomerProfileRepository(ddb, logger), projects, CustomerBlockRepository(ddb, logger), ContentFilter(emptyList())
    )
    private val management = ConversationManagementService(
        service, conversations, shares, projects, mockk(relaxed = true), mockk(), mockk(), mockk(), mockk(), mockk(), mockk(relaxed = true),
        ContentFilter(emptyList()), reads = reads,
    )

    private val index = DynamoDbLocal.schema.getValue(MESSAGE_TABLE).index("conversationSequenceIndex")

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE,
        CUSTOMER_PREFERENCES_TABLE,
    )

    private fun rows(conversationId: String, indexName: String? = null): List<Map<String, AttributeValue>> =
        ddb.queryPaginator {
            it.tableName(MESSAGE_TABLE).indexName(indexName).keyConditionExpression("conversationId = :c")
                .expressionAttributeValues(mapOf(":c" to AttributeValue.fromS(conversationId)))
        }.items().toList()

    private fun Map<String, AttributeValue>.number() = getValue("sequence").n().toInt()

    /** The chat holds [numbers], each row of it is in the index in that order, and the index has the listed attributes only. */
    private fun assertListed(conversationId: String, numbers: List<Int>) {
        val stored = rows(conversationId).sortedBy { it.number() }
        assertEquals(numbers, stored.map { it.number() })
        assertTrue(stored.all { it.getValue("text").s().isNotEmpty() })

        val listed = index.keySchema.map { it.attributeName } + "messageId" + index.projection.nonKeyAttributes.orEmpty()
        assertEquals(stored.map { row -> row.filterKeys { it in listed } }, rows(conversationId, index.indexName))
    }

    private suspend fun chat(): Pair<String, String> {
        val orchestrator = orchestratorOver(service, conversations, reads, runMs = 0, snapshots = false)
        suspend fun turn(conversationId: String?, after: String?) = orchestrator.processTextGenerateRequest(
            listOf(AIConfig(AIVendor.OPENAI, "model")), "", "", "And then?", conversationId, after, "REACT_APP", ada
        ).single()
        val first = turn(null, null)
        val second = turn(first.conversationId, first.messageId)
        return second.conversationId to second.messageId
    }

    @Test
    fun `a chat's turns, and what is added to a saved message later`() = runBlocking<Unit> {
        val (chat, last) = chat()
        assertListed(chat, listOf(0, 1, 2, 3))

        conversations.setMessageLearnedFacts(chat, last, "[]")
        conversations.markContextSnapshot(chat, last)
        assertListed(chat, listOf(0, 1, 2, 3))
    }

    @Test
    fun `a fork's copies, the owner's and a reader's`() = runBlocking<Unit> {
        val (chat, last) = chat()
        shares.shareConversationWithCustomer(chat, "PUBLIC", ada, ShareRole.VIEW)

        for (caller in listOf(ada, reader)) {
            assertListed(management.forkConversation(chat, last, caller).conversationId, listOf(0, 1, 2, 3))
        }
    }

    @Test
    fun `a voice session's transcripts`() = runBlocking<Unit> {
        val voice = VoiceSessionService(
            service, mockk(), mockk { coEvery { hasCustomerApiKey(any(), any()) } returns true }, mockk(), mockk(relaxed = true), Json, mockk(relaxed = true), reads = reads
        )
        val session = assertIs<VoiceSessionService.SessionInitResult.Ready>(
            voice.initSession(ada, """{"type":"session.init","aiConfig":{"aiVendor":"OPENAI","model":"gpt-realtime"}}""")
        ).session
        session.handleUpstreamEvent("""{"type":"transcript.done","role":"user","text":"Hello"}""")
        session.handleUpstreamEvent("""{"type":"usage","usage":{"input_tokens":3,"output_tokens":4,"total_tokens":7}}""")
        session.handleUpstreamEvent("""{"type":"transcript.done","role":"assistant","text":"Hi"}""")
        session.threadHold.close()

        assertListed(session.conversationId, listOf(0, 1))
    }

    @Test
    fun `a Mac's push, whatever number the Mac names, into both spaces`() = runBlocking<Unit> {
        val fixture = AgentSpecFixture()
        val now = Instant.now()
        val sync = BuildSyncService(
            conversations, projects, mockk(), management, fixture.graphRepo, fixture.graphService, fixture.specService, syncSequence,
            CodingAuditRepository(ddb, logger), clock = { now },
        )
        fun id(last: Int) = "6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a%02d".format(last)
        for ((place, space) in listOf("build", "chat").withIndex()) {
            val conversation = id(place)
            val (first, second) = id(10 + place) to id(20 + place)
            val result = sync.push(
                ada,
                Json.parseToJsonElement(
                    """{"conversations":[{"id":"$conversation","title":"Pushed","space":"$space","createdAt":"$now","updatedAt":"$now"}],
                        "messages":[
                          {"id":"$first","conversationId":"$conversation","role":"user","text":"Hello","previousMessageId":null,"sequence":null,"createdAt":"$now",
                           "aiConfig":[{"aiVendor":"CLAUDE","model":"claude-haiku"}]},
                          {"id":"$second","conversationId":"$conversation","role":"assistant","text":"Hi","previousMessageId":"$first","sequence":"last","createdAt":"$now",
                           "aiConfig":[{"aiVendor":"CLAUDE","model":"claude-haiku"}]}]}"""
                ).jsonObject
            )
            assertEquals(emptyList(), result.rejected)
            assertListed(conversation, listOf(1, 2))
        }
    }

    /** The turn-semantics fixtures are the rows the engine writes; its own suite (tests/test_turn_semantics_fixtures.py) holds it to them. */
    @Test
    fun `the rows the engine writes`() {
        val cases = Json.parseToJsonElement(javaClass.getResource("/turn-semantics/message_rows.json")!!.readText()).jsonObject.getValue("cases").jsonArray
        cases.forEach { case -> put(attribute(case.jsonObject.getValue("item")).m()) }

        assertListed("conv-1", listOf(4, 5))
        assertListed("conv-2", listOf(0))
    }

    @Test
    fun `a number that is none is refused, and a message without one is kept but not listed`() = runBlocking<Unit> {
        val (chat, last) = chat()
        val row = rows(chat).single { it.getValue("messageId").s() == last } + ("messageId" to AttributeValue.fromS("other"))

        for (none in listOf(AttributeValue.fromNul(true), AttributeValue.fromS("4"))) {
            val refused = assertFailsWith<DynamoDbException> { put(row + ("sequence" to none)) }
            assertEquals("ValidationException", refused.awsErrorDetails().errorCode())
        }
        put(row - "sequence")

        assertEquals(5, rows(chat).size)
        assertEquals(listOf(0, 1, 2, 3), rows(chat, index.indexName).map { it.number() })
        assertEquals(listOf(0, 1, 2, 3), conversations.getMessageIndex(chat).refs.map { it.sequence }.sorted(), "nor does the chat show it today")
    }

    // ─── What the index keeps of a message stays short ────────────────────────

    private val long = "x".repeat(MAX_TURN_FIELD_CHARS + 1)
    private val longest = "x".repeat(MAX_TURN_FIELD_CHARS)

    private fun assertRefused(field: String, params: Map<String, Any?>?, code: String?) {
        assertEquals("GENERATION_FIELD_TOO_LONG", code, field)
        assertEquals(field, params?.get("field")?.toString()?.trim('"'))
    }

    @Test
    fun `a chat turn with a name or an id longer than any app sends is refused on both paths, and nothing of it is saved`() = runBlocking<Unit> {
        val orchestrator = orchestratorOver(service, conversations, reads, runMs = 0, snapshots = false)
        val config = AIConfig(AIVendor.OPENAI, "model")
        val bad = mapOf(
            "aiVendor" to Turn(listOf(AIConfig(AIVendor.of(long), "model"))), "model" to Turn(listOf(config, config.copy(model = long))),
            "thinkingLevel" to Turn(listOf(config.copy(thinkingLevel = long))), "selectedResponseId" to Turn(listOf(config), after = long),
            "instructionId" to Turn(listOf(config), instructionId = long), "instructionVersion" to Turn(listOf(config), instructionVersion = long),
        )
        for ((field, turn) in bad) {
            val refusals = listOf<suspend () -> Any?>(
                { orchestrator.processTextGenerateRequest(turn.config, turn.instructionId, turn.instructionVersion, "Hello", null, turn.after, "REACT_APP", ada) },
                { orchestrator.processTextGenerateStreamRequest(turn.config, turn.instructionId, turn.instructionVersion, "Hello", null, turn.after, "REACT_APP", ada) },
                {
                    orchestrator.validateCallerInput(
                        ada, turn.config, emptyList(), emptyList(), emptyList(), null, null, null, Prompt(turn.instructionId, turn.instructionVersion, "Hello"), turn.after
                    )
                },
            )
            for (refusal in refusals) {
                val e = assertFailsWith<InvalidInputException>(field) { refusal() }
                assertRefused(field, e.params, e.serverMessage.toString())
            }
        }
        val many = assertFailsWith<InvalidInputException> {
            orchestrator.processTextGenerateRequest(List(MAX_TURN_MODELS + 1) { config }, "", "", "Hello", null, null, "REACT_APP", ada)
        }
        assertEquals("GENERATION_TOO_MANY_MODELS", many.serverMessage.toString())
        assertEquals(0, ddb.scan { it.tableName(MESSAGE_TABLE) }.count())
        assertEquals(0, ddb.scan { it.tableName(CONVERSATION_TABLE) }.count())
    }

    private class Turn(val config: List<AIConfig>, val after: String? = null, val instructionId: String = "", val instructionVersion: String = "")

    @Test
    fun `what the apps send, old versions too, is well within the limits`() {
        val validator = GenerationRequestValidator(mockk())
        validator.validateLengths(
            List(MAX_TURN_MODELS) { AIConfig(AIVendor.of("together_ai"), "meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8", thinkingLevel = "medium") },
            "selectedResponseId" to "resp-1766800000000-regen", "instructionId" to "INS-6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a01", "instructionVersion" to "12", "none" to null,
        )
        validator.validateLengths(listOf(AIConfig(AIVendor.OPENAI, longest)), "selectedResponseId" to longest)
    }

    @Test
    fun `a voice session with a name or an id longer than any app sends is refused`() = runBlocking<Unit> {
        val voice = VoiceSessionService(
            service, mockk(relaxed = true), mockk { coEvery { hasCustomerApiKey(any(), any()) } returns true }, mockk(), mockk(relaxed = true), Json, mockk(relaxed = true), reads = reads
        )
        fun init(model: String = "gpt-realtime", id: String = "", version: String = "") =
            """{"type":"session.init","aiConfig":{"aiVendor":"OPENAI","model":"$model"},"prompt":{"instructionId":"$id","instructionVersion":"$version"}}"""
        for ((field, text) in mapOf("aiConfig.model" to init(model = long), "prompt.instructionId" to init(id = long), "prompt.instructionVersion" to init(version = long))) {
            val refused = assertIs<VoiceSessionService.SessionInitResult.Rejected>(voice.initSession(ada, text), field)
            assertRefused(field, refused.params, refused.message.toString())
        }
        assertEquals(0, ddb.scan { it.tableName(CONVERSATION_TABLE) }.count())
    }

    @Test
    fun `a Mac's message with longer ones is saved with its text and without them, and those after it too`() = runBlocking<Unit> {
        val fixture = AgentSpecFixture()
        val now = Instant.now()
        val sync = BuildSyncService(
            conversations, projects, mockk(), management, fixture.graphRepo, fixture.graphService, fixture.specService, syncSequence,
            CodingAuditRepository(ddb, logger), clock = { now },
        )
        val chat = "6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a01"
        val ids = (11..13).map { "6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a$it" }
        val configs = List(MAX_TURN_MODELS + 5) { """{"aiVendor":"CLAUDE","model":"$long"}""" }
        val messages = listOf(
            """{"id":"${ids[0]}","role":"user","text":"Hello","previousMessageId":null,"aiConfig":$configs,"instructionId":"$long","instructionVersion":"$long"}""",
            """{"id":"${ids[1]}","role":"assistant","text":"Hi","previousMessageId":"${ids[0]}","aiConfig":[{"aiVendor":"CLAUDE","model":"claude-haiku"}]}""",
            """{"id":"${ids[2]}","role":"user","text":"And?","previousMessageId":"${ids[1]}","aiConfig":[],"instructionId":"INS-1","instructionVersion":"3"}""",
        ).map { it.dropLast(1) + ""","conversationId":"$chat","createdAt":"$now"}""" }
        val result = sync.push(
            ada, Json.parseToJsonElement("""{"conversations":[{"id":"$chat","title":"Pushed","space":"chat","createdAt":"$now","updatedAt":"$now"}],"messages":$messages}""").jsonObject
        )

        assertEquals(emptyList(), result.rejected)
        val saved = ids.map { conversations.getMessage(chat, it)!! }
        assertEquals(listOf("Hello", "Hi", "And?"), saved.map { it.text })
        assertEquals(List(MAX_TURN_MODELS) { longest }, saved[0].aiConfig.map { it.model })
        assertEquals(null to null, saved[0].instructionId to saved[0].instructionVersion)
        assertEquals("claude-haiku", saved[1].aiConfig.single().model)
        assertEquals("INS-1" to "3", saved[2].instructionId to saved[2].instructionVersion)
    }

    private fun put(item: Map<String, AttributeValue>) {
        ddb.putItem { it.tableName(MESSAGE_TABLE).item(item) }
    }

    private fun attribute(value: JsonElement): AttributeValue = when (value) {
        is JsonObject -> AttributeValue.fromM(value.mapValues { attribute(it.value) })
        is JsonArray -> AttributeValue.fromL(value.map(::attribute))
        is JsonPrimitive -> if (value.isString) AttributeValue.fromS(value.content) else AttributeValue.fromN(value.content)
    }
}
