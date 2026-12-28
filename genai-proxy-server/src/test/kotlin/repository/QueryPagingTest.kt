package com.genflowly.repository

import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.toList
import com.genflowly.DynamoDBConstants
import com.genflowly.SYSTEM_SCOPE
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionedType
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DeleteItemResponse
import software.amazon.awssdk.services.dynamodb.model.ProvisionedThroughputExceededException
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Reads that promise every row (UA-794), or the first few that match
 * (UA-795), over a client that serves them in two pages: the second page is
 * served only to a query that starts at the first one's key, so a row of it
 * in the result proves the read went on.
 */
class QueryPagingTest {

    private val client = mockk<DynamoDbClient>()
    private val logger = mockk<KLogger>(relaxed = true)
    private val queries: MutableList<QueryRequest> = java.util.Collections.synchronizedList(mutableListOf())
    private val deletes = mutableListOf<DeleteItemRequest>()

    private val firstPageEnd = mapOf("page" to s("1"))
    private val throttled = ProvisionedThroughputExceededException.builder().message("slow down").build()

    private fun s(v: String): AttributeValue = AttributeValue.builder().s(v).build()
    private fun n(v: Int): AttributeValue = AttributeValue.builder().n(v.toString()).build()

    private fun twoPages(first: Map<String, AttributeValue>, second: Map<String, AttributeValue>) =
        serve(first) { QueryResponse.builder().items(second).build() }

    private fun serve(first: Map<String, AttributeValue>, secondPage: () -> QueryResponse) {
        every { client.query(capture(queries)) } answers {
            when (val start = firstArg<QueryRequest>().exclusiveStartKey()) {
                emptyMap<String, AttributeValue>() -> QueryResponse.builder().items(first).lastEvaluatedKey(firstPageEnd).build()
                firstPageEnd -> secondPage()
                else -> error("no page starts at $start")
            }
        }
    }

    private fun recordDeletes() {
        every { client.deleteItem(capture(deletes)) } returns DeleteItemResponse.builder().build()
    }

    // ─── Conversations ────────────────────────────────────────────────────────

    private fun messageRow(id: String, sequence: Int) = mapOf(
        "conversationId" to s("conv-1"), "messageId" to s(id), "sequence" to n(sequence), "client" to s("REACT_APP"),
        "role" to s("user"), "text" to s("hello"), "systemPrompt" to s(""), "customerId" to s("CU-1"),
        "aiConfig" to AttributeValue.builder().l(emptyList()).build(),
    )

    @Test
    fun `opening a conversation reads every page`() = runTest {
        twoPages(messageRow("m1", 0), messageRow("m2", 1))

        val messages = ConversationRepository(client, logger, mockk()).messagesToOpen("conv-1").toList()

        assertEquals(listOf("m1" to 0, "m2" to 1), messages.map { it.messageId to it.sequence })
    }

    @Test
    fun `every page of messages is bounded by its rows too, whichever read asks for it`() = runTest {
        twoPages(messageRow("m1", 0), messageRow("m2", 1))
        val conversations = ConversationRepository(client, logger, mockk())

        conversations.messagesToOpen("conv-1").toList()
        conversations.getMessageIndex("conv-1")
        conversations.getMessageIndex("conv-1", sizedFor = "CU-1")
        conversations.forEachText("conv-1", "CU-1") {}
        conversations.getTurnResponses("conv-1", "m1", "CU-1")
        conversations.getLearnedFactsNaming("conv-1", "MEM#1", "CU-1")
        every { client.query(capture(queries)) } returns QueryResponse.builder().items(messageRow("m1", 0)).build()
        conversations.getMessagesPage("conv-1", null, 1_000_000, 1_000_000, {}, consistent = false) { it }

        assertEquals(List(13) { 1000 }, queries.map { it.limit() })
    }

    // ─── Instructions ─────────────────────────────────────────────────────────

    private val instructions = InstructionRepository(client, logger)

    private fun instructionRow(version: Int) = mapOf("instructionId" to s("INS-1"), "creator" to s("CU-1"), "version" to n(version))

