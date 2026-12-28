package com.genflowly.service

import com.genflowly.DynamoDBConstants.CUSTOMER_MEMORY_TABLE
import com.genflowly.DynamoDBConstants.MEMORY_ITEM_PREFIX
import com.genflowly.activity.memory.registerMemoryRoutes
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.di.AppScope
import com.genflowly.messages.ListRefusedException
import com.genflowly.messages.MemoryMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.GetMemoriesResponse
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemorySourceType
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.MemoryChangeCause
import com.genflowly.repository.MemoryRepository
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.mockk
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag

/** A memory is 500 characters at most, an account may learn any number of them: what one list may take. */
@Tag("contract")
class MemoryListLimitsTest {
    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("MemoryListLimitsTest")
    private val reads = ConversationReads(ConversationLimits(readHeapBytes = 600_000, wait = 50.milliseconds))
    private val memories = MemoryRepository(ddb, logger, EntityVersionRepository(ddb, logger))
    private val service = MemoryService(memories, mockk(), mockk(relaxed = true), mockk(relaxed = true), mockk(), mockk(), AppScope(), reads)

    private val ada = "CU-ada"
    private val bob = "CU-bob"

    @BeforeEach
    fun setUp() {
        ItemLists.recreateTables()
        DynamoDbLocal.recreate(CUSTOMER_MEMORY_TABLE)
    }

    private suspend fun learn(owner: String, count: Int) = repeat(count) {
        memories.createMemory(
            owner, "$owner knows $it ".padEnd(490, 'x'), listOf(MemoryPlacement(null, MemoryKind.CORE)), null, MemorySourceType.USER, null,
            MemoryChangeCause(MemoryChangeType.ADDED_BY_YOU), memoryId = "$MEMORY_ITEM_PREFIX$owner-$it", at = "2026-12-01T00:00:%02dZ".format(it % 60),
        )
    }

    private fun list(caller: String, check: suspend (HttpResponse) -> Unit) = testApplication {
        install(ContentNegotiation) { json() }
        install(Authentication) { bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } } }
        routing { registerMemoryRoutes(service, mockk(relaxed = true), mockk(relaxed = true), reads) }
        check(client.get("/api/v1/memories") { bearerAuth(caller) })
        assertEquals(0L, reads.inUse, "nothing stays held")
    }

    @Test
    fun `a customer's own memories are listed whole within the limit, and past it refused with a code`() = runBlocking<Unit> {
        learn(ada, 50)
        learn(bob, 700)

        list(ada) { response ->
            assertEquals(HttpStatusCode.OK, response.status)
            val listed = Json { ignoreUnknownKeys = true }.decodeFromString<GetMemoriesResponse>(response.bodyAsText()).memories
            assertEquals(50, listed.size)
            assertTrue(listed.all { it.text.startsWith(ada) })
            assertEquals(listed.map { it.updatedAt }.sortedDescending(), listed.map { it.updatedAt })
        }
        list(bob) { response ->
            assertEquals(HttpStatusCode.PayloadTooLarge, response.status)
            assertEquals("MEMORIES_TOO_LARGE", Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]!!.jsonPrimitive.content)
        }
        val e = assertFailsWith<ListRefusedException> { service.getMemories(bob) }
        assertEquals(MemoryMessage.MEMORIES_TOO_LARGE, e.serverMessage)
        assertEquals("$bob knows 3 ", service.getMemory(bob, "$MEMORY_ITEM_PREFIX$bob-3").text.trimEnd('x'), "each still opens on its own")
    }

    @Test
    fun `a list is refused for now while other answers hold the memory`() = runBlocking<Unit> {
        learn(ada, 2)
        val full = ConversationReads(ConversationLimits(readHeapBytes = 600_000, budgetBytes = 1, clientBudgetBytes = 1, wait = 50.milliseconds))
        val service = MemoryService(memories, mockk(), mockk(relaxed = true), mockk(relaxed = true), mockk(), mockk(), AppScope(), full)
        full.leased(bob) {
            full.current()!!.hold(8L * 1024 * 1024)
            testApplication {
                install(ContentNegotiation) { json() }
                install(Authentication) { bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } } }
                routing { registerMemoryRoutes(service, mockk(relaxed = true), mockk(relaxed = true), full) }
                val response = client.get("/api/v1/memories") { bearerAuth(ada) }
                assertEquals(HttpStatusCode.ServiceUnavailable, response.status)
                assertEquals("2", response.headers[HttpHeaders.RetryAfter])
            }
        }
    }

    @Test
    fun `memories are read on from the one named, and only the customer's`() = runBlocking<Unit> {
        learn(ada, 5)
        learn(bob, 2)
        val seen = mutableListOf<String>()
        memories.memories(ada, after = "$MEMORY_ITEM_PREFIX$ada-2").collect { seen += it.memoryId }
        assertEquals(listOf("$MEMORY_ITEM_PREFIX$ada-3", "$MEMORY_ITEM_PREFIX$ada-4"), seen)
    }
}
