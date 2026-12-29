package com.genflowly.service

import com.genflowly.di.AppScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch

/**
 * Side-effect work launched after a completed generation exchange, shared by
 * the batch and streaming generation routes: learn about the user from the
 * conversation and index the exchange for semantic conversation search.
 *
 * Learning is DURABLE: [MemoryExtractionService.enqueueConversationExtraction]
 * persists a pending-work row (one small DynamoDB put, suspend) before the
 * background run starts, so a process restart re-dispatches the work via the
 * reconciler instead of silently losing it. Indexing stays fire-and-forget.
 */
class ExchangeSideEffects(
    private val memoryExtractionService: MemoryExtractionService,
    private val conversationIndexingService: ConversationIndexingService,
    private val appScope: AppScope,
    private val index: IndexEvents? = null,
    /** Whose a conversation is, for one who takes part in it. */
    private val ownerOf: suspend (conversationId: String, askedBy: String) -> String = { _, askedBy -> askedBy },
) {
    /**
     * Called as the engine begins a reply, which it stores by itself: the database client here never sees it. Whoever waits
     * for the reply says with [replySaved] that it is there; when nobody does, the index looks for it later.
     */
    fun expectReply(customerId: String, conversationId: String, responseMessageId: String): IndexEvents.ExpectedReply? =
        index?.expectReply({ ownerOf(conversationId, customerId) }, conversationId, responseMessageId)

    /** [expectReply] for a reply that is there already. */
    fun replySaved(customerId: String, conversationId: String, responseMessageId: String) {
        expectReply(customerId, conversationId, responseMessageId)?.let(::replySaved)
    }

    fun replySaved(reply: IndexEvents.ExpectedReply) {
        index?.saved(reply)
    }

    /**
     * [afterStream]: the reply stream of a streamed exchange whose client
     * disconnected mid-reply. Generation runs on without the client and closes
     * that stream only after persisting the reply, so the work waits for the
     * stream to end — off the request, which may already be cancelled — and
     * then reads the stored reply, as it does when the client stays connected.
     */
    suspend fun launchAsync(
        customerId: String,
        conversationId: String,
        client: String,
        userText: String,
        responseMessageId: String,
        bearerToken: String?,
        learnFromConversation: Boolean,
        /** The user message of the turn; memory learns once per turn from all of its responses. */
        turnMessageId: String? = null,
        /** How many responses the turn has, when the caller knows. */
        expectedResponses: Int? = null,
        afterStream: Flow<*>? = null,
    ) {
        if (afterStream != null) {
            appScope.launch {
                afterStream.collect { }
                launchAsync(
                    customerId, conversationId, client, userText,
                    responseMessageId, bearerToken, learnFromConversation,
                    turnMessageId = turnMessageId,
                    expectedResponses = expectedResponses,
                )
            }
            return
        }
        if (learnFromConversation) {
            memoryExtractionService.enqueueConversationExtraction(
                customerId, conversationId,
                responseMessageId = responseMessageId,
                turnMessageId = turnMessageId,
                expectedResponses = expectedResponses,
            )
        }
        conversationIndexingService.indexExchangeAsync(
            customerId = customerId,
            conversationId = conversationId,
            client = client,
            userText = userText,
            responseMessageId = responseMessageId,
            bearerToken = bearerToken
        )
    }
}
