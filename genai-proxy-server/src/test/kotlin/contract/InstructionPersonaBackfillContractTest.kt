package com.genflowly.contract

import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_CATEGORY_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_COLOR_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_ICON_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_ID_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_TAGS_KEY
import com.genflowly.DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.di.AppScope
import com.genflowly.models.FrozenPart
import com.genflowly.models.GeneratedPersona
import com.genflowly.models.Instruction
import com.genflowly.models.PartBlock
import com.genflowly.models.ShareRole
import com.genflowly.models.TextBlock
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.service.BackgroundRunHolds
import com.genflowly.service.BlockService
import com.genflowly.service.ContentFilter
import com.genflowly.service.CustomerAIFailoverException
import com.genflowly.service.GenerationAgentExecutor
import com.genflowly.service.InstructionService
import com.genflowly.service.NoCustomerAIKeyException
import com.genflowly.service.SharedUsersResolver
import com.genflowly.service.entitlementServiceWith
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The persona a sign-in generates for instructions without one, on DynamoDB
 * Local (UA-837): only the customer's own get one, nothing else of the row
 * changes, and one deleted during the model call stays deleted.
 */
@Tag("contract")
class InstructionPersonaBackfillContractTest {

    private val owner = "CU-owner"
    private val reader = "CU-reader"
    private val persona = GeneratedPersona(name = "x", icon = "🧪", color = "#6d3be5", category = "Analysis", tags = listOf("lab"))

    private val logger = KotlinLogging.logger("InstructionPersonaBackfillContractTest")
    private val instructions = InstructionRepository(DynamoDbLocal.client, logger)
    private val shares = ShareRepository(DynamoDbLocal.client, logger)
    private val versions = EntityVersionRepository(DynamoDbLocal.client, logger)
    private val scope = AppScope()
    private val asked = CopyOnWriteArrayList<String>()
    private val generating = CompletableDeferred<Unit>()
    private val answer = CompletableDeferred<Unit>()
    private val executor = mockk<GenerationAgentExecutor>().also {
        coEvery { it.executeWithCustomerFailover<GeneratedPersona>(any(), any(), any(), any(), any(), any(), any()) } coAnswers {
            asked += secondArg<Map<String, String>>().getValue("instructionText")
            generating.complete(Unit)
            answer.await()
            persona
        }
    }
    private val blocks = mockk<BlockService>(relaxed = true).also {
        coEvery { it.isBlockedEitherWay(any(), any()) } returns false
        coEvery { it.relatedCustomerIds(any()) } returns emptySet()
    }
    private var now = 0L
    private val holds = BackgroundRunHolds { now }
    private val service = InstructionService(
        instructions, shares, mockk(relaxed = true), SharedUsersResolver(shares, mockk(relaxed = true)), mockk(relaxed = true), executor,
        mockk(relaxed = true), mockk(relaxed = true), scope, entitlementServiceWith(), blocks, ContentFilter(emptyList()), versions,
        holds = holds,
    )

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(INSTRUCTION_TABLE, SHARED_INSTRUCTIONS_TABLE, ENTITY_VERSIONS_TABLE)

    private suspend fun seed(id: String, creator: String) = instructions.saveInstruction(
        Instruction(
            id, creator, "$id name", "Text of $id.\n\nCite.", version = 1,
            blocks = listOf(TextBlock("Text of $id."), PartBlock("PRT-1")), frozen = mapOf("PRT-1" to FrozenPart("Citations", 2, "Cite.")),
        )
    )

    private fun stored(): Map<String, Map<String, AttributeValue>> =
        DynamoDbLocal.client.scan { it.tableName(INSTRUCTION_TABLE).consistentRead(true) }.items().associateBy { it.getValue(INSTRUCTION_ID_KEY).s() }

    private suspend fun signIn(customerId: String) = service.backfillInstructionsAsync(customerId, service.getLatestCustomerInstructions(customerId))

    private suspend fun backgroundWorkDone() = joinAll(*scope.coroutineContext[Job]!!.children.toList().toTypedArray())

