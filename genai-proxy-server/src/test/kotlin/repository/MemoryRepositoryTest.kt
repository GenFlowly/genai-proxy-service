package com.genflowly.repository

import com.genflowly.models.api.CustomerMemory
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemorySourceType
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.CancellationReason
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DeleteItemResponse
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemResponse
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import software.amazon.awssdk.services.dynamodb.paginators.QueryIterable
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsResponse
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Every memory change is one transaction: the memory row and its next
 * version in EntityVersions. Writes are conditioned on the version read, so a
 * stale read can't overwrite a newer change, and a memory from before
 * versions has its change log moved into versions the first time it changes.
 */
class MemoryRepositoryTest {

    private val client = mockk<DynamoDbClient>()
    private val repo = MemoryRepository(client, KotlinLogging.logger {}, EntityVersionRepository(client, KotlinLogging.logger {}))
    private val transaction = slot<TransactWriteItemsRequest>()

    private fun acceptTransactions() {
        every { client.transactWriteItems(capture(transaction)) } returns TransactWriteItemsResponse.builder().build()
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private fun tracked(version: Int = 2, rev: Long = 5) = CustomerMemory(
        memoryId = "MEM#u1", text = "Prefers short answers.", kind = MemoryKind.CORE,
        sourceType = MemorySourceType.CONVERSATION, sourceId = "CONV1", createdAt = "2026-09-19T16:44:00Z",
        updatedAt = "t", placements = listOf(MemoryPlacement(null, MemoryKind.CORE)),
        version = version, tracked = true, versioned = true, rev = rev
    )

    private fun details(put: Put) = put.item()["details"]!!.m().mapValues { it.value.s() }

    @Test
    fun `creating a memory writes it and its version 1 together, with what it was learned from`() = runTest {
        acceptTransactions()

        val memory = repo.createMemory(
            "CU1", "Report is due Dec 12.", listOf(MemoryPlacement("PRJa", MemoryKind.EPISODIC)), "project",
            MemorySourceType.CONVERSATION, "CONV1",
            MemoryChangeCause(MemoryChangeType.LEARNED, MemorySourceType.CONVERSATION, "CONV1", "M2", reason = "States the deadline", runId = "RUN1")
        )

        val (row, version) = transaction.captured.transactItems().map { it.put() }
        assertEquals("attribute_not_exists(memoryId)", row.conditionExpression())
        assertEquals(mapOf("PRJa" to s("EPISODIC")), row.item()["placements"]!!.m())
        assertEquals("1", row.item()["version"]!!.n())
        assertEquals("VERSIONS", row.item()["history"]!!.s())
        assertEquals("EntityVersions", version.tableName())
        assertEquals("MEMORY#${memory.memoryId}", version.item()["entityKey"]!!.s())
        assertEquals("V#0000000001", version.item()["versionKey"]!!.s())
        assertEquals("LEARNED" to "System", version.item()["reason"]!!.s() to version.item()["authorId"]!!.s())
        assertEquals(
            mapOf(
                "change" to "LEARNED", "sourceType" to "CONVERSATION", "conversationId" to "CONV1",
                "messageId" to "M2", "why" to "States the deadline", "runId" to "RUN1",
            ),
            details(version),
        )
        assertEquals(
            MemorySnapshot("Report is due Dec 12.", listOf(MemoryPlacement("PRJa", MemoryKind.EPISODIC))),
            MemorySnapshot.decode(version.item()["snapshot"]!!.s()),
        )
    }

    @Test
    fun `an edit saves the next version only if no newer one exists`() = runTest {
        acceptTransactions()

        assertTrue(repo.updateMemoryText("CU1", tracked(version = 2), "Prefers concise answers.", MemoryChangeCause(MemoryChangeType.EDITED_BY_YOU)))

        val (update, version) = transaction.captured.transactItems()
        assertEquals("#version = :base AND #history = :versions", update.update().conditionExpression())
        assertEquals("2" to "3", update.update().expressionAttributeValues()[":base"]!!.n() to update.update().expressionAttributeValues()[":nv"]!!.n())
        assertEquals("Prefers concise answers.", update.update().expressionAttributeValues()[":text"]!!.s())
        assertEquals("V#0000000003", version.put().item()["versionKey"]!!.s())
        assertEquals("COMMITTED" to "CU1", version.put().item()["reason"]!!.s() to version.put().item()["authorId"]!!.s())
        assertEquals("Prefers concise answers.", MemorySnapshot.decode(version.put().item()["snapshot"]!!.s())!!.text)
    }

    @Test
    fun `with an operation log, a change writes its sync operation in the same numbered transaction`() = runTest {
        val sequence = mockk<BuildSyncSequenceRepository>()
        var items: List<TransactWriteItem> = emptyList()
        coEvery { sequence.allocate("CU1", any()) } coAnswers { items = secondArg<(Long) -> List<TransactWriteItem>>()(7); 7L }
        val logged = MemoryRepository(client, KotlinLogging.logger {}, EntityVersionRepository(client, KotlinLogging.logger {}), ops = MemoryOpLog(client, sequence, KotlinLogging.logger {}))
        val opId = "MEMOP#1766570400000#3f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a01"

        assertTrue(logged.updateMemoryText("CU1", tracked(version = 2), "Prefers concise answers.", MemoryChangeCause(MemoryChangeType.EDITED_BY_YOU), at = "2026-12-24T10:00:00Z", opId = opId))

        val (update, version, op) = items
        assertEquals("2026-12-24T10:00:00Z", update.update().expressionAttributeValues()[":now"]!!.s())
        assertEquals("V#0000000003", version.put().item()["versionKey"]!!.s())
        assertEquals("CustomerMemory" to opId, op.put().tableName() to op.put().item()["memoryId"]!!.s())
        assertEquals("7" to "MEM#u1", op.put().item()["syncSeq"]!!.n() to op.put().item()["target"]!!.s())
        val stored = MemoryOp.json.decodeFromString(MemoryOp.serializer(), op.put().item()["opJson"]!!.s())
        assertEquals(
            MemoryOp(
                opId, MemoryOpKind.SET_TEXT, "MEM#u1", 3, MemoryChangeType.EDITED_BY_YOU, "2026-12-24T10:00:00Z",
                text = "Prefers concise answers.", placements = listOf(MemoryPlacement(null, MemoryKind.CORE)), kind = MemoryKind.CORE,
                previousText = "Prefers short answers.",
            ),
            stored,
        )
    }

    @Test
    fun `the first change to an old memory moves its change log into versions, then changes it`() = runTest {
        acceptTransactions()
        val puts = mutableListOf<PutItemRequest>()
        val deletes = mutableListOf<DeleteItemRequest>()
        every { client.queryPaginator(any<QueryRequest>()) } answers { QueryIterable(client, firstArg()) }
        every { client.query(any<QueryRequest>()) } returns QueryResponse.builder().items(
            mapOf(
                "memoryId" to s("MEMCHG#u1#2026-09-19T16:44:00Z#a"), "changeType" to s("LEARNED"), "createdAt" to s("2026-09-19T16:44:00Z"),
                "version" to AttributeValue.builder().n("1").build(), "text" to s("Likes long answers."), "conversationId" to s("CONV1"),
            ),
            mapOf(
                "memoryId" to s("MEMCHG#u1#2026-10-01T00:00:00Z#b"), "changeType" to s("EDITED_BY_YOU"), "createdAt" to s("2026-10-01T00:00:00Z"),
                "version" to AttributeValue.builder().n("2").build(), "text" to s("Prefers short answers."), "previousText" to s("Likes long answers."),
            ),
        ).build()
        every { client.putItem(capture(puts)) } returns PutItemResponse.builder().build()
        every { client.updateItem(any<UpdateItemRequest>()) } returns UpdateItemResponse.builder().build()
        every { client.deleteItem(capture(deletes)) } returns DeleteItemResponse.builder().build()

        assertTrue(
            repo.updateMemoryText(
                "CU1", tracked().copy(versioned = false), "Prefers concise answers.", MemoryChangeCause(MemoryChangeType.EDITED_BY_YOU)
            )
        )

        assertEquals(listOf("V#0000000001", "V#0000000002"), puts.map { it.item()["versionKey"]!!.s() })
        assertEquals(listOf("LEARNED", "COMMITTED"), puts.map { it.item()["reason"]!!.s() })
        assertEquals("Likes long answers.", MemorySnapshot.decode(puts[0].item()["snapshot"]!!.s())!!.text)
        assertEquals(listOf("MEMCHG#u1#2026-09-19T16:44:00Z#a", "MEMCHG#u1#2026-10-01T00:00:00Z#b"), deletes.map { it.key()["memoryId"]!!.s() })
        val (update, version) = transaction.captured.transactItems()
        assertEquals("2", update.update().expressionAttributeValues()[":base"]!!.n())
        assertEquals("V#0000000003", version.put().item()["versionKey"]!!.s())
    }

    @Test
    fun `a refused condition reports false instead of throwing`() = runTest {
        every { client.transactWriteItems(any<TransactWriteItemsRequest>()) } throws TransactionCanceledException.builder()
            .message("cancelled")
            .cancellationReasons(CancellationReason.builder().code("None").build(), CancellationReason.builder().code("ConditionalCheckFailed").build())
            .build()

        assertFalse(repo.updateMemoryText("CU1", tracked(), "x", MemoryChangeCause(MemoryChangeType.EDITED_BY_YOU)))
    }

    @Test
    fun `moving is a version that records where it moved from and to`() = runTest {
        acceptTransactions()

        assertTrue(
            repo.setPlacements(
                "CU1", tracked(version = 2), listOf(MemoryPlacement("PRJb", MemoryKind.CORE)),
                MemoryChangeCause(MemoryChangeType.MOVED),
                from = listOf(MemoryPlacement(null, MemoryKind.CORE)), to = listOf(MemoryPlacement("PRJb", MemoryKind.CORE))
            )
        )

        val (update, version) = transaction.captured.transactItems()
        assertEquals("#version = :base AND #history = :versions", update.update().conditionExpression())
        assertEquals("3", update.update().expressionAttributeValues()[":nv"]!!.n())
        assertEquals(mapOf("PRJb" to s("CORE")), update.update().expressionAttributeValues()[":p"]!!.m())
        assertEquals("MOVED", version.put().item()["reason"]!!.s())
        assertEquals(
            listOf("[{\"projectId\":null,\"kind\":\"CORE\"}]", "[{\"projectId\":\"PRJb\",\"kind\":\"CORE\"}]"),
            listOf(details(version.put())["from"], details(version.put())["to"]),
        )
    }

    @Test
    fun `an old memory without placements reads as Profile with its kind, untracked`() = runTest {
        every { client.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().item(
            mapOf(
                "customerId" to s("CU1"), "memoryId" to s("MEM#u1"), "text" to s("Lives in Lisbon."),
                "kind" to s("CORE"), "sourceType" to s("CONVERSATION"), "createdAt" to s("t"), "updatedAt" to s("t")
            )
        ).build()

        val memory = repo.getMemory("CU1", "MEM#u1")!!

        assertEquals(listOf(MemoryPlacement(null, MemoryKind.CORE)), memory.placements)
        assertEquals(1, memory.version)
        assertFalse(memory.tracked)
        assertEquals(0L, memory.rev)
    }

    @Test
    fun `placements read Profile first, then projects by id`() = runTest {
        every { client.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().item(
            mapOf(
                "customerId" to s("CU1"), "memoryId" to s("MEM#u1"), "text" to s("x"), "kind" to s("CORE"),
                "sourceType" to s("USER"), "createdAt" to s("t"), "updatedAt" to s("t"),
                "placements" to AttributeValue.builder().m(mapOf("PRJz" to s("CORE"), "PRJa" to s("EPISODIC"))).build(),
                "version" to AttributeValue.builder().n("4").build(),
                "hitCount" to AttributeValue.builder().n("31").build(),
            )
        ).build()

        val memory = repo.getMemory("CU1", "MEM#u1")!!

        assertEquals(listOf(MemoryPlacement("PRJa", MemoryKind.EPISODIC), MemoryPlacement("PRJz", MemoryKind.CORE)), memory.placements)
        assertEquals(MemoryKind.EPISODIC, memory.kind)
        assertEquals(MemorySourceType.USER, memory.sourceType)
        assertEquals(4, memory.version)
        assertEquals(31L, memory.hitCount)
    }

    @Test
    fun `usage pages run newest first and resume from the cursor`() = runTest {
        val queries = mutableListOf<QueryRequest>()
        every { client.query(capture(queries)) } returnsMany listOf(
            QueryResponse.builder()
                .items(
                    mapOf(
                        "memoryId" to s("MEMUSE#u1#2026-11-05T10:42:00Z#m2"), "conversationId" to s("C1"),
                        "messageId" to s("m2"), "usedAt" to s("2026-11-05T10:42:00Z"), "how" to s("core")
                    )
                )
                .lastEvaluatedKey(mapOf("customerId" to s("CU1"), "memoryId" to s("MEMUSE#u1#2026-11-05T10:42:00Z#m2")))
                .build(),
            QueryResponse.builder().items(emptyList()).build(),
        )

        val (first, cursor) = repo.getUsagePage("CU1", "MEM#u1", 1, null)
        val (_, end) = repo.getUsagePage("CU1", "MEM#u1", 1, cursor)

        assertEquals("C1", first.single().conversationId)
        assertEquals("core", first.single().how)
        assertFalse(queries[0].scanIndexForward())
        assertEquals("MEMUSE#u1#", queries[0].expressionAttributeValues()[":prefix"]!!.s())
        assertEquals("MEMUSE#u1#2026-11-05T10:42:00Z#m2", queries[1].exclusiveStartKey()["memoryId"]!!.s())
        assertNull(end)
    }

    @Test
    fun `a cursor for another memory is ignored`() = runTest {
        val queries = mutableListOf<QueryRequest>()
        every { client.query(capture(queries)) } returns QueryResponse.builder().items(emptyList()).build()
        val otherCursor = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString("MEMUSE#other#t#m".toByteArray())

        repo.getUsagePage("CU1", "MEM#u1", 10, otherCursor)

        assertFalse(queries.single().hasExclusiveStartKey())
    }
}
