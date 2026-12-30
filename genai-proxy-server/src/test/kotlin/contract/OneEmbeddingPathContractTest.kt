package com.genflowly.contract

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_API_KEY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_MEMORY_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.VECTOR_SYNC_PENDING_TABLE
import com.genflowly.config.IndexedWrites
import com.genflowly.di.AppScope
import com.genflowly.lane.InstructionsStack
import com.genflowly.models.AIConfig
import com.genflowly.models.api.AIConfigPreferences
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.EmbeddingVendor
import com.genflowly.models.IndexEvent
import com.genflowly.models.Message
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.CreateMemoryRequest
import com.genflowly.models.api.EditMemoryRequest
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.providers.EncodingServerClient
import com.genflowly.providers.EngineReply
import com.genflowly.providers.EngineVectorsClient
import com.genflowly.providers.KeyValidationResult
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.MemoryOpLog
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.VectorSyncPendingRepository
import com.genflowly.service.AccountEmbeddingModel
import com.genflowly.service.AccountEmbeddingModelService
import com.genflowly.service.ConversationIndexingService
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.EmbeddingPath
import com.genflowly.service.MemoryService
import com.genflowly.service.MemoryVectorService
import com.genflowly.service.PartSnapshot
import com.genflowly.service.entitlementServiceWith
import io.mockk.coEvery
import io.mockk.mockk
import java.io.File
import java.util.Collections
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.Job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag

/**
 * A saved text is embedded once: into the customer's collections, or by the index. For every kind of thing that is saved,
 * and on the services and tables of the server, one of the two hears of it and the other doesn't.
 */
@Tag("contract")
class OneEmbeddingPathContractTest {
    private val logger = KotlinLogging.logger("OneEmbeddingPathContractTest")
    private val ada = "CU-ada"
    private val token = JWT.create().withClaim("azp", "web-app-client").sign(Algorithm.HMAC256("test-secret"))
    private val text = "What the customer wrote, long enough to be worth finding again."

    @BeforeTest
    fun setUp() {
        InstructionsStack.recreateTables()
        DynamoDbLocal.recreate(CONVERSATION_TABLE, MESSAGE_TABLE, CUSTOMER_MEMORY_TABLE, CUSTOMER_API_KEY_TABLE, VECTOR_SYNC_PENDING_TABLE)
    }

    /** The server of a stage, as di/Modules.kt wires it; [collections] and [index] are what each of the two was asked to embed. */
    private inner class Stage(byTheIndex: Boolean) {
        val collections: MutableList<String> = Collections.synchronizedList(mutableListOf())
        val index: MutableList<String> = Collections.synchronizedList(mutableListOf())
        private val path = EmbeddingPath(byTheIndex)
        private val ddb = if (byTheIndex) DynamoDbLocal.clientWith { it.addExecutionInterceptor(IndexedWrites(::told)) } else DynamoDbLocal.client
        private val scope = AppScope()
        private val entitlements = entitlementServiceWith(path = path)
        private val encoding = mockk<EncodingServerClient>(relaxed = true).also {
            coEvery { it.encodeConversation(any(), any()) } answers { collections += "exchange"; 200 }
            coEvery { it.encodeInstruction(any(), any()) } answers { collections += "instruction" }
            coEvery { it.encodePart(any(), any()) } answers { collections += "part" }
        }
        private val engine = mockk<RetrievalServerClient>(relaxed = true).also {
            coEvery { it.encodeMemoryVector(any(), any(), any(), any(), any(), any(), any()) } answers { collections += "memory" }
            coEvery { it.validateStoredKey(any(), any(), any(), any(), any()) } returns KeyValidationResult(valid = true)
        }
        private val vectors = mockk<EngineVectorsClient> {
            coEvery { reembed(any(), any()) } answers { collections += "everything"; EngineReply(202, "{}") }
        }
        private val profiles = mockk<CustomerProfileRepository>(relaxed = true).also {
            coEvery { it.getAIConfigPreferences(ada) } returns AIConfigPreferences(indexChats = true)
        }
        private val sequence = BuildSyncSequenceRepository(ddb, logger)
        val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence)
        val chats = ConversationIndexingService(conversations, profiles, entitlements, VectorSyncPendingRepository(ddb, logger), encoding, engine, scope)
        private val memoryRows = MemoryRepository(ddb, logger, EntityVersionRepository(ddb, logger), MemoryOpLog(ddb, sequence))
        val memories = MemoryService(
            memoryRows, mockk(), MemoryVectorService(memoryRows, profiles, engine, mockk(relaxed = true), entitlements), mockk(), mockk(), mockk(), scope,
        )
        val items = InstructionsStack(ddb, path, encoding)
        val keys = CustomerCredentialsService(
            mockk(relaxed = true) { coEvery { encrypt(any(), any()) } returns "cipher" }, CustomerCredentialsRepository(ddb, logger), mockk(relaxed = true),
            encoding, engine, mockk(relaxed = true), scope, mockk(relaxed = true), entitlementsThatRefresh(),
            accountEmbeddingModel = mockk<AccountEmbeddingModelService> {
                coEvery { resolve(ada) } returns AccountEmbeddingModel(EmbeddingVendor.VOYAGE, "voyage-4-large")
            },
            engineVectors = vectors,
        )

