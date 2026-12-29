package com.genflowly.service

/**
 * What an instruction or a part says now, for a search: the index can still hold what it said before. Nothing of the
 * index's text comes from here; it only tells which place of the current text answers the search.
 */
internal class CurrentText(name: String, text: String, labels: List<String> = emptyList()) {
    private val name = name.onOneLine()
    private val body = text.onOneLine()
    private val labels = labels.map { it.onOneLine() }.filter { it.isNotEmpty() }

    /**
     * The current text from the place where a search for [query] found it, or null when it is found by nothing it still
     * says. [indexed] is the chunk that was found: by the query's words ([byWords]), or by what it means, which holds as
     * long as a line or a sentence of it is still here. An item found by its name or a label shows its beginning.
     */
    fun passage(query: String, indexed: String, byWords: Boolean): String? =
        ((if (byWords) null else placeOf(indexed)) ?: placeOfWords(query))?.let(::from)

    private fun placeOf(indexed: String): Int? {
        val pieces = indexed.lines().flatMap { it.split(SENTENCE_END) }.map { it.onOneLine() }.filter { it.any(Char::isLetterOrDigit) }
        val texts = pieces.filter { it != name && it !in labels }
        if (texts.isEmpty()) return if (pieces.isEmpty()) null else 0
        return texts.filter { it.length >= TELLING_CHARS }.ifEmpty { texts }.firstNotNullOfOrNull { piece -> body.indexOf(piece).takeIf { it >= 0 } }
    }

    /** Where the first of the query's words is that the engine asks for (`query_words` in genai-engine/engine/graph/fusion.py), when all of them are here. */
    private fun placeOfWords(query: String): Int? {
        val words = query.onOneLine().split(' ').map { it.replace(QUOTE_OR_STAR, "").take(MAX_WORD_CHARS).trimEnd('%') }
            .filter { it.length >= MIN_WORD_CHARS }.distinctBy { it.lowercase() }.sortedByDescending { it.length }.take(MAX_WORDS)
        val said = labels + name + body
        if (words.isEmpty() || !words.all { word -> said.any { it.contains(word, ignoreCase = true) } }) return null
        val at = words.map { body.indexOf(it, ignoreCase = true) }.filter { it >= 0 }.minOrNull() ?: return 0
        return if (at <= WORDS_BEFORE) 0 else (body.indexOf(' ', at - WORDS_BEFORE) + 1).takeIf { it in 1..at } ?: at
    }

    private fun from(at: Int): String = body.substring(at).take(MAX_CHARS).let { if (it.lastOrNull()?.isHighSurrogate() == true) it.dropLast(1) else it }

    private companion object {
        /** As much as the index's chunk had, the snippet before. */
        const val MAX_CHARS = 2_000
        /** A shorter line, such as "Rules:", says little about which text it is from. */
        const val TELLING_CHARS = 12
        const val WORDS_BEFORE = 60
        const val MIN_WORD_CHARS = 2
        const val MAX_WORD_CHARS = 100
        const val MAX_WORDS = 8
        val SENTENCE_END = Regex("""(?<=[.!?])\s+|(?<=[。！？])""")
        val QUOTE_OR_STAR = Regex("""["*]""")
        val SPACES = Regex("""[\s\p{Z}\uFEFF]+""")

        fun String.onOneLine(): String = replace(SPACES, " ").trim()
    }
}
