package com.genflowly.service

import com.genflowly.models.Space
import com.genflowly.models.api.SearchResultItem
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SearchVectorHit
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.NotesRepository
import org.slf4j.LoggerFactory

/**
 * Unified search across everything the customer has saved — conversations,
 * notes, memories, emails and future data types. The engine's search is
 * hybrid (UA-637, I-9 rule 31): words and vectors over the one chunker's
 * chunks, fused by reciprocal rank, so an item comes once, as a semantic hit
 * with its score or as a keyword-only hit without one; without an embedding
 * key it answers by words alone. Its failures propagate — a search that
 * couldn't run is never reported as an empty one.
 *
 * Every hit gets the per-type visibility rules (owner-only + archived
 * conversations and those of the other space hidden, soft-deleted notes and
 * forgotten memories dropped) and current titles from DynamoDB — the index
 * stores only chunk text and keys. Data types without an enrichment rule
 * pass through as-is, so newly indexed types become searchable without
 * proxy changes.
 */
class UnifiedSearchService(
    private val retrievalServerClient: RetrievalServerClient,
    private val conversationRepository: ConversationRepository,
    private val notesRepository: NotesRepository,
    private val memoryRepository: MemoryRepository,
    private val customerEntitlementService: CustomerEntitlementService
) {
    private val logger = LoggerFactory.getLogger(UnifiedSearchService::class.java)

    /**
     * Throws [com.genflowly.providers.SearchNotConfiguredException] before
     * searching anything when the customer has no vector DB. Conversation
     * hits are those of [space]; other types have no space.
     */
    suspend fun search(
        customerId: String,
        query: String,
        limit: Int,
        types: List<String>? = null,
        space: Space = Space.CHAT
    ): List<SearchResultItem> {
        customerEntitlementService.requireSearchable(customerId)
        return retrievalServerClient.search(customerId, query, limit, types).mapNotNull { hit ->
            when (hit.type) {
                "conversation" -> enrichConversation(customerId, hit, space)
                "notes" -> enrichNote(customerId, hit)
                "memory" -> enrichMemory(customerId, hit)
                else -> toResult(hit, title = hit.title)
            }
        }
    }

    private suspend fun enrichConversation(customerId: String, hit: SearchVectorHit, space: Space): SearchResultItem? {
        val visible = visibleConversation(customerId, hit.key, space) ?: return null
        return toResult(hit, title = visible.title)
    }

    private suspend fun enrichNote(customerId: String, hit: SearchVectorHit): SearchResultItem? {
        // Vector deletion on note delete is best-effort; the DDB row (which
        // also reflects soft-deletion) is authoritative.
        val note = notesRepository.getNote(customerId, hit.key) ?: return null
        return toResult(hit, title = note["title"]?.s() ?: hit.title)
    }

    // A memory's title is its current text (the vector may hold an older
    // version); the snippet is its category.
    private suspend fun enrichMemory(customerId: String, hit: SearchVectorHit): SearchResultItem? {
        val memory = memoryRepository.getMemory(customerId, hit.key) ?: return null
        return toResult(hit, title = memory.text).copy(snippet = memory.category ?: memory.kind.name.lowercase())
    }

    private fun toResult(hit: SearchVectorHit, title: String?): SearchResultItem {
        val keyword = hit.match == SearchResultItem.MATCH_KEYWORD
        return SearchResultItem(
            type = hit.type,
            key = hit.key,
            title = title?.takeIf { it.isNotBlank() },
            snippet = hit.snippet,
            score = if (keyword) null else hit.score,
            matchedChunks = hit.matchedChunks,
            createdAt = hit.createdAt.takeIf { it.isNotBlank() },
            match = if (keyword) SearchResultItem.MATCH_KEYWORD else SearchResultItem.MATCH_SEMANTIC
        )
    }

    private class VisibleConversation(val title: String?)

    /** The conversation when this customer may see it in a search of [space], else null. */
    private suspend fun visibleConversation(customerId: String, conversationId: String, space: Space): VisibleConversation? {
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
        return VisibleConversation(conversationRepository.getConversationTitle(conversationId, customerId))
    }
}
