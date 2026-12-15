package com.genflowly.models

/** The agent's name for the person's message ({original_query}), as the editor shows it. */
object AgentInputName {
    const val MAX = 40

    private val WHITESPACE = Regex("\\s+")

    /** [raw] as one line of single spaces, at most [MAX] characters; null when nothing is left. */
    fun normalize(raw: String?): String? =
        raw?.trim()?.replace(WHITESPACE, " ")?.take(MAX)?.trimEnd()?.ifEmpty { null }
}
