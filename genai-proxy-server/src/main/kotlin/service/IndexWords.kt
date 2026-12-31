package com.genflowly.service

import java.text.Normalizer

/**
 * What the unified index's search bar finds by the words of [query]: `core/search/terms.py` of encoding-library under its
 * `search` policy. Every term is needed, the last one perhaps half typed; or every part of an identifier.
 * `encoding-library/tests/fixtures/search_words.json` holds both to the same answers.
 */
internal class IndexWords(query: String) {
    private val asked = composed(query)

    /** In the order written; past [MAX_TERMS] the longest. */
    val terms: List<String> = tokens(asked, runEnd = false).distinct()
        .filter { it.letters() >= MIN_TERM_CHARS || UNSPACED_ONLY.matches(it) }
        .let { all -> all.sortedByDescending { it.letters() }.take(MAX_TERMS).toSet().let { kept -> all.filter { it in kept } } }

    private val identifierParts: List<String> = asked.split(SPACES).map { it.replace(QUOTE_OR_STAR, "") }
        .filter { it.letters() >= MIN_IDENTIFIER_PART_CHARS }.distinct()
        .takeIf { parts -> parts.size <= MAX_IDENTIFIER_PARTS && parts.all { it.letters() <= MAX_IDENTIFIER_CHARS } }.orEmpty()

    fun foundIn(text: String): Boolean {
        val said = composed(text)
        val held = tokens(said, runEnd = true).toSet()
        if (terms.isNotEmpty() && terms.all { term -> term in held || term == terms.last() && held.any { it.startsWith(term) } }) return true
        if (identifierParts.isEmpty()) return false
        val identifiers = identifiers(said).joinToString(" ")
        return identifierParts.all { it in identifiers }
    }

    private companion object {
        const val MIN_TERM_CHARS = 2
        const val MAX_TERMS = 8
        const val MIN_IDENTIFIER_PART_CHARS = 3
        const val MAX_IDENTIFIER_PARTS = 8
        const val MIN_IDENTIFIER_CHARS = 4
        const val MAX_IDENTIFIER_CHARS = 120

        const val LETTER_OR_DIGIT = """\p{L}\p{N}_"""
        const val MARK = """[\p{Mn}\p{Mc}&&[^\x{20D0}-\x{20FF}\x{FE00}-\x{FE0F}]]"""
        /** Thai, Lao, Burmese, Khmer, Chinese, Japanese and Korean: written without the spaces that would end a word. */
        const val UNSPACED = """\x{0E00}-\x{0EFF}\x{1000}-\x{109F}\x{1780}-\x{17FF}\x{A9E0}-\x{A9FF}\x{AA60}-\x{AA7F}""" +
            """\x{3005}-\x{3007}\x{3040}-\x{30FF}\x{3400}-\x{4DBF}\x{4E00}-\x{9FFF}\x{AC00}-\x{D7AF}\x{F900}-\x{FAFF}\x{FF66}-\x{FF9F}""" +
            """\x{20000}-\x{3134F}"""
        /** One class and no alternation: Java takes a stack frame for every repetition of `(?:a|b)*`, and a text can be one long word. */
        val WORD = Regex("[$LETTER_OR_DIGIT][$LETTER_OR_DIGIT$MARK]*")
        val LETTER = Regex("(?s).$MARK*")
        val RUN = Regex("([$UNSPACED]+)|[^$UNSPACED]+")
        /** Composing puts the marks on a letter in order, which takes n * n steps for n of them. No text has more than 30 (Unicode's stream-safe format). */
        val TOO_MANY_MARKS = Regex("""(\p{M}{30})\p{M}+""")
        val UNSPACED_ONLY = Regex("[$UNSPACED]+")
        /** Hebrew and Arabic vowel points, which most texts leave out, and the joiners that only shape letters. */
        val UNWRITTEN = Regex(
            """[\x{0591}-\x{05BD}\x{05BF}\x{05C1}\x{05C2}\x{05C4}\x{05C5}\x{05C7}\x{0610}-\x{061A}\x{0640}\x{064B}-\x{065F}\x{0670}""" +
                """\x{06D6}-\x{06DC}\x{06DF}-\x{06E4}\x{06E7}\x{06E8}\x{06EA}-\x{06ED}\x{200C}\x{200D}]"""
        )
        val SPACES = Regex("""[\s\p{Z}\x{1C}-\x{1F}\x{85}]+""")
        val QUOTE_OR_STAR = Regex("""["*]""")
        val IDENTIFIER = Regex("""[$LETTER_OR_DIGIT$][$LETTER_OR_DIGIT$./:-]*""")
        val INNER_CAPITAL = Regex("[a-z][A-Z]")
        val DOTTED = Regex("""[A-Za-z]\.[A-Za-z]""")
        val DIGIT = Regex("""\p{Nd}""")
        val LATIN = Regex("[A-Za-z]")

        fun String.letters() = codePointCount(0, length)

        fun composed(text: String): String = Normalizer.normalize(TOO_MANY_MARKS.replace(text, "$1"), Normalizer.Form.NFC)

        /** Of a [composed] text. */
        fun tokens(text: String, runEnd: Boolean): List<String> =
            WORD.findAll(UNWRITTEN.replace(text, "")).flatMap { RUN.findAll(it.value.lowercase()) }.flatMap { run ->
                val letters = if (run.groups[1] == null) emptyList() else LETTER.findAll(run.value).map { it.value }.toList()
                if (letters.size < 2) listOf(run.value)
                else letters.zipWithNext { a, b -> a + b } + if (runEnd) listOf(letters.last()) else emptyList()
            }.toList()

        /** Of a [composed] text: names with an underscore or an inner capital, file names, paths, and words that mix letters and digits. */
        fun identifiers(text: String): List<String> =
            IDENTIFIER.findAll(text).map { it.value.trim('.', '/', ':', '-') }.filter { word ->
                word.letters() in MIN_IDENTIFIER_CHARS..MAX_IDENTIFIER_CHARS && ('_' in word || '/' in word || INNER_CAPITAL in word || DOTTED in word ||
                    DIGIT in word && LATIN in word)
            }.distinct().toList()

        private operator fun String.contains(pattern: Regex) = pattern.containsMatchIn(this)
    }
}
