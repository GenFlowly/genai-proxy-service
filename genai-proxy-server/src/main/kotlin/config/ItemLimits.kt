package com.genflowly.config

/**
 * What lists of instructions, parts and agents may take of one instance beside [ConversationLimits],
 * whose budget they share: one list may take what one conversation may (CONVERSATION_READ_HEAP_BYTES).
 */
data class ItemLimits(
    /**
     * PUBLIC_ITEMS_HEAP_BYTES: the heap (`utils/HeapWeight`) the publicly shared instructions may take
     * in one answer. Anyone can add to them, so past it they are left out, never the reader's own.
     */
    val publicHeapBytes: Long = DEFAULT_PUBLIC_HEAP_BYTES,
    /** PUBLIC_ITEMS_MAX: how many publicly shared instructions, or parts, one answer looks at. */
    val publicItems: Int = DEFAULT_PUBLIC_ITEMS,
    /** TEXT_CACHE_BYTES: the heap each in-process cache of texts (instruction versions, part versions) may take. */
    val textCacheBytes: Long = DEFAULT_TEXT_CACHE_BYTES,
) {
    /** One customer's share of the public items, so nobody fills them alone. */
    val publicHeapBytesPerCustomer: Long get() = publicHeapBytes / 4
    val publicItemsPerCustomer: Int get() = (publicItems / 4).coerceAtLeast(1)

    companion object {
        private const val MIB = 1024L * 1024
        const val DEFAULT_PUBLIC_HEAP_BYTES = 16 * MIB
        const val DEFAULT_PUBLIC_ITEMS = 1_000
        const val DEFAULT_TEXT_CACHE_BYTES = 8 * MIB
    }
}