    @Test
    fun `the owner's sign-in stores the persona and leaves the text, the blocks and the times alone`() = runBlocking {
        seed("INS-own", owner)
        val before = stored().getValue("INS-own")
        answer.complete(Unit)

        signIn(owner)
        backgroundWorkDone()

        val after = stored().getValue("INS-own")
        val personaKeys = setOf(INSTRUCTION_ICON_KEY, INSTRUCTION_COLOR_KEY, INSTRUCTION_CATEGORY_KEY, INSTRUCTION_TAGS_KEY)
        assertEquals(before - personaKeys, after - personaKeys)
        assertEquals("🧪" to "Analysis", after.getValue(INSTRUCTION_ICON_KEY).s() to after.getValue(INSTRUCTION_CATEGORY_KEY).s())
        assertEquals(listOf("Text of INS-own.\n\nCite."), asked.toList())
    }

    @Test
    fun `a sign-in leaves shared, public and System instructions alone, and no model reads them`() = runBlocking {
        seed("INS-own", reader)
        seed("INS-view", owner)
        seed("INS-edit", owner)
        seed("INS-public", owner)
        seed("INS-system", SYSTEM_GRAPH_OWNER)
        shares.shareEntityWithCustomer("INS-view", reader, owner, ShareRole.VIEW)
        shares.shareEntityWithCustomer("INS-edit", reader, owner, ShareRole.EDIT)
        shares.shareEntityWithCustomer("INS-public", "PUBLIC", owner, ShareRole.VIEW)
        shares.shareEntityWithCustomer("INS-system", "PUBLIC", SYSTEM_GRAPH_OWNER, ShareRole.VIEW)
        val before = stored()
        assertEquals(before.keys, service.getLatestCustomerInstructions(reader).map { it.id }.toSet())
        answer.complete(Unit)

        signIn(reader)
        backgroundWorkDone()

        assertEquals(before - "INS-own", stored() - "INS-own")
        assertEquals("🧪", stored().getValue("INS-own").getValue(INSTRUCTION_ICON_KEY).s())
        assertEquals(listOf("Text of INS-own.\n\nCite."), asked.toList())
    }

    @Test
    fun `an instruction somebody else made is left alone even when it is listed as the reader's own`() = runBlocking {
        seed("INS-edit", owner)
        shares.shareEntityWithCustomer("INS-edit", reader, owner, ShareRole.EDIT)
        val before = stored()
        answer.complete(Unit)

        service.backfillInstructionsAsync(reader, service.getLatestCustomerInstructions(reader).map { it.copy(role = ShareRole.OWNER) })
        backgroundWorkDone()

        assertEquals(1 to before, before.size to stored())
        assertEquals(emptyList(), asked.toList())
    }

    private fun generationFailsWith(e: Exception) {
        coEvery { executor.executeWithCustomerFailover<GeneratedPersona>(any(), any(), any(), any(), any(), any(), any()) } answers {
            asked += "failed"
            throw e
        }
    }

    @Test
    fun `a failed generation isn't tried again by the next sign-ins, until an hour later`() = runBlocking {
        seed("INS-own", owner)
        seed("INS-other", reader)
        generationFailsWith(CustomerAIFailoverException("no provider answered", listOf("OPENAI/m: refused")))

        repeat(3) {
            signIn(owner)
            backgroundWorkDone()
        }
        assertEquals(1, asked.size)

        signIn(reader)
        backgroundWorkDone()
        assertEquals(2, asked.size, "another customer's backfill doesn't wait")

        now = Duration.ofHours(1).toNanos()
        signIn(owner)
        backgroundWorkDone()
        assertEquals(3, asked.size)

        holds.forget(owner)
        signIn(owner)
        backgroundWorkDone()
        assertEquals(4, asked.size, "a newly saved key ends the wait")
    }

    @Test
    fun `without a key nothing waits, so the sign-in after one is added generates`() = runBlocking {
        seed("INS-own", owner)
        generationFailsWith(NoCustomerAIKeyException("no key"))
        signIn(owner)
        backgroundWorkDone()

        signIn(owner)
        backgroundWorkDone()

        assertEquals(2, asked.size)
    }

    @Test
    fun `sign-ins during a backfill don't start another`() = runBlocking {
        seed("INS-own", owner)
        signIn(owner)
        generating.await()

        signIn(owner)
        signIn(owner)
        answer.complete(Unit)
        backgroundWorkDone()

        assertEquals(1, asked.size)
    }

    @Test
    fun `an instruction deleted while its persona is generated stays deleted`() = runBlocking {
        seed("INS-own", owner)
        signIn(owner)
        generating.await()

        service.deleteInstruction(owner, "INS-own")
        answer.complete(Unit)
        backgroundWorkDone()

        assertEquals(1, asked.size)
        assertTrue(stored().isEmpty())
    }
}
