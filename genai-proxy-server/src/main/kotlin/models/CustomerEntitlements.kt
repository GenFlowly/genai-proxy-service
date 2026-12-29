package com.genflowly.models

/**
 * What the customer's stored credentials make possible, kept on their
 * CustomerProfile row. A flag turns on when the customer adds the key or
 * connection it depends on and off when they remove it. Features check the
 * flags first and fail fast when one is off.
 */
data class CustomerEntitlements(
    /** A vector DB connection is stored. */
    val isVectorDbStoringEnabled: Boolean = false,
    /** A stored embedding provider key can embed. */
    val isEmbeddingCreationEnabled: Boolean = false,
    /** A web search key is stored. */
    val isWebSearchEnabled: Boolean = false,
) {
    /**
     * Indexing and semantic search need both; without either, no text is sent to be indexed.
     *
     * Every call that has a saved text embedded by the encoding server asks this first. So where the index is to embed
     * instead ([com.genflowly.service.IndexEvents], which knows nothing of these calls), this is the one place that hands
     * the texts over to it, and each is embedded once.
     */
    val canIndex: Boolean get() = isVectorDbStoringEnabled && isEmbeddingCreationEnabled
}
