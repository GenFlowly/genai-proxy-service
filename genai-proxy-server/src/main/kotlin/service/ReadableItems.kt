package com.genflowly.service

/** Which instructions and parts an account may read now: the ones a search shows it, by the same check. */
fun interface ReadableItems {
    /** Those of [ids] that [customerId] may read, [kind] being one of [KINDS]. Throws when it can't be read. */
    suspend fun of(customerId: String, kind: String, ids: Collection<String>): Set<String>

    companion object {
        const val INSTRUCTIONS = "instructions"
        const val PARTS = "parts"
        val KINDS = setOf(INSTRUCTIONS, PARTS)
        /** As long as the index keeps an item's id; the database refuses to look up a much longer one. */
        private const val MAX_ID_CHARS = 256

        fun by(instructions: ReadableInstructions, parts: PartService) = ReadableItems { customerId, kind, ids ->
            val named = ids.filter { it.isNotBlank() && it.length <= MAX_ID_CHARS }
            if (kind == PARTS) parts.readable(customerId, named) else instructions.readable(customerId, named)
        }
    }
}
