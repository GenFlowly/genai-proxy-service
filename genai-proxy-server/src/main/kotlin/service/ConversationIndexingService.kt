package com.genflowly.service

import com.genflowly.EmbeddingConstants
import com.genflowly.di.AppScope
import com.genflowly.models.encoding.EncodingConversationData
import com.genflowly.models.encoding.EncodingSaveConversationRequest
import com.genflowly.providers.EncodingServerClient
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.VectorEncodeException
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PendingVectorType
import com.genflowly.repository.VectorSyncPendingRepository
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.launch
import org.slf4j.LoggerFactory

/**
 * Pushes each completed user/assistant exchange into the embedding pipeline so
 * conversations become semantically searchable (see UnifiedSearchService).
 * One exchange becomes one CONVERSATION document, keyed by the assistant
 * message id — appending exchanges never re-embeds earlier ones.
 *
 * Each exchange is recorded in VectorSyncPending before it is sent: search
 * keyword-matches it until the pipeline's store step deletes that row, and the
 * row's scheduled retry ([VectorRetryService] → [retryExchange]) re-embeds it
 * if the pipeline never lands. Customers without a vector DB are skipped
 * entirely: nothing could index their exchanges, and connecting one later
 * does not backfill.
 *
 * All entry points are fire-and-forget (appScope) — indexing runs after the
 * user-facing work has completed and must never affect it. The Message table
 * remains the source of truth; the vector index is a best-effort replica.
 */
