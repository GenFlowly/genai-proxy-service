package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.models.Space
import com.genflowly.models.api.SearchResponse
import com.genflowly.models.api.SearchResultItem
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SearchUnavailableException
import com.genflowly.providers.SearchVectorHit
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MemoryRepository
import io.ktor.http.HttpStatusCode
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
 * A chunk can outlive what it was made of, so a hit is shown only by its kind's
 * [rules] entry, which asks DynamoDB what the customer may open now and takes the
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

    /** What a hit shows of its item; without a [snippet] of its own, the text that was found. */
    private class Shown(val title: String?, val snippet: String? = null)

    /** What the hits of one kind show, by key: those the customer may open, and no other. */
    private fun interface Rule {
        suspend fun shown(asked: Asked, hits: List<SearchVectorHit>): Map<String, Shown>
    }

    /** [unified]: the query's words as the unified index reads them, when it answered. */
    private class Asked(val customerId: String, val query: String, val space: Space, val unified: IndexWords?)

    private val rules: Map<String, Rule> = mapOf(
        "conversation" to Rule { asked, hits -> hits.shownEach { visibleConversation(asked.customerId, it.key, asked.space) } },
        // A memory's title is its current text (the vector may hold an older version); the snippet is its category.
        "memory" to Rule { asked, hits ->
            hits.shownEach { hit ->
                memoryRepository.getMemory(asked.customerId, hit.key)?.let { Shown(it.text, it.category ?: it.kind.name.lowercase()) }
            }
        },
        "instructions" to Rule { asked, hits ->
            val hitOf = hits.associateBy { it.key }
            instructions.newest(asked.customerId, hitOf.keys) { row ->
                CurrentText(row.name, row.instructions, row.category, row.tags.orEmpty()).shownFor(asked, hitOf.getValue(row.id), row.name.take(MAX_TITLE_CHARS))
            }
        },
        "parts" to Rule { asked, hits ->
            val hitOf = hits.associateBy { it.key }
            parts.newest(asked.customerId, hitOf.keys) { row -> CurrentText(row.name, row.text).shownFor(asked, hitOf.getValue(row.id), row.name) }
        },
    )

    private fun CurrentText.shownFor(asked: Asked, hit: SearchVectorHit, title: String): Shown? =
        passage(asked.query, hit.snippet, byWords = hit.isKeyword, unified = asked.unified)?.let { Shown(title, it) }

    private val SearchVectorHit.isKeyword get() = match == SearchResultItem.MATCH_KEYWORD

    /** The kinds a search finds. */
    val kinds: Set<String> get() = rules.keys

    private suspend fun List<SearchVectorHit>.shownEach(shown: suspend (SearchVectorHit) -> Shown?): Map<String, Shown> =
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
        val (hits, mode, partFailed) = retrievalServerClient.search(customerId, query, limit + SPARE_HITS, searched)
        val asked = Asked(customerId, query, space, mode?.let { IndexWords(query) })
        val results = reads.leased(customerId) {
            val shownHits = mutableListOf<SearchResultItem>()
            // The spare hits are looked up only when others before them can't be shown.
            for (next in hits.chunked(maxOf(limit, LOOKED_UP_AT_ONCE))) {
                if (shownHits.size >= limit) break
                val shown = next.groupBy { it.type }.mapValues { (kind, found) -> rules[kind]?.shown(asked, found).orEmpty() }
                next.mapNotNullTo(shownHits) { hit -> shown.getValue(hit.type)[hit.key]?.let { toResult(hit, it) } }
            }
            shownHits.take(limit)
        }
        // The engine answers with an error when it has no hit; that these hits can't be shown must not tell them apart from none.
        if (partFailed && results.isEmpty()) throw SearchUnavailableException(HttpStatusCode.InternalServerError.value, "Search failed: a part of it did")
        return SearchResponse(results, mode, customerEntitlementService.searchNotice(customerId, mode)?.name)
    }

    private fun toResult(hit: SearchVectorHit, shown: Shown): SearchResultItem {
        val keyword = hit.isKeyword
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
        return Shown(conversationRepository.getConversationTitle(conversationId, customerId))
    }

    private companion object {
        /** As many hits as one kind's index gives at once (_CHUNK_SEARCH_LIMIT in genai-engine/hosts/cloud/routes/search.py). */
        const val SPARE_HITS = 50
        const val LOOKED_UP_AT_ONCE = 10
        /** An instruction's name can be as long as its text; the index keeps this much of a title. */
        const val MAX_TITLE_CHARS = 512
    }
}