        private fun entitlementsThatRefresh() = mockk<com.genflowly.service.CustomerEntitlementService>(relaxed = true).also {
            io.mockk.every { it.indexEmbeds } returns path.byTheIndex
        }

        private fun told(event: IndexEvent) {
            index += event.kind?.wire?.replace("conversation", "exchange") ?: "everything"
        }

        /** What [save] had embedded, by the collections' side and by the index's. */
        suspend fun saving(save: suspend Stage.() -> Unit): Pair<Set<String>, Set<String>> {
            settled(); collections.clear(); index.clear()
            save()
            settled()
            return collections.toSet() to index.toSet()
        }

        private suspend fun settled() {
            scope.coroutineContext[Job]!!.children.toList().joinAll()
            items.backgroundWorkDone()
        }

        suspend fun exchange(chat: String) {
            conversations.createConversation(Conversation(conversationId = chat, customerId = ada, client = "REACT_APP"))
            conversations.createMessage(message(chat, "q", "user", 1))
            conversations.createMessage(message(chat, "a", "assistant", 2))
            chats.indexExchangeAsync(ada, chat, "REACT_APP", text, "a", token)
        }

        suspend fun copies(chat: String) {
            conversations.createConversation(Conversation(conversationId = chat, customerId = ada, client = "REACT_APP"))
            conversations.createCopies(ada, listOf(message(chat, "q", "user", 1), message(chat, "a", "assistant", 2)))
            chats.indexCopiesAsync(ada, chat, "REACT_APP", listOf("q" to "a"), token)
        }

        private fun message(chat: String, id: String, role: String, sequence: Int) = Message(
            messageId = id, conversationId = chat, text = text, client = "REACT_APP", role = role, customerId = ada, systemPrompt = "",
            aiConfig = listOf(AIConfig(AIVendor.CLAUDE, "claude-haiku")), previousMessageId = "", sequence = sequence,
        )