    @Test
    fun `every version and the newest of a creator's instructions read every page`() = runTest {
        twoPages(instructionRow(1), instructionRow(2))

        assertEquals(listOf(1, 2), instructions.versionsBy("CU-1").map { it.version }.toList())
        assertEquals(listOf("INS-1" to 2), instructions.headsBy("CU-1").map { it.id to it.version })
    }

    @Test
    fun `getRecentlyUsedInstructionIds ranks the rows of every page before it takes the newest`() = runTest {
        fun use(id: String, at: String) = mapOf("customerId" to s("CU-1"), "instructionId" to s(id), "lastUsedAt" to s(at))
        twoPages(use("INS-old", "2026-01-01T00:00:00Z"), use("INS-new", "2026-12-01T00:00:00Z"))

        assertEquals(listOf("INS-new", "INS-old"), instructions.getRecentlyUsedInstructionIds("CU-1", 5))
        assertEquals(listOf("INS-new"), instructions.getRecentlyUsedInstructionIds("CU-1", 1))
    }

    @Test
    fun `deleteInstruction deletes the versions of every page`() = runTest {
        twoPages(instructionRow(1), instructionRow(2))
        recordDeletes()

        instructions.deleteInstruction("INS-1")

        assertEquals(
            listOf(1, 2).map { mapOf("instructionId" to s("INS-1"), "version" to n(it)) },
            deletes.map { it.key() }
        )
    }

    @Test
    fun `deleteInstruction deletes nothing and throws when a page can't be read`() = runTest {
        serve(instructionRow(1)) { throw throttled }
        recordDeletes()

        assertFailsWith<ProvisionedThroughputExceededException> { instructions.deleteInstruction("INS-1") }
        assertEquals(emptyList(), deletes)
    }

    @Test
    fun `deleteInstruction stops and throws at the delete that fails, on a later page too`() = runTest {
        twoPages(instructionRow(1), instructionRow(2))
        every { client.deleteItem(capture(deletes)) } returns DeleteItemResponse.builder().build() andThenThrows throttled

        assertFailsWith<ProvisionedThroughputExceededException> { instructions.deleteInstruction("INS-1") }
        assertEquals(listOf(n(1), n(2)), deletes.map { it.key()["version"] })
    }

    // ─── Shares ───────────────────────────────────────────────────────────────

    private val shares = ShareRepository(client, logger)

    private fun entityShare(id: String, with: String) =
        mapOf("sharedWithCustomerId" to s(with), "instructionId" to s(id), "role" to s("VIEW"))

    private fun conversationShare(id: String, with: String) =
        mapOf("sharedWithCustomerId" to s(with), "conversationId" to s(id), "role" to s("VIEW"))

    @Test
    fun `itemsSharedWith reads every page`() = runTest {
        twoPages(entityShare("INS-1", "CU-1"), entityShare("INS-2", "CU-1"))

        assertEquals(
            listOf("INS-1" to ShareRole.VIEW, "INS-2" to ShareRole.VIEW),
            shares.itemsSharedWith("CU-1", "INS-").map { it.id to it.role }.toList()
        )
    }

    @Test
    fun `getSharesForEntity reads every page`() = runTest {
        twoPages(entityShare("INS-1", "CU-1"), entityShare("INS-1", "CU-2"))

        assertEquals(listOf("CU-1" to ShareRole.VIEW, "CU-2" to ShareRole.VIEW), shares.getSharesForEntity("INS-1"))
    }

    @Test
    fun `getSharedConversationIdsForCustomer reads every page`() = runTest {
        twoPages(conversationShare("conv-1", "CU-1"), conversationShare("conv-2", "CU-1"))

        assertEquals(
            listOf("conv-1" to ShareRole.VIEW, "conv-2" to ShareRole.VIEW),
            shares.getSharedConversationIdsForCustomer("CU-1")
        )
    }

    @Test
    fun `getSharesForConversation reads every page`() = runTest {
        twoPages(conversationShare("conv-1", "CU-1"), conversationShare("conv-1", "CU-2"))

        assertEquals(listOf("CU-1" to ShareRole.VIEW, "CU-2" to ShareRole.VIEW), shares.getSharesForConversation("conv-1"))
    }