class ConversationIndexingService(
    private val conversationRepository: ConversationRepository,
    private val customerProfileRepository: CustomerProfileRepository,
    private val customerEntitlementService: CustomerEntitlementService,
    private val vectorSyncPendingRepository: VectorSyncPendingRepository,
    private val encodingServerClient: EncodingServerClient,
    private val retrievalServerClient: RetrievalServerClient,
    private val appScope: AppScope,
    private val index: IndexEvents? = null,
) {
    private val logger = LoggerFactory.getLogger(ConversationIndexingService::class.java)

    // Customers whose vector collections were already ensured by this process.
    // ensureCollections is idempotent server-side; this only trims HTTP calls.
    private val collectionsEnsured = ConcurrentHashMap.newKeySet<String>()

    /**
     * Indexes the exchange ending in [responseMessageId]. The assistant text is
     * read back from the Message table because streaming callers don't hold the
     * full response when the request handler finishes.
     */
    fun indexExchangeAsync(
        customerId: String,
        conversationId: String,
        client: String,
        userText: String,
        responseMessageId: String,
        bearerToken: String?
    ) {
        if (bearerToken == null) return
        appScope.launch { index(customerId, conversationId, client, responseMessageId, bearerToken) { userText } }
    }

    /**
     * Indexes the [exchanges] of a conversation that was just copied, each a prompt's id and its reply's: [COPIES_AT_ONCE] at a time and
     * their texts read back as their turn comes, so a long copy neither fills the memory nor crowds out the exchanges of running chats.
     */
    fun indexCopiesAsync(customerId: String, conversationId: String, client: String, exchanges: List<Pair<String, String>>, bearerToken: String?) {
        if (bearerToken == null || exchanges.isEmpty()) return
        appScope.launch {
            if (!customerEntitlementService.embedsIntoCollections(customerId)) return@launch
            if (runCatching { customerProfileRepository.getAIConfigPreferences(customerId) }.getOrNull()?.indexChats != true) return@launch
            repeat(minOf(COPIES_AT_ONCE, exchanges.size)) { first ->
                launch {
                    for (i in first until exchanges.size step COPIES_AT_ONCE) {
                        val (promptId, replyId) = exchanges[i]
                        index(customerId, conversationId, client, replyId, bearerToken) { conversationRepository.getMessage(conversationId, promptId)?.text ?: "" }
                    }
                }
            }
        }
    }

    private suspend fun index(
        customerId: String, conversationId: String, client: String, responseMessageId: String, bearerToken: String, promptText: suspend () -> String,
    ) {
        try {
            // Only once the customer has turned chat indexing on. A
            // preference that can't be read counts as off: consent is
            // never assumed.
            val prefs = runCatching { customerProfileRepository.getAIConfigPreferences(customerId) }
                .getOrNull()?.takeIf { it.indexChats == true } ?: return
            val reply = conversationRepository.getMessage(conversationId, responseMessageId)
            // A deleted conversation takes no reply, and its prompt must not be indexed alone.
            if (reply == null && conversationRepository.getConversationById(conversationId, customerId)?.deleted != false) return
            val userText = promptText()
            val assistantText = reply?.text ?: ""
            if (userText.trim().length + assistantText.trim().length < MIN_EXCHANGE_CHARS) {
                return
            }
            // Sent only when it can be both embedded and stored. Flags that
            // can't be read must not drop the exchange.
            if (!customerEntitlementService.embedsIntoCollections(customerId)) {
                return
            }

            try {
                vectorSyncPendingRepository.markPending(
                    customerId, PendingVectorType.CONVERSATION, responseMessageId,
                    conversationId = conversationId,
                    retryAt = Instant.now().plusSeconds(FIRST_RETRY_DELAY_SECONDS)
                )
            } catch (e: Exception) {
                // The exchange is still sent; it just isn't keyword-findable
                // or retried if the pipeline fails.
                logger.warn("Could not record $responseMessageId as pending: ${e.message}")
            }

            if (!EncodingServerClient.isUserToken(bearerToken)) {
                // A developer key never goes to the encoding API (UA-511);
                // the next sweep embeds the exchange through the
                // retrieval server, which needs no user token.
                vectorSyncPendingRepository.markPending(
                    customerId, PendingVectorType.CONVERSATION, responseMessageId,
                    conversationId = conversationId,
                    retryAt = Instant.now()
                )
                return
            }
            val model = prefs.embeddingModel
            if (collectionsEnsured.add(customerId)) {
                // Customers onboarded before the CONVERSATION data type
                // existed have no conversation collection yet; creation is
                // idempotent.
                encodingServerClient.ensureCollections(customerId, "Bearer $bearerToken", model)
            }
            val now = Instant.now().toString()
            val status = encodingServerClient.encodeConversation(
                EncodingSaveConversationRequest(
                    client = client,
                    modelType = EmbeddingConstants.modelTypeFor(model),
                    modelName = model ?: EmbeddingConstants.MODEL_NAME,
                    data = EncodingConversationData(
                        conversation_key = conversationId,
                        conversationKey = conversationId,
                        message_key = responseMessageId,
                        messageKey = responseMessageId,
                        text = exchangeText(userText, assistantText),
                        title = "",
                        created_at = now,
                        createdAt = now
                    )
                ),
                bearerToken
            )
            if (status != null && status in 400..499) {
                // Turned away before the pipeline started (e.g. the API's
                // JWT authorizer refused the user's token), so nothing will
                // store it: the next retry sweep re-embeds it through the
                // retrieval server, which needs no user token.
                vectorSyncPendingRepository.markPending(
                    customerId, PendingVectorType.CONVERSATION, responseMessageId,
                    conversationId = conversationId,
                    retryAt = Instant.now()
                )
                logger.info("Exchange $responseMessageId was turned away ($status); retrying it on the next sweep")
            }
        } catch (e: Exception) {
            logger.warn("Conversation indexing for $conversationId/$responseMessageId failed: ${e.message}")
        }
    }

    /**
     * Re-embeds one exchange directly through the retrieval-server, rebuilt
     * from the Message table. Returns false when the exchange no longer
     * exists. Throws when the embed fails, with a permanent
     * [VectorEncodeException] when the customer can't index or has turned
     * chat indexing off.
     */
    suspend fun retryExchange(customerId: String, conversationId: String, responseMessageId: String): Boolean {
        val prefs = customerProfileRepository.getAIConfigPreferences(customerId)
        if (prefs?.indexChats != true) {
            throw VectorEncodeException(409, "Customer $customerId has chat indexing off")
        }
        if (!customerEntitlementService.embedsIntoCollections(customerId)) {
            throw VectorEncodeException(409, "Customer $customerId has no vector DB or embedding key")
        }
        val response = conversationRepository.getMessage(conversationId, responseMessageId) ?: return false
        val userText = response.previousMessageId
            ?.let { conversationRepository.getMessage(conversationId, it)?.text }
            ?: ""
        val model = prefs.embeddingModel
        retrievalServerClient.encodeConversationVector(
            customerId = customerId,
            conversationId = conversationId,
            messageId = responseMessageId,
            text = exchangeText(userText, response.text),
            createdAt = response.createdAt ?: Instant.now().toString(),
            client = response.client.ifBlank { "web" },
            modelType = EmbeddingConstants.modelTypeFor(model),
            modelName = model ?: EmbeddingConstants.MODEL_NAME
        )
        return true
    }

    /**
     * "Delete indexed chats": removes every chat vector the customer has in
     * their vector DB, after the exchanges still waiting to be embedded, so a
     * retry can't put one back. The index is asked first: it does it even when
     * the vector DB can't be reached here. Returns how many vectors were deleted.
     */
    suspend fun deleteIndexedChats(customerId: String): Int {
        index?.run { request(deletedChatVectors(customerId)) }
        for (page in 1..MAX_PENDING_PAGES) {
            val pending = vectorSyncPendingRepository.listPending(customerId, PendingVectorType.CONVERSATION, PENDING_PAGE_SIZE)
            if (pending.isEmpty()) break
            pending.forEach { vectorSyncPendingRepository.clear(customerId, PendingVectorType.CONVERSATION, it.key) }
        }
        return retrievalServerClient.deleteCustomerVectors(customerId, dataType = CONVERSATION_DATA_TYPE)
    }

    companion object {
        // The chunker splits long exchanges downstream; this cap only keeps the
        // ingest payload safely inside SQS/Step Functions message limits.
        private const val MAX_SIDE_CHARS = 30_000

        private const val COPIES_AT_ONCE = 4

        // Exchanges like "thanks" / "ok" carry no search signal — skip them.
        private const val MIN_EXCHANGE_CHARS = 20

        // The pipeline normally stores an exchange within a minute; the retry
        // only runs if it hasn't by then.
        const val FIRST_RETRY_DELAY_SECONDS = 300L

        // The retrieval-server's data type token for chat collections.
        private const val CONVERSATION_DATA_TYPE = "conversation"
        private const val PENDING_PAGE_SIZE = 100
        private const val MAX_PENDING_PAGES = 50

        fun exchangeText(userText: String, assistantText: String) =
            "User: ${userText.take(MAX_SIDE_CHARS)}\nAssistant: ${assistantText.take(MAX_SIDE_CHARS)}"
    }
}
