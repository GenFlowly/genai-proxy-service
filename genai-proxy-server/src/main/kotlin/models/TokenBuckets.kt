package com.genflowly.models

/**
 * The token counts a vendor reports beyond the fixed buckets, under the
 * vendor's own names (`accepted_prediction_tokens`, `cache_1h`, ...; see
 * retrieval-server graph/token_usage.py). Each one is rolled up as a
 * top-level number attribute `extra.<name>` on the customer's LLM usage row
 * and shown as its own column, so [sanitize] is the one gate a name passes
 * before it becomes an attribute name or a CSV header.
 */
object TokenBuckets {
    /** Prefix of an extra bucket's attribute on a CustomerAIUsage LLM row. */
    const val EXTRA_PREFIX = "extra."

    /** At most this many extra buckets per turn. */
    const val MAX_EXTRAS = 32

    private val NAME = Regex("^[A-Za-z][A-Za-z0-9_]{0,63}$")

    fun isValidName(name: String): Boolean = NAME.matches(name)

    /** The entries with a usable name and a positive count, at most [MAX_EXTRAS] of them. */
    fun sanitize(extras: Map<String, Long>): Map<String, Long> =
        extras.entries
            .filter { (name, count) -> count > 0 && isValidName(name) }
            .take(MAX_EXTRAS)
            .associate { it.key to it.value }

    /** Sums two extra maps name by name. */
    fun plus(a: Map<String, Long>, b: Map<String, Long>): Map<String, Long> =
        if (b.isEmpty()) a else (a.keys + b.keys).associateWith { (a[it] ?: 0L) + (b[it] ?: 0L) }
}