    @Test
    fun `unshareAllConversationWithCustomer removes the shares of every page`() = runTest {
        twoPages(conversationShare("conv-1", "CU-1"), conversationShare("conv-1", "PUBLIC"))
        recordDeletes()

        shares.unshareAllConversationWithCustomer("conv-1")

        assertEquals(
            listOf("CU-1", "PUBLIC").map { mapOf("sharedWithCustomerId" to s(it), "conversationId" to s("conv-1")) },
            deletes.map { it.key() }
        )
    }

    @Test
    fun `unshareAllConversationWithCustomer throws when a page can't be read or a share can't be removed`() = runTest {
        serve(conversationShare("conv-1", "CU-1")) { throw throttled }
        recordDeletes()
        assertFailsWith<ProvisionedThroughputExceededException> { shares.unshareAllConversationWithCustomer("conv-1") }
        assertEquals(emptyList(), deletes)

        twoPages(conversationShare("conv-1", "CU-1"), conversationShare("conv-1", "CU-2"))
        every { client.deleteItem(capture(deletes)) } returns DeleteItemResponse.builder().build() andThenThrows throttled
        assertFailsWith<ProvisionedThroughputExceededException> { shares.unshareAllConversationWithCustomer("conv-1") }
        assertEquals(listOf(s("CU-1"), s("CU-2")), deletes.map { it.key()["sharedWithCustomerId"] })
    }

    // ─── Agents ───────────────────────────────────────────────────────────────

    private val graphs = GraphRepository(client, logger)

    private val graphReads: Map<String, suspend () -> List<Map<String, AttributeValue>>> = mapOf(
        "nodePages" to { graphs.nodePages("CU-1").toList().flatten() },
        "getCustomerGraphNodeVersions" to { graphs.getCustomerGraphNodeVersions("NOD-1") },
        "graphPages" to { graphs.graphPages("CU-1").toList().flatten() },
        "getCustomerGraphVersions" to { graphs.getCustomerGraphVersions("GRP-1") },
    )

    @Test
    fun `the agent and step lists and their versions read every page`() = runTest {
        val rows = listOf(mapOf("version" to n(2)), mapOf("version" to n(1)))
        twoPages(rows[0], rows[1])

        assertEquals(graphReads.mapValues { rows }, graphReads.mapValues { (_, read) -> read() })
    }

    @Test
    fun `the agent and step lists fail, and their versions stay empty, when a page can't be read`() = runTest {
        serve(mapOf("version" to n(2))) { throw throttled }

        for ((name, read) in graphReads) {
            if (name.endsWith("Pages")) assertFailsWith<ProvisionedThroughputExceededException>(name) { read() }
            else assertEquals(emptyList(), read(), name)
        }
    }

    // ─── Credentials, keys and tools ──────────────────────────────────────────

    private val credentials = CustomerCredentialsRepository(client, logger)

    @Test
    fun `getCustomerVendorItems reads every page and leaves out a staged key on any of them`() = runTest {
        val openAi = mapOf("customerId" to s("CU-1"), "aiVendor" to s("OPENAI"))
        val claude = mapOf("customerId" to s("CU-1"), "aiVendor" to s("CLAUDE"))
        val staged = mapOf("customerId" to s("CU-1"), "aiVendor" to s("OPENAI#PENDING"))
        serve(claude) { QueryResponse.builder().items(openAi, staged).build() }

        assertEquals(listOf(claude, openAi), credentials.getCustomerVendorItems("CU-1"))
    }

    @Test
    fun `listCustomerToolCredentials reads every page`() = runTest {
        val rows = listOf("TAVILY", "mcp:github").map { mapOf("customerId" to s("CU-1"), "toolType" to s(it)) }
        twoPages(rows[0], rows[1])

        assertEquals(rows, credentials.listCustomerToolCredentials("CU-1"))
    }

    @Test
    fun `listCustomerTools reads every page`() = runTest {
        fun tool(name: String) = mapOf("customerId" to s("CU-1"), "name" to s(name))
        twoPages(tool("docs"), tool("weather"))

        assertEquals(listOf("docs", "weather"), CustomerToolsRepository(client, logger).listCustomerTools("CU-1").map { it.name })
    }

