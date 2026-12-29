package com.genflowly.providers

/**
 * Marks the engine's hits as they come: they say what the index holds, which can be older than the item. A search shows
 * what `RetrievalServerClient.found` (service/IndexHits.kt) lets through; nothing else opts in.
 */
@RequiresOptIn("The index can hold a text the item no longer has: search with RetrievalServerClient.found")
@Target(AnnotationTarget.FUNCTION)
annotation class UncheckedHits
