package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.config.ConversationReads
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.UsageRollupRepository
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationService
import com.genflowly.service.orchestratorOver
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.core.interceptor.Context
import software.amazon.awssdk.core.interceptor.ExecutionAttributes
import software.amazon.awssdk.core.interceptor.ExecutionInterceptor
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals

/** What a reload shows after a reply the store refused (UA-853), and after it was asked for again, on DynamoDB Local. */
@Tag("contract")
class ReplyNotSavedContractTest {

    private var refusesReplies = false
    private val ddb = DynamoDbLocal.clientWith {
        it.addExecutionInterceptor(object : ExecutionInterceptor {
            override fun beforeExecution(context: Context.BeforeExecution, attributes: ExecutionAttributes) {
                val rows = (context.request() as? TransactWriteItemsRequest)?.transactItems().orEmpty().mapNotNull { it.put()?.item() }
                if (refusesReplies && rows.any { it["role"]?.s() == "assistant" }) throw IllegalStateException("the table is gone")
            }
        })
    }
    private val logger = KotlinLogging.logger("ReplyNotSavedContractTest")
    private val ada = "CU-ada"
    private val reads = ConversationReads()
    private val usage = mockk<UsageRollupRepository>(relaxed = true)
    private val syncSequence = BuildSyncSequenceRepository(ddb, logger)
    private val conversations = ConversationRepository(ddb, logger, usage, syncSequence, reads)
    private val service = ConversationService(
        conversations, ShareRepository(ddb, logger), CustomerProfileRepository(ddb, logger), ProjectRepository(ddb, logger, syncSequence),
        CustomerBlockRepository(ddb, logger), ContentFilter(emptyList()),
    )

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE,
    )

    private suspend fun turn(regenerate: String? = null) =
        orchestratorOver(service, conversations, reads, runMs = 0, snapshots = false, streamed = listOf(StreamChunk.Content("An answer.")))
            .processTextGenerateStreamRequest(
                listOf(AIConfig(AIVendor.OPENAI, "model")), "", "", "And then?", "chat", null, "REACT_APP", ada, regenerateMessageId = regenerate,
            )

    private suspend fun shown() = service.getConversationHistory("chat", ada).promptAndResponseList.single()

    @Test
    fun `a reload shows the prompt alone, and one more try the reply`() = runBlocking<Unit> {
        conversations.createConversation(Conversation(conversationId = "chat", customerId = ada, client = "REACT_APP"))
        refusesReplies = true
        val first = turn()
        val frames = first.flow.toList()

        assertContains(frames.joinToString(""), "An answer.")
        assertContains(frames.last(), "TURN_REPLY_NOT_SAVED")
        val prompt = shown()
        assertEquals(emptyList(), prompt.responses.orEmpty(), "neither the reply nor a card still waiting for it")
        assertEquals(emptyList(), conversations.getPendingRuns(ada, "chat"))
        coVerify(exactly = 1) { usage.incrementLlmUsage(match { it.role == "assistant" && it.messageId == first.responseMessageId }) }

        refusesReplies = false
        val again = turn(regenerate = prompt.promptMessageId)
        assertContains(again.flow.toList().last(), "\"status\":\"ok\"")

        val reply = shown().responses.orEmpty().single()
        assertEquals("An answer." to again.responseMessageId, reply.text to reply.messageId)
        assertEquals(emptyList(), conversations.getPendingRuns(ada, "chat"))
        coVerify(exactly = 2) { usage.incrementLlmUsage(match { it.role == "assistant" }) }
    }
}