    @Test
    fun `queryDeveloperApiKeysByCustomer reads every page`() = runTest {
        val rows = listOf("hash-1", "hash-2").map { mapOf("customerId" to s("CU-1"), "keyHash" to s(it)) }
        twoPages(rows[0], rows[1])

        assertEquals(rows, DeveloperApiKeyRepository(client, logger).queryDeveloperApiKeysByCustomer("CU-1"))
    }

    // ─── Shared settings and profiles ─────────────────────────────────────────

    @Test
    fun `listMapEntries reads every page`() = runTest {
        fun entry(type: String) = mapOf("scope" to s(SYSTEM_SCOPE), "requestType" to s(type), "graphId" to s("GRP-1"))
        twoPages(entry("INSTRUCTION_PERSONA"), entry("NOTE_TITLE"))

        val entries = RequestAgentMapRepository(client, logger).listMapEntries(SYSTEM_SCOPE)

        assertEquals(listOf("INSTRUCTION_PERSONA", "NOTE_TITLE"), entries.map { it.requestType })
    }

    @Test
    fun `getRates reads every page`() = runTest {
        fun rate(key: String, usd: String) =
            mapOf("category" to s("vector_db"), "rateKey" to s(key), "usdRate" to AttributeValue.builder().n(usd).build())
        twoPages(rate("read", "0.1"), rate("write", "0.2"))

        assertEquals(mapOf("read" to 0.1, "write" to 0.2), UsageRateCardRepository(client, logger).getRates("vector_db"))
    }

    @Test
    fun `findLatestDatedVariant finds a dated model behind a page of others`() = runTest {
        fun model(id: String) = mapOf("aiVendor" to s("CLAUDE"), "model" to s(id))
        twoPages(model("claude-opus-4-5-preview"), model("claude-opus-4-5-20251101"))

        val entry = ModelCatalogRepository(client, logger).findLatestDatedVariant("CLAUDE", "claude-opus-4-5")

        assertEquals("claude-opus-4-5-20251101", entry?.model)
    }

    @Test
    fun `queryCustomerProfileBySub prefers the web app's profile on any page`() = runTest {
        fun profile(app: String) = mapOf("sub" to s("auth0|1"), "client" to s(app))
        twoPages(profile("ADMIN_PANEL"), profile("REACT_APP"))

        assertEquals(profile("REACT_APP"), CustomerProfileRepository(client, logger).queryCustomerProfileBySub("auth0|1"))
    }

    // ─── Lists that paged by hand ─────────────────────────────────────────────

    @Test
    fun `getProjects reads every page`() = runTest {
        fun project(id: String) = mapOf(
            "customerId" to s("CU-1"), DynamoDBConstants.PROJECT_ID_KEY to s(id), DynamoDBConstants.PROJECT_NAME_KEY to s("Project $id")
        )
        twoPages(project("PRJ-1"), project("PRJ-2"))

        assertEquals(listOf("PRJ-1", "PRJ-2"), ProjectRepository(client, logger).getProjects("CU-1").map { it.projectId })
    }

    @Test
    fun `listHelpers reads every page`() = runTest {
        fun helper(id: String) = mapOf("customerId" to s("CU-1"), "helperId" to s(id), "name" to s("Helper $id"))
        twoPages(helper("HLP-1"), helper("HLP-2"))

        assertEquals(listOf("HLP-1", "HLP-2"), HelperRepository(client, logger).listHelpers("CU-1").map { it.id })
    }

    // ─── The first rows that match ────────────────────────────────────────────

    private fun versionRow(version: Int) = mapOf("version" to n(version), "customerId" to s("CU-1"), "reason" to s("COMMIT"))

    @Test
    fun `listVersions reads on until it has as many as asked`() = runTest {
        serve(versionRow(9)) { QueryResponse.builder().items(versionRow(8), versionRow(7)).lastEvaluatedKey(mapOf("page" to s("2"))).build() }

        val versions = EntityVersionRepository(client, logger).listVersions(VersionedType.AGENT, "GRP-1", before = 10, limit = 3)

        assertEquals(listOf(9, 8, 7), versions.map { it.version })
        assertEquals(listOf(3, 2), queries.map { it.limit() })
    }

