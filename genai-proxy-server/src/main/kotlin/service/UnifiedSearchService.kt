package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.models.Space
import com.genflowly.models.api.SearchResponse
import com.genflowly.models.api.SearchResultItem
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MemoryRepository
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.toList
import org.slf4j.LoggerFactory

/**
 * Unified search across everything the customer has saved — conversations,
 * memories, instructions and parts. The engine's search is
 * hybrid (UA-637, I-9 rule 31): words and vectors over the one chunker's
 * chunks, fused by reciprocal rank, so an item comes once, as a semantic hit
 * with its score or as a keyword-only hit without one; without an embedding
 * key it answers by words alone. Its failures propagate — a search that
 * couldn't run is never reported as an empty one.
 *
 * A chunk can outlive what it was made of ([IndexHits]), so a hit is shown only by its
 * kind's [rules] entry, which asks DynamoDB what the customer may open now and takes the
 * title from there, and what it shows of an instruction's or a part's text
 * ([CurrentText]). A kind without an entry is neither searched nor shown: one
 * the engine learns to index needs its rule here first. Two have none, though old
 * vectors of them can still be in a vector DB: no app has notes, and emails are in
 * no table that says which of them the customer still has.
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

    /** What the hits of one kind show, by key: those the customer may open, and no other. */
    private fun interface Rule {
        suspend fun shown(asked: Asked, hits: List<IndexHits.Hit>): Map<String, IndexHits.Answer<SearchResultItem>>
    }

    private class Asked(val customerId: String, val space: Space)

    private val rules: Map<String, Rule> = mapOf(
        "conversation" to Rule { asked, hits -> hits.shownEach { visibleConversation(asked.customerId, it, asked.space) } },
        // A memory's title is its current text (the vector may hold an older version); the snippet is its category.
        "memory" to Rule { asked, hits ->
            hits.shownEach { hit ->
                memoryRepository.getMemory(asked.customerId, hit.key)?.let { memory ->
                    hit.ofTheirOwn { toResult(hit, memory.text, memory.category ?: memory.kind.name.lowercase()) }
                }
            }
        },
        "instructions" to Rule { asked, hits ->
            val hitOf = hits.associateBy { it.key }
            instructions.newest(asked.customerId, hitOf.keys) { row ->
                val hit = hitOf.getValue(row.id)
                hit.answeredBy(row.currentText()) { toResult(hit, row.name.take(MAX_TITLE_CHARS), it) }
            }
        },
        "parts" to Rule { asked, hits ->
            val hitOf = hits.associateBy { it.key }
            parts.newest(asked.customerId, hitOf.keys) { row ->
                val hit = hitOf.getValue(row.id)
                hit.answeredBy(row.currentText()) { toResult(hit, row.name, it) }
            }
        },
    )

    /** The kinds a search finds. */
    val kinds: Set<String> get() = rules.keys

    private suspend fun List<IndexHits.Hit>.shownEach(
        shown: suspend (IndexHits.Hit) -> IndexHits.Answer<SearchResultItem>?
    ): Map<String, IndexHits.Answer<SearchResultItem>> =
        mapNotNull { hit -> shown(hit)?.let { hit.key to it } }.toMap()

    /**
     * Throws [com.genflowly.providers.SearchNotConfiguredException] when the
     * engine lacks what it searches with. Conversation hits are those of
     * [space]; other types have no space. Asking only for [types] there is no
     * rule for finds nothing.
     */
    suspend fun search(
        customerId: String,
        query: String,
        limit: Int,
        types: List<String>? = null,
        space: Space = Space.CHAT
    ): SearchResponse {
        val searched = types?.filter { it in kinds } ?: kinds.toList()
        if (searched.isEmpty()) return SearchResponse(emptyList())
        val found = retrievalServerClient.found(customerId, query, limit, searched)
        val asked = Asked(customerId, space)
        val results = reads.leased(customerId) {
            found.shown(limit) { next ->
                val shown = next.groupBy { it.type }.mapValues { (kind, hits) -> rules[kind]?.shown(asked, hits).orEmpty() }
                flow { for (hit in next) shown.getValue(hit.type)[hit.key]?.let { emit(it) } }
            }.toList()
        }
        return SearchResponse(results, found.mode, customerEntitlementService.searchNotice(customerId, found.mode)?.name)
    }

    private fun toResult(hit: IndexHits.Hit, title: String?, snippet: String) = SearchResultItem(
        type = hit.type,
        key = hit.key,
        title = title?.takeIf { it.isNotBlank() },
        snippet = snippet,
        score = hit.score,
        matchedChunks = hit.matchedChunks,
        createdAt = hit.createdAt.takeIf { it.isNotBlank() },
        match = if (hit.byWords) SearchResultItem.MATCH_KEYWORD else SearchResultItem.MATCH_SEMANTIC
    )

    /** The conversation when this customer may see it in a search of [space], else null. */
    private suspend fun visibleConversation(customerId: String, hit: IndexHits.Hit, space: Space): IndexHits.Answer<SearchResultItem>? {
        val conversationId = hit.key
        val conversation = conversationRepository.getConversationById(conversationId, customerId)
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
        val title = conversationRepository.getConversationTitle(conversationId, customerId)
        return hit.ofTheirOwn { toResult(hit, title, it) }
    }

    private companion object {
        /** An instruction's name can be as long as its text; the index keeps this much of a title. */
        const val MAX_TITLE_CHARS = 512
    }
}