        suspend fun newVersion(type: VersionedType, id: String, snapshot: kotlinx.serialization.json.JsonElement) {
            val draft = items.versioning.saveDraft(ada, type, id, SaveDraftRequest(1, snapshot = snapshot))
            items.versioning.commit(ada, type, id, CommitRequest(checkNotNull(draft.draft).rev), token)
        }
    }

    private fun embeddedOnce(kind: String, save: suspend Stage.() -> Unit) = runBlocking {
        for (byTheIndex in listOf(false, true)) {
            setUp()
            val (collections, index) = Stage(byTheIndex).saving(save)
            assertEquals(if (byTheIndex) emptySet() else setOf(kind), collections, "into the collections, by the index: $byTheIndex")
            assertEquals(if (byTheIndex) setOf(kind) else emptySet(), index, "by the index: $byTheIndex")
        }
    }

    @Test fun `an exchange`() = embeddedOnce("exchange") { exchange("C1") }

    @Test fun `the exchanges of a copied chat`() = embeddedOnce("exchange") { copies("C2") }

    @Test fun `a new memory`() = embeddedOnce("memory") { memories.createMemory(ada, CreateMemoryRequest(text = text, kind = MemoryKind.CORE)) }

    @Test fun `a memory's new text`() = editedOnce("memory", { memories.createMemory(ada, CreateMemoryRequest(text = text, kind = MemoryKind.CORE)).memoryId }) { id ->
        memories.editMemory(ada, id, EditMemoryRequest(text = "$text Edited.", baseVersion = 1))
    }

    @Test fun `a new part`() = embeddedOnce("part") { items.parts.createPart(ada, "Citations", text, bearerToken = token) }

    @Test fun `a part's new version`() = editedOnce("part", { items.parts.createPart(ada, "Citations", text, bearerToken = token).id }) { id ->
        newVersion(VersionedType.PART, id, PartSnapshot("Citations", "$text Edited.").toJson())
    }

    @Test fun `a new instruction and its new version`() {
        embeddedOnce("instruction") { items.instructions.createInstruction(ada, "Tone", text, null, bearerToken = token) }
        editedOnce("instruction", { items.instructions.createInstruction(ada, "Tone", text, null, bearerToken = token).id }) { id ->
            items.instructions.createInstruction(ada, "Tone", "$text Edited.", id, bearerToken = token)
        }
    }

    @Test fun `an embedding key`() = embeddedOnce("everything") { keys.validateAndStoreEmbeddingKey(ada, EmbeddingVendor.VOYAGE, "a-key") }

    @Test fun `an OpenAI key, which embeds too`() = embeddedOnce("everything") { keys.validateAndStoreVendorKey(ada, AIVendor.OPENAI, "a-key") }

    private fun editedOnce(kind: String, make: suspend Stage.() -> String, edit: suspend Stage.(String) -> Unit) {
        lateinit var id: String
        runBlocking {
            for (byTheIndex in listOf(false, true)) {
                setUp()
                val stage = Stage(byTheIndex)
                stage.saving { id = make() }
                val (collections, index) = stage.saving { edit(id) }
                assertEquals(if (byTheIndex) emptySet() else setOf(kind), collections, "into the collections, by the index: $byTheIndex")
                assertEquals(if (byTheIndex) setOf(kind) else emptySet(), index, "by the index: $byTheIndex")
            }
        }
    }

    /** A call that isn't here has a text embedded a second time where the index is on: have it ask [com.genflowly.service.EmbeddingPath], then add it. */
    @Test
    fun `every call that has a text embedded into the collections is known`() {
        val calls = Regex("""\.(encodeConversation|encodeInstruction|encodePart|encodeMemory|encodeMemoryVector|encodeConversationVector|ensureCollections|reembed)\(|vectors\.(upsert)\(""")
        val found = File("src/main/kotlin").walk().filter { it.extension == "kt" }.flatMap { file ->
            val code = file.readText()
            calls.findAll(code).map { "${file.name} ${it.groupValues[1] + it.groupValues[2]}" }.toList().also { made ->
                if (made.isNotEmpty()) assertEquals(true, listOf("embedsIntoCollections", "indexEmbeds", "byTheIndex").any { it in code }, "${file.name} asks which path the stage takes")
            }
        }.sorted().toList()
        assertEquals(
            listOf(
                "ConversationIndexingService.kt encodeConversation", "ConversationIndexingService.kt encodeConversationVector",
                "ConversationIndexingService.kt ensureCollections", "CustomerCredentialsService.kt ensureCollections", "CustomerCredentialsService.kt reembed",
                "InstructionService.kt encodeInstruction", "MemoryVectorService.kt encodeMemoryVector", "PartService.kt encodePart",
                "VectorSyncActivity.kt upsert", "VectorSyncActivity.kt upsert",
            ), found,
        )
    }
}