    @Test
    fun `getDefaultCustomerGraph finds the default behind a page without one`() = runTest {
        val default = mapOf("graphId" to s("GRP-21"), "isDefault" to AttributeValue.builder().bool(true).build())
        every { client.query(capture(queries)) } answers {
            if (firstArg<QueryRequest>().hasExclusiveStartKey()) QueryResponse.builder().items(default).lastEvaluatedKey(mapOf("page" to s("2"))).build()
            else QueryResponse.builder().items(emptyList()).lastEvaluatedKey(firstPageEnd).build()
        }

        assertEquals(default, graphs.getDefaultCustomerGraph("SYSTEM"))
        assertEquals(listOf(null, null), queries.map { it.limit() })
    }

    @Test
    fun `getDefaultCustomerGraph is null when a page can't be read`() = runTest {
        every { client.query(any<QueryRequest>()) } returns
            QueryResponse.builder().items(emptyList()).lastEvaluatedKey(firstPageEnd).build() andThenThrows throttled

        assertNull(graphs.getDefaultCustomerGraph("SYSTEM"))
    }

    // ─── User search ──────────────────────────────────────────────────────────

    /** Usernames ada-0, ada-1, … served ten to a page without end; those in [discoverable] can be found. */
    private fun usernames(discoverable: Set<Int>) {
        every { client.query(capture(queries)) } answers {
            val request = firstArg<QueryRequest>()
            if (request.tableName() == DynamoDBConstants.USERNAME_LOOKUP_TABLE) {
                val from = request.exclusiveStartKey()["n"]?.n()?.toInt() ?: 0
                val rows = (from until from + request.limit()).map { mapOf("username" to s("ada-$it"), "customerId" to s("CU-$it")) }
                QueryResponse.builder().items(rows).lastEvaluatedKey(mapOf("n" to n(from + request.limit()))).build()
            } else {
                val id = request.expressionAttributeValues().getValue(":cid").s()
                QueryResponse.builder().items(
                    mapOf(
                        "customerId" to s(id), "username" to s("ada"),
                        "isDiscoverable" to AttributeValue.builder().bool(id.removePrefix("CU-").toInt() in discoverable).build()
                    )
                ).build()
            }
        }
    }

    private suspend fun search(excluded: Set<String> = emptySet()) =
        CustomerProfileRepository(client, logger).searchByUsername("ada", excluded).map { it.customerId }

    private fun usernamePages() = queries.count { it.tableName() == DynamoDBConstants.USERNAME_LOOKUP_TABLE }

    @Test
    fun `searchByUsername reads on past users who can't be found, and stops at five`() = runTest {
        usernames(discoverable = setOf(3, 14, 15, 22, 23, 24, 25))

        assertEquals(listOf("CU-3", "CU-14", "CU-22", "CU-23", "CU-24"), search(excluded = setOf("CU-15")))
        assertEquals(3, usernamePages())
    }

    @Test
    fun `searchByUsername gives up after ten pages`() = runTest {
        usernames(discoverable = setOf(100))

        assertEquals(emptyList(), search())
        assertEquals(10, usernamePages())
    }

    @Test
    fun `searchByUsername reads a page's profiles at once`() = runTest {
        val reading = AtomicInteger()
        val most = AtomicInteger()
        every { client.query(any<QueryRequest>()) } answers {
            val request = firstArg<QueryRequest>()
            if (request.tableName() == DynamoDBConstants.USERNAME_LOOKUP_TABLE) {
                QueryResponse.builder().items((0 until 10).map { mapOf("username" to s("ada-$it"), "customerId" to s("CU-$it")) }).build()
            } else {
                most.accumulateAndGet(reading.incrementAndGet(), ::maxOf)
                Thread.sleep(50)
                reading.decrementAndGet()
                QueryResponse.builder().items(listOf(mapOf("customerId" to request.expressionAttributeValues().getValue(":cid"), "username" to s("ada")))).build()
            }
        }

        assertEquals(emptyList(), search())
        assertTrue(most.get() > 1, "${most.get()} at once")
    }
}
