package com.genflowly.service

import com.genflowly.models.api.SearchResultItem
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SearchAnswer
import com.genflowly.providers.SearchUnavailableException
import com.genflowly.providers.SearchVectorHit
import com.genflowly.providers.UncheckedHits
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.take

/** What the index holds for [query]. Every search asks here: nothing else in the server may read the engine's hits as they come. */
@OptIn(UncheckedHits::class)
internal suspend fun RetrievalServerClient.found(
    customerId: String, query: String, limit: Int, types: List<String>, allowedFrom: Map<String, Map<String, List<String>>>? = null,
): IndexHits = IndexHits(query, search(customerId, query, limit + IndexHits.SPARE_HITS, types, allowedFrom))

/**
 * What the index found for [query], best first. A chunk can outlive the text it was made of, so a hit only says where
 * to look: it becomes a result ([Answer]) by what its item says now, and one that doesn't leaves its place to the next.
 */
internal class IndexHits(private val query: String, private val answer: SearchAnswer) {
    private val hits = answer.hits.distinctBy { it.type to it.key }.map(::Hit)

    /** How the engine searched ([SearchAnswer.mode]). */
    val mode: String? get() = answer.mode

    /** The query's words as the unified index reads them, when it answered. */
    private val unified = mode?.let { IndexWords(query) }

    /**
     * The first [limit] results [look] makes of the hits, in their order. It gets some of them at a time, and the later
     * ones only when earlier ones are no results. When there is none and a part of the search failed, it throws
     * [SearchUnavailableException]: the engine does so when it has no hit, and hits that can't be shown must not tell
     * that apart.
     */
    fun <T> shown(limit: Int, look: suspend (List<Hit>) -> Flow<Answer<T>>): Flow<T> = flow {
        val looked = flow { for (next in hits.chunked(maxOf(limit, LOOKED_UP_AT_ONCE))) emitAll(look(next)) }
        var none = true
        looked.take(limit).collect {
            none = false
            emit(it.item)
        }
        if (none && answer.partFailed) {
            throw SearchUnavailableException(HttpStatusCode.InternalServerError.value, "Search failed: a part of it did")
        }
    }

    /** An item as a result of the search; only a [Hit] makes one. */
    sealed interface Answer<out T> {
        val item: T
    }

    private class Made<T>(override val item: T) : Answer<T>

    inner class Hit(private val hit: SearchVectorHit) {
        val type: String get() = hit.type
        val key: String get() = hit.key
        val matchedChunks: Int get() = hit.matchedChunks
        val createdAt: String get() = hit.createdAt
        val byWords: Boolean get() = hit.match == SearchResultItem.MATCH_KEYWORD
        val score: Double? get() = hit.score.takeUnless { byWords }

        /** What [result] makes of the passage of [current] that answers the query; null when nothing the item still says does. */
        fun <T> answeredBy(current: CurrentText, result: (passage: String) -> T): Answer<T>? =
            current.passage(query, hit.snippet, byWords, unified)?.let { Made(result(it)) }

        /** The result of an item that only the customer who searches has, whatever it says now; [result] gets the text that was found. */
        fun <T> ofTheirOwn(result: (indexed: String) -> T): Answer<T> = Made(result(hit.snippet))
    }

    companion object {
        /** As many hits as one kind's index gives at once (_CHUNK_SEARCH_LIMIT in genai-engine/hosts/cloud/routes/search.py). */
        const val SPARE_HITS = 50
        private const val LOOKED_UP_AT_ONCE = 10
    }
}
