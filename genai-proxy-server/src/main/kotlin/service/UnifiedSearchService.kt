package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.models.Space
import com.genflowly.models.api.SearchResultItem
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SearchVectorHit
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MemoryRepository
import org.slf4j.LoggerFactory

/**
 * Unified search across everything the customer has saved — conversations,
 * memories, instructions, parts and emails. The engine's search is
 * hybrid (UA-637, I-9 rule 31): words and vectors over the one chunker's
 * chunks, fused by reciprocal rank, so an item comes once, as a semantic hit
 * with its score or as a keyword-only hit without one; without an embedding
 * key it answers by words alone. Its failures propagate — a search that
 * couldn't run is never reported as an empty one.
 *
 * A chunk can outlive what it was made of, so a hit is shown only by its kind's
 * [rules] entry, which asks DynamoDB what the customer may open now and takes the
 * title from there. A kind without an entry is neither searched nor shown: one
 * the engine learns to index needs its rule here first. Notes have none: no app
 * has them, but vectors made from old ones can still be in a vector DB.
 */
class UnifiedSearchService(
    private val retrievalServerClient: RetrievalServerClient,
    private val conversationRepository: ConversationRepository,
    private val memoryRepository: MemoryRepository,
    private val customerEntitlementService: CustomerEntitlementService,
    private val instructions: ReadableInstructions,
    private val parts: PartService,
    private val reads: ConversationReads = ConversationReads(),
) {
    private val logger = LoggerFactory.getLogger(UnifiedSearchService::class.java)

    /** What a hit shows of its item; without a [snippet] of its own, the text that was found. */
    private class Shown(val title: String?, val snippet: String? = null)

    /** What the hits of one kind show, by key: those the customer may open, and no other. */
    private fun interface Rule {
        suspend fun shown(customerId: String, hits: List<SearchVectorHit>, space: Space): Map<String, Shown>
    }

    private val rules: Map<String, Rule> = mapOf(
        "conversation" to Rule { customerId, hits, space -> hits.shownEach { visibleConversation(customerId, it.key, space) } },
        // A memory's title is its current text (the vector may hold an older version); the snippet is its category.
        "memory" to Rule { customerId, hits, _ ->
            hits.shownEach { hit ->
                memoryRepository.getMemory(customerId, hit.key)?.let { Shown(it.text, it.category ?: it.kind.name.lowercase()) }
            }
        },
        "instructions" to Rule { customerId, hits, _ ->
            instructions.names(customerId, hits.map { it.key }).mapValues { (_, name) -> Shown(name.take(MAX_TITLE_CHARS)) }
        },
        "parts" to Rule { customerId, hits, _ -> parts.seenBy(customerId, hits.map { it.key }).mapValues { (_, part) -> Shown(part.name) } },
        // An email is in no table: the customer's own partition of the index, which the engine searches, is all there is of it.
        "email" to Rule { _, hits, _ -> hits.associate { it.key to Shown(it.title) } },
    )

    /** The kinds a search finds. */
    val kinds: Set<String> get() = rules.keys

    private suspend fun List<SearchVectorHit>.shownEach(shown: suspend (SearchVectorHit) -> Shown?): Map<String, Shown> =
        mapNotNull { hit -> shown(hit)?.let { hit.key to it } }.toMap()

    /**
     * Throws [com.genflowly.providers.SearchNotConfiguredException] before
     * searching anything when the customer has no vector DB. Conversation
     * hits are those of [space]; other types have no space. Asking only for
     * [types] there is no rule for finds nothing.
     */
    suspend fun search(
        customerId: String,
        query: String,
        limit: Int,
        types: List<String>? = null,
        space: Space = Space.CHAT
    ): List<SearchResultItem> {
        val searched = types?.filter { it in kinds } ?: kinds.toList()
        if (searched.isEmpty()) return emptyList()
        customerEntitlementService.requireSearchable(customerId)
        val hits = retrievalServerClient.search(customerId, query, limit, searched)
        return reads.leased(customerId) {
            val shown = hits.groupBy { it.type }.mapValues { (kind, found) -> rules[kind]?.shown(customerId, found, space).orEmpty() }
            hits.mapNotNull { hit -> shown.getValue(hit.type)[hit.key]?.let { toResult(hit, it) } }
        }
    }

    private fun toResult(hit: SearchVectorHit, shown: Shown): SearchResultItem {
        val keyword = hit.match == SearchResultItem.MATCH_KEYWORD
        return SearchResultItem(
            type = hit.type,
            key = hit.key,
            title = shown.title?.takeIf { it.isNotBlank() },
            snippet = shown.snippet ?: hit.snippet,
            score = if (keyword) null else hit.score,
            matchedChunks = hit.matchedChunks,
            createdAt = hit.createdAt.takeIf { it.isNotBlank() },
            match = if (keyword) SearchResultItem.MATCH_KEYWORD else SearchResultItem.MATCH_SEMANTIC
        )
    }

    /** The conversation when this customer may see it in a search of [space], else null. */
    private suspend fun visibleConversation(customerId: String, conversationId: String, space: Space): Shown? {
        val conversation = conversationRepository.getConversationById(conversationId)
        if (conversation == null || conversation.customerId != customerId) {
            // The collection is per-customer, but never trust the index for
            // access control — a stale or foreign key returns nothing.
            if (conversation != null) {
                logger.warn("Search hit $conversationId is not owned by $customerId — dropping")
            }
            return null
        }
        // getConversationById reads conversationIdIndex, whose ALL projection carries the space.
        if (conversation.space != space) return null
        // Conversations archived before deletes became permanent keep their
        // vectors until they are purged (scratch/purge_archived_items.py).
        if (conversationRepository.isConversationArchived(conversationId, customerId)) return null
        return Shown(conversationRepository.getConversationTitle(conversationId, customerId))
    }

    private companion object {
        /** An instruction's name can be as long as its text; the index keeps this much of a title. */
        const val MAX_TITLE_CHARS = 512
    }
}
