package com.genflowly.service

import com.genflowly.models.Instruction
import com.genflowly.models.Part

/**
 * What an instruction or a part says now, for a search: the index can still hold what it said before. Nothing of the
 * index's text comes from here; it only tells which place of the current text answers the search.
 */
internal class CurrentText(name: String, text: String, category: String? = null, tags: List<String> = emptyList()) {
    private val body = text.onOneLine()
    private val nameLines = name.linesOnOneLine()

    /**
     * Every line the index writes beside the text: InstructionProcessor and PartProcessor in encoding-library, the first
     * joining the tags with a comma, and `_instruction_doc` in genai-engine/hosts/mac/search.py, with a space.
     * `encoding-library/tests/fixtures/indexed_item_texts.json` holds all three to it.
     */
    private val labels = (nameLines + listOf(category.orEmpty(), tags.joinToString(", "), tags.joinToString(" ")).flatMap { it.linesOnOneLine() }).toSet()
    private val said = labels + body

    /**
     * The current text from the place where a search for [query] found it, or null when it is found by nothing it still
     * says. [indexed] is the chunk that was found: by the query's words ([byWords]), or by what it means, which holds as
     * long as a line or a sentence of it is still here and the query has no word that only the chunk says. An item found
     * by its name or a label shows its beginning. [unified] has the query's words as the unified index reads them, when
     * that is what found the item.
     */
    fun passage(query: String, indexed: String, byWords: Boolean, unified: IndexWords? = null): String? =
        ((if (byWords || onlyIndexedSays(query, indexed)) null else placeOf(indexed)) ?: if (unified == null) placeOfWords(query) else placeOfWords(unified))?.let(::from)

    /** Whether a word of [query] is in [indexed] and nowhere in the item now, punctuation aside. */
    private fun onlyIndexedSays(query: String, indexed: String): Boolean =
        query.split(NO_WORD).filter { it.length >= MIN_WORD_CHARS }.distinct()
            .any { word -> indexed.contains(word, ignoreCase = true) && !says(word) }

    private fun says(word: String) = said.any { it.contains(word, ignoreCase = true) }

    private fun placeOf(indexed: String): Int? {
        val lines = indexed.lines().map { it.onOneLine() }.dropWhile { it.isEmpty() }
        if (lines.isEmpty()) return null
        val texts = lines.drop(headerOf(lines)).filter { it.isNotEmpty() && it !in labels }
        if (texts.isEmpty()) return 0
        val pieces = texts.flatMap { it.split(SENTENCE_END) }.let { all -> all.filter { it.any(Char::isLetterOrDigit) }.ifEmpty { all } }
        val (telling, short) = pieces.partition { it.length >= TELLING_CHARS }
        telling.firstNotNullOfOrNull(::placeInBody)?.let { return it }
        // An old name, category or tag tells nothing about the text beside it.
        if (!telling.all { it in texts && it.isLikeAHeading() }) return null
        return short.filter { telling.isEmpty() || it.last() !in COLONS }.firstNotNullOfOrNull(::placeInBody)
    }

    private fun placeInBody(piece: String): Int? = body.indexOf(piece).takeIf { it >= 0 }

    /** How many of a chunk's first [lines] are the name, and the category and the tags the item had then: they end at an empty line. */
    private fun headerOf(lines: List<String>): Int {
        if (nameLines.isEmpty() || lines.take(nameLines.size) != nameLines) return 0
        val length = lines.takeWhile { it.isNotEmpty() }.size
        return if (length <= nameLines.size + LINES_AFTER_NAME) length else 0
    }

    private fun String.isLikeAHeading() = length <= MAX_HEADING_CHARS && first().isLetterOrDigit() && last().isLetterOrDigit()

    /** Where the first of the query's words is that the engine asks for (`query_words` in genai-engine/engine/graph/fusion.py), when all of them are here. */
    private fun placeOfWords(query: String): Int? {
        val words = query.onOneLine().split(' ').map { it.replace(QUOTE_OR_STAR, "").take(MAX_WORD_CHARS).trimEnd('%') }
            .filter { it.length >= MIN_WORD_CHARS }.distinctBy { it.lowercase() }.sortedByDescending { it.length }.take(MAX_WORDS)
        if (words.isEmpty() || !words.all(::says)) return null
        return firstOf(words)
    }

    private fun placeOfWords(unified: IndexWords): Int? =
        if (unified.foundIn(said.joinToString("\n"))) firstOf(unified.terms) else null

    private fun firstOf(words: List<String>): Int {
        val at = words.map { body.indexOf(it, ignoreCase = true) }.filter { it >= 0 }.minOrNull() ?: return 0
        return if (at <= WORDS_BEFORE) 0 else (body.indexOf(' ', at - WORDS_BEFORE) + 1).takeIf { it in 1..at } ?: at
    }

    private fun from(at: Int): String = body.substring(at).take(MAX_CHARS).let { if (it.lastOrNull()?.isHighSurrogate() == true) it.dropLast(1) else it }

    private companion object {
        /** As much as the index's chunk had, the snippet before. */
        const val MAX_CHARS = 2_000
        /** A shorter line, such as "Rules:", says little about which text it is from. */
        const val TELLING_CHARS = 12
        /** The category's and the tags'. */
        const val LINES_AFTER_NAME = 2
        const val MAX_HEADING_CHARS = 80
        const val COLONS = ":\uFF1A"
        const val WORDS_BEFORE = 60
        const val MIN_WORD_CHARS = 2
        const val MAX_WORD_CHARS = 100
        const val MAX_WORDS = 8
        val SENTENCE_END = Regex("""(?<=[.!?])\s+|(?<=[。！？])""")
        val NO_WORD = Regex("""[^\p{L}\p{M}\p{N}]+""")
        val QUOTE_OR_STAR = Regex("""["*]""")
        val SPACES = Regex("""[\s\p{Z}\uFEFF]+""")

        fun String.onOneLine(): String = replace(SPACES, " ").trim()
        fun String.linesOnOneLine(): List<String> = lines().map { it.onOneLine() }.filter { it.isNotEmpty() }
    }
}

internal fun Instruction.currentText() = CurrentText(name, instructions, category, tags.orEmpty())

internal fun Part.currentText() = CurrentText(name, text)
