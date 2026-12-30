package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_API_KEY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_MEMORY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.config.IndexedWrites
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexKind
import com.genflowly.repository.MemoryChangeCause
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemorySourceType
import com.genflowly.models.Message
import com.genflowly.models.Space
import com.genflowly.observability.Metrics
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.MemoryOpLog
import com.genflowly.repository.MemoryRepository
import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import io.mockk.mockk
import java.io.File
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.core.interceptor.Context
import software.amazon.awssdk.core.interceptor.ExecutionAttributes
import software.amazon.awssdk.core.interceptor.ExecutionInterceptor
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException

/**
 * Whatever saves an exchange, a memory, an instruction or a part has the index told, without a call of its own; and the
 * looking never costs the write anything.
 */
@Tag("contract")
class IndexedWritesContractTest {
    private val logger = KotlinLogging.logger("IndexedWritesContractTest")
    private val now = Instant.parse("2026-12-29T10:00:00Z")
    private val told = mutableListOf<IndexEvent>()
    private val undeclared = mutableListOf<String>()
    private val requests = mutableListOf<String>()
    private val ddb = DynamoDbLocal.clientWith {
        it.addExecutionInterceptor(IndexedWrites(told::add, { now }, undeclared::add))
        it.addExecutionInterceptor(object : ExecutionInterceptor {
            override fun beforeExecution(context: Context.BeforeExecution, attributes: ExecutionAttributes) { requests += context.request().javaClass.simpleName }
        })
    }
    private val sequence = BuildSyncSequenceRepository(ddb, logger)
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence)
    private val ada = "CU-ada"
    private val ben = "CU-ben"

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, CUSTOMER_MEMORY_TABLE, ENTITY_VERSIONS_TABLE, CUSTOMER_PREFERENCES_TABLE, INSTRUCTION_TABLE, PART_TABLE,
        CUSTOMER_API_KEY_TABLE, CUSTOMER_VECTOR_DB_CONFIG_TABLE,
    )

    private fun s(value: String): AttributeValue = AttributeValue.fromS(value)
    private fun message(chat: String, id: String, role: String = "assistant", author: String = ada, sequence: Int = 1) = Message(
        messageId = id, conversationId = chat, text = "secret text", client = "REACT_APP", role = role, customerId = author, systemPrompt = "",
        aiConfig = listOf(AIConfig(AIVendor.CLAUDE, "claude-haiku")), previousMessageId = "", sequence = sequence,
    )
    private suspend fun chat(id: String, space: Space = Space.CHAT) =
        conversations.createConversation(Conversation(conversationId = id, customerId = ada, client = "REACT_APP", space = space))

    /** What was told, as "event kind customer parent item", and forgets it. */
    private fun heard(): List<String> {
        assertEquals(emptyList(), undeclared)
        assertTrue(told.none { "secret" in it.toJson() })
        return told.map { listOfNotNull(it.type.wire, it.kind?.wire, it.customerId, it.parentKey, it.itemKey).joinToString(" ") }.also { told.clear() }
    }

    @Test
    fun `an exchange is told of under the conversation's owner, however it is stored`() = runBlocking {
        chat("C1")
        assertEquals(emptyList(), heard())

        conversations.createMessage(message("C1", "m1", role = "user"))
        assertEquals(emptyList(), heard(), "a question alone is no exchange")
        conversations.createMessage(message("C1", "m2"))
        assertEquals(listOf("upsert conversation CU-ada C1 m2"), heard())
        conversations.createMessage(message("C1", "m3", author = ben), owner = ada)
        assertEquals(listOf("upsert conversation CU-ada C1 m3"), heard(), "of somebody else in Ada's chat")

        chat("C2")
        conversations.createCopies(ada, listOf(message("C2", "c1", role = "user"), message("C2", "c2", author = ben, sequence = 2)))
        assertEquals(listOf("upsert conversation CU-ada C2 c2"), heard(), "a fork's copies")

        chat("C3", Space.BUILD)
        assertTrue(conversations.insertSyncedMessage(ada, message("C3", "b1")))
        assertEquals(listOf("upsert conversation CU-ada C3 b1"), heard(), "from a Mac")

        conversations.deleteCopies("C2", listOf("c1", "c2"))
        conversations.deleteMessage("C1", "m2")
        assertEquals(emptyList(), heard(), "a job tells of deletions")
    }

    @Test
    fun `a memory is told of when it is made and changed, not when it is used`() = runBlocking {
        val memories = MemoryRepository(ddb, logger, EntityVersionRepository(ddb, logger), MemoryOpLog(ddb, sequence))
        fun cause(type: MemoryChangeType) = MemoryChangeCause(type, MemorySourceType.CONVERSATION, conversationId = "C1", runId = "R1")
        val made = memories.createMemory(
            ada, "secret text", listOf(MemoryPlacement(null, MemoryKind.CORE)), null, MemorySourceType.CONVERSATION, "C1", cause(MemoryChangeType.LEARNED), memoryId = "MEM#1",
        )
        assertEquals(listOf("upsert memory CU-ada MEM#1"), heard())
        assertTrue(memories.updateMemoryText(ada, made, "secret, too", cause(MemoryChangeType.UPDATED)))
        assertEquals(listOf("upsert memory CU-ada MEM#1"), heard())

        fun update(expression: String) = ddb.updateItem {
            it.tableName(CUSTOMER_MEMORY_TABLE).key(mapOf("customerId" to s(ada), "memoryId" to s("MEM#1"))).updateExpression(expression)
                .expressionAttributeNames(mapOf("#h" to "hitCount")).expressionAttributeValues(mapOf(":n" to AttributeValue.fromN("1")))
        }
        update("ADD #h :n")
        assertEquals(emptyList(), heard())
        update("SET somethingNew = :n REMOVE #h")
        assertEquals(listOf("upsert memory CU-ada MEM#1"), heard(), "an attribute nobody listed may be one the index has")
        ddb.putItem { it.tableName(CUSTOMER_MEMORY_TABLE).item(mapOf("customerId" to s(ada), "memoryId" to s("MEMUSE#1#t"))) }
        assertEquals(emptyList(), heard())
    }

    @Test
    fun `an instruction and a part are their creator's`() = runBlocking {
        for ((table, idKey, kind) in listOf(Triple(INSTRUCTION_TABLE, "instructionId", "instruction"), Triple(PART_TABLE, "partId", "part"))) {
            val key = DynamoDbLocal.schema.getValue(table).keySchema.associate { it.attributeName to if (it.attributeName == idKey) s("i1") else AttributeValue.fromN("1") }
            ddb.putItem { it.tableName(table).item(key + mapOf("creator" to s(ada), "text" to s("secret"))) }
            assertEquals(listOf("upsert $kind CU-ada i1"), heard())
            ddb.putItem { it.tableName(table).item(key + mapOf("creator" to s("System"))) }
            assertEquals(emptyList(), heard(), "nobody's")
        }
    }

    @Test
    fun `a key, a model, a vector database and a yes to chats have the items without vectors queued`() = runBlocking {
        val credentials = CustomerCredentialsRepository(ddb, logger)
        credentials.saveStagedApiKey(ada, "VOYAGE", "cipher")
        credentials.saveCustomerApiKey(ada, "CLAUDE", "cipher")
        assertEquals(emptyList(), heard())
        credentials.saveCustomerApiKey(ada, "VOYAGE", "cipher")
        assertEquals(listOf("queue-missing CU-ada"), heard())
        credentials.saveStagedApiKey(ada, "OPENAI", "cipher")
        credentials.promoteStagedApiKey(ada, "OPENAI", "cipher")
        assertEquals(listOf("queue-missing CU-ada"), heard())

        fun prefer(name: String, value: AttributeValue) = ddb.updateItem {
            it.tableName(CUSTOMER_PREFERENCES_TABLE).key(mapOf("customerId" to s(ada))).updateExpression("SET #n = :v")
                .expressionAttributeNames(mapOf("#n" to name)).expressionAttributeValues(mapOf(":v" to value))
        }
        prefer("indexChats", AttributeValue.fromBool(false)); prefer("embeddingModel", s("")); prefer("theme", s("dark"))
        assertEquals(emptyList(), heard())
        prefer("indexChats", AttributeValue.fromBool(true))
        assertEquals(listOf("queue-missing conversation CU-ada"), heard())
        prefer("embeddingModel", s("voyage-4-large"))
        assertEquals(listOf("queue-missing CU-ada"), heard())
        ddb.putItem { it.tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE).item(mapOf("customerId" to s(ada), "endpoint" to s("https://x"))) }
        assertEquals(listOf("queue-missing CU-ada"), heard())
    }

    @Test
    fun `a write that was refused is told to nobody, and one whose end is unknown is`() {
        val row = mapOf("customerId" to s(ada), "memoryId" to s("MEM#1"))
        assertFailsWith<ConditionalCheckFailedException> {
            ddb.putItem { it.tableName(CUSTOMER_MEMORY_TABLE).item(row).conditionExpression("attribute_exists(memoryId)") }
        }
        assertEquals(emptyList(), heard())

        val cutOff = DynamoDbLocal.clientWith {
            it.addExecutionInterceptor(IndexedWrites(told::add, { now }))
            it.addExecutionInterceptor(object : ExecutionInterceptor {
                override fun afterTransmission(context: Context.AfterTransmission, attributes: ExecutionAttributes): Unit = throw IllegalStateException("cut off")
            })
        }
        assertFailsWith<Exception> { cutOff.putItem { it.tableName(CUSTOMER_MEMORY_TABLE).item(row) } }
        assertEquals(setOf("upsert memory CU-ada MEM#1"), heard().toSet())
    }

    @Test
    fun `looking at a write neither reads nor changes how the write ends`() = runBlocking {
        chat("C1")
        requests.clear()
        val plain = mutableListOf<String>()
        val unwatched = DynamoDbLocal.clientWith {
            it.addExecutionInterceptor(object : ExecutionInterceptor {
                override fun beforeExecution(context: Context.BeforeExecution, attributes: ExecutionAttributes) { plain += context.request().javaClass.simpleName }
            })
        }
        conversations.createMessage(message("C1", "m1"))
        ConversationRepository(unwatched, logger, mockk(relaxed = true), BuildSyncSequenceRepository(unwatched, logger)).createMessage(message("C1", "m2"))
        assertEquals(plain, requests)

        val registry = SimpleMeterRegistry().also { Metrics.init(it, "test") }
        val failing = DynamoDbLocal.clientWith { it.addExecutionInterceptor(IndexedWrites(saved = { error("full") })) }
        ConversationRepository(failing, logger, mockk(relaxed = true), BuildSyncSequenceRepository(failing, logger)).createMessage(message("C1", "m3"))
        assertEquals(1, DynamoDbLocal.client.query {
            it.tableName(MESSAGE_TABLE).keyConditionExpression("conversationId = :c AND messageId = :m").expressionAttributeValues(mapOf(":c" to s("C1"), ":m" to s("m3")))
        }.count())
        assertEquals(1.0, registry.counter("index_write_unseen_total", "service", "test", "status", "failed").count())
    }

    @Test
    fun `a new way to save or delete that the index can't hear of is found out`() {
        val row = mapOf("conversationId" to s("C1"), "messageId" to s("m1"), "role" to s("assistant"))
        ddb.putItem { it.tableName(MESSAGE_TABLE).item(row) }
        ddb.deleteItem { it.tableName(MESSAGE_TABLE).key(row - "role") }
        ddb.deleteItem { it.tableName(CUSTOMER_MEMORY_TABLE).key(mapOf("customerId" to s(ada), "memoryId" to s("MEM#1"))) }
        assertEquals(listOf(MESSAGE_TABLE, MESSAGE_TABLE, CUSTOMER_MEMORY_TABLE), undeclared)
        assertEquals(emptyList(), told)

        val registry = SimpleMeterRegistry().also { Metrics.init(it, "test") }
        val live = DynamoDbLocal.clientWith { it.addExecutionInterceptor(IndexedWrites(told::add)) }
        live.putItem { it.tableName(MESSAGE_TABLE).item(row) }
        assertEquals(1.0, registry.counter("index_write_unseen_total", "service", "test", "status", "undeclared", "kind", MESSAGE_TABLE).count())
    }

    @Test
    fun `the server has one database client, and it is a watched one`() {
        val main = File("src/main/kotlin").walk().filter { it.extension == "kt" }
        val builders = main.filter { "DynamoDbClient.builder()" in it.readText() || "DynamoDbAsyncClient" in it.readText() }.map { it.name }.toList()
        assertEquals(listOf("Modules.kt"), builders)
        assertTrue("IndexedWrites(saves::add)" in File("src/main/kotlin/di/Modules.kt").readText())
    }
}
