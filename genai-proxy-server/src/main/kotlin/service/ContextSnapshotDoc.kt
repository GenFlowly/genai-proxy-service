package com.genflowly.service

import com.genflowly.models.SnapshotSize
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** One line of a snapshot section, tagged with the turn that established it. */
@Serializable
data class SnapshotItem(val text: String = "", val t: Int = 0)

@Serializable
data class SnapshotAttachment(
    val attachmentId: String = "",
    val filename: String = "",
    val kind: String = "",
    val t: Int = 0,
    /** What was read from it, when anything was. */
    val note: String = "",
)

@Serializable
data class SnapshotSource(
    /** The citation number the reply used ([n]). */
    val n: Int? = null,
    val kind: String = "",
    val title: String = "",
    val url: String? = null,
    val t: Int = 0,
)

/** A turn's line; [through] closes a range of older turns merged into one line. */
@Serializable
data class SnapshotTimelineLine(val t: Int = 0, val through: Int? = null, val line: String = "")

/**
 * What a context snapshot keeps of a conversation branch: the structured
 * document the CONTEXT_SNAPSHOT agent edits and [SnapshotRenderer] turns into
 * the `<conversation_snapshot>` block. Every item names its turn (T-number);
 * the ids behind each turn live on the snapshot item, never in this text.
 */
@Serializable
data class SnapshotDoc(
    val goal: String = "",
    val decisions: List<SnapshotItem> = emptyList(),
    val facts: List<SnapshotItem> = emptyList(),
    val open: List<SnapshotItem> = emptyList(),
    val attachments: List<SnapshotAttachment> = emptyList(),
    val sources: List<SnapshotSource> = emptyList(),
    val conventions: List<SnapshotItem> = emptyList(),
    val timeline: List<SnapshotTimelineLine> = emptyList(),
) {
    companion object {
        /** Vendor-enforced output shape of the CONTEXT_SNAPSHOT agent: the document itself. */
        val SCHEMA: JsonObject = buildJsonObject {
            put("type", "object")
            putJsonObject("properties") {
                putJsonObject("goal") {
                    put("type", "string")
                    put("description", "What the user is doing in this conversation and where it stands.")
                }
                put("decisions", itemListSchema("Choices made and why."))
                put("facts", itemListSchema("Established facts, numbers, names, constraints."))
                put("open", itemListSchema("Unanswered questions and pending asks."))
                putJsonObject("attachments") {
                    put("type", "array")
                    putJsonObject("items") {
                        put("type", "object")
                        putJsonObject("properties") {
                            putJsonObject("attachmentId") { put("type", "string") }
                            putJsonObject("filename") { put("type", "string") }
                            putJsonObject("kind") { put("type", "string") }
                            putJsonObject("t") { put("type", "integer") }
                            putJsonObject("note") { put("type", "string"); put("description", "What was read from it.") }
                        }
                        putJsonArray("required") { add("filename"); add("t") }
                    }
                }
                putJsonObject("sources") {
                    put("type", "array")
                    putJsonObject("items") {
                        put("type", "object")
                        putJsonObject("properties") {
                            putJsonObject("n") { put("type", "integer"); put("description", "The [n] the reply cited it as.") }
                            putJsonObject("kind") { put("type", "string") }
                            putJsonObject("title") { put("type", "string") }
                            putJsonObject("url") { put("type", "string") }
                            putJsonObject("t") { put("type", "integer") }
                        }
                        putJsonArray("required") { add("title"); add("t") }
                    }
                }
                put("conventions", itemListSchema("Language, units, names, tone and format the user asked for."))
                putJsonObject("timeline") {
                    put("type", "array")
                    put("description", "One short line per turn: what the user asked and what the reply did.")
                    putJsonObject("items") {
                        put("type", "object")
                        putJsonObject("properties") {
                            putJsonObject("t") { put("type", "integer") }
                            putJsonObject("through") { put("type", "integer"); put("description", "Last turn of a merged range.") }
                            putJsonObject("line") { put("type", "string") }
                        }
                        putJsonArray("required") { add("t"); add("line") }
                    }
                }
            }
            putJsonArray("required") { add("goal"); add("timeline") }
        }

        private fun itemListSchema(description: String): JsonObject = buildJsonObject {
            put("type", "array")
            put("description", description)
            putJsonObject("items") {
                put("type", "object")
                putJsonObject("properties") {
                    putJsonObject("text") { put("type", "string") }
                    putJsonObject("t") { put("type", "integer"); put("description", "Turn number (T-number) that established it.") }
                }
                putJsonArray("required") { add("text"); add("t") }
            }
        }
    }
}

/**
 * Per-section limits of a snapshot, proportional to its size setting
 * (medium: goal 80 words, 15 decisions, 40 facts, 10 open, 20 attachments,
 * 30 sources, 10 conventions, 30 timeline lines of 25 words).
 */
data class SnapshotCaps(
    val goalWords: Int,
    val decisions: Int,
    val facts: Int,
    val open: Int,
    val attachments: Int,
    val sources: Int,
    val conventions: Int,
    val timeline: Int,
    val timelineWords: Int = 25,
    val itemWords: Int = 40,
    /** Rendered tokens the agent aims for. */
    val targetTokens: Int,
    /** Rendered tokens the trimmed document never exceeds. */
    val hardCapTokens: Int,
) {
    /** The limits as the agent's prompt states them. */
    fun describe(): String =
        "about $targetTokens tokens in all (never more than $hardCapTokens); goal at most $goalWords words; " +
            "at most $decisions decisions, $facts facts, $open open questions, $attachments attachments, " +
            "$sources sources, $conventions conventions, $timeline timeline lines; each item at most $itemWords words, " +
            "each timeline line at most $timelineWords words"

    companion object {
        fun of(size: SnapshotSize): SnapshotCaps {
            val scale = size.tokens / SnapshotSize.MEDIUM.tokens.toDouble()
            fun scaled(medium: Int) = maxOf(1, Math.round(medium * scale).toInt())
            return SnapshotCaps(
                goalWords = scaled(80),
                decisions = scaled(15),
                facts = scaled(40),
                open = scaled(10),
                attachments = scaled(20),
                sources = scaled(30),
                conventions = scaled(10),
                timeline = scaled(30),
                targetTokens = size.tokens,
                hardCapTokens = size.tokens * 3 / 2,
            )
        }
    }
}

/** Tokens ≈ characters ÷ 4, the estimate the whole context budget uses. */
internal fun estimateTokens(chars: Int): Int = (chars + 3) / 4

/**
 * Makes a document the agent returned safe to keep: items with no text or
 * with a turn outside [firstTurn]..[lastTurn] are dropped, texts are cut to
 * their word limits, repeats are dropped, a folded turn the timeline skipped
 * gets a line from its user message ([fallbackLines]), and the result is
 * trimmed to [caps] by [SnapshotTrimmer]. Throws when nothing usable is left.
 */
object SnapshotValidator {
    fun sanitize(
        doc: SnapshotDoc,
        caps: SnapshotCaps,
        firstTurn: Int,
        lastTurn: Int,
        /** Turn → a line for each turn this call folded, used when the agent wrote none. */
        fallbackLines: Map<Int, String> = emptyMap(),
    ): SnapshotDoc {
        val known = firstTurn..lastTurn
        fun items(list: List<SnapshotItem>) = list
            .filter { it.t in known && it.text.isNotBlank() }
            .map { it.copy(text = words(it.text, caps.itemWords)) }
            .distinctBy { it.text.lowercase() }
        val timeline = doc.timeline
            .filter { it.t in known && it.line.isNotBlank() }
            .map { line ->
                line.copy(
                    through = line.through?.takeIf { it > line.t && it in known },
                    line = words(stripTurnPrefix(line.line), caps.timelineWords),
                )
            }
            .sortedBy { it.t }
            .distinctBy { it.t }
        val covered = timeline.flatMap { it.t..(it.through ?: it.t) }.toSet()
        val filled = (timeline + fallbackLines.filterKeys { it in known && it !in covered }
            .map { (t, line) -> SnapshotTimelineLine(t, null, words(line, caps.timelineWords)) })
            .sortedBy { it.t }
        val sanitized = SnapshotDoc(
            goal = words(doc.goal.trim(), caps.goalWords),
            decisions = items(doc.decisions),
            facts = items(doc.facts),
            open = items(doc.open),
            attachments = doc.attachments
                .filter { it.t in known && (it.filename.isNotBlank() || it.attachmentId.isNotBlank()) }
                .map { it.copy(note = words(it.note, caps.itemWords)) }
                .distinctBy { it.attachmentId.ifBlank { it.filename } },
            sources = doc.sources
                .filter { it.t in known && (it.title.isNotBlank() || !it.url.isNullOrBlank()) }
                .map { it.copy(title = words(it.title, caps.itemWords), url = it.url?.takeIf { url -> url.isNotBlank() }) }
                .distinctBy { it.url ?: it.title },
            conventions = items(doc.conventions),
            timeline = filled,
        )
        check(sanitized.goal.isNotBlank() || sanitized.timeline.isNotEmpty()) { "snapshot has neither a goal nor a timeline" }
        return SnapshotTrimmer.trim(sanitized, caps)
    }

    /** At most [max] words of [text], whitespace collapsed. */
    internal fun words(text: String, max: Int): String {
        val all = text.trim().split(WHITESPACE).filter { it.isNotEmpty() }
        return if (all.size <= max) all.joinToString(" ") else all.take(max).joinToString(" ") + "…"
    }

    /** Lines the agent wrote as "T4: …" keep only their text; the renderer adds the number. */
    private fun stripTurnPrefix(line: String) = line.trim().replace(TURN_PREFIX, "")

    private val WHITESPACE = Regex("\\s+")
    private val TURN_PREFIX = Regex("^T\\d+(\\s*[–-]\\s*T?\\d+)?\\s*:\\s*")
}

/**
 * Deterministic trimming to the size setting: every section to its count
 * cap (the oldest items go first; the oldest timeline lines merge into
 * ranges), then, while the rendered block is over the hard cap, timeline
 * ranges merge first, then the oldest facts go, then the oldest sources,
 * decisions, attachments, open questions and conventions, and last the goal
 * shortens. The same document always trims to the same result.
 */
object SnapshotTrimmer {
    fun trim(doc: SnapshotDoc, caps: SnapshotCaps): SnapshotDoc {
        var current = doc.copy(
            decisions = newest(doc.decisions, caps.decisions) { it.t },
            facts = newest(doc.facts, caps.facts) { it.t },
            open = newest(doc.open, caps.open) { it.t },
            attachments = newest(doc.attachments, caps.attachments) { it.t },
            sources = newest(doc.sources, caps.sources) { it.t },
            conventions = newest(doc.conventions, caps.conventions) { it.t },
        )
        while (current.timeline.size > caps.timeline) current = current.copy(timeline = mergeOldest(current.timeline, caps))
        while (tokensOf(current) > caps.hardCapTokens) {
            current = when {
                current.timeline.size > 2 -> current.copy(timeline = mergeOldest(current.timeline, caps))
                current.facts.isNotEmpty() -> current.copy(facts = dropOldest(current.facts) { it.t })
                current.sources.isNotEmpty() -> current.copy(sources = dropOldest(current.sources) { it.t })
                current.decisions.isNotEmpty() -> current.copy(decisions = dropOldest(current.decisions) { it.t })
                current.attachments.isNotEmpty() -> current.copy(attachments = dropOldest(current.attachments) { it.t })
                current.open.isNotEmpty() -> current.copy(open = dropOldest(current.open) { it.t })
                current.conventions.isNotEmpty() -> current.copy(conventions = dropOldest(current.conventions) { it.t })
                current.timeline.size > 1 -> current.copy(timeline = mergeOldest(current.timeline, caps))
                else -> {
                    val words = current.goal.split(' ')
                    if (words.size <= 1) return current
                    current.copy(goal = SnapshotValidator.words(current.goal, words.size / 2))
                }
            }
        }
        return current
    }

    /** Rendered size of [doc], the measure the caps are set in. */
    fun tokensOf(doc: SnapshotDoc): Int = estimateTokens(SnapshotRenderer.render(doc, 1, 1).length)

    /** The [max] newest items (by turn), in their order; ties keep the later item. */
    private fun <T> newest(items: List<T>, max: Int, turn: (T) -> Int): List<T> {
        if (items.size <= max) return items
        val kept = items.withIndex()
            .sortedWith(compareByDescending<IndexedValue<T>> { turn(it.value) }.thenByDescending { it.index })
            .take(max)
            .map { it.index }
            .toSet()
        return items.filterIndexed { index, _ -> index in kept }
    }

    private fun <T> dropOldest(items: List<T>, turn: (T) -> Int): List<T> {
        val oldest = items.withIndex().minWithOrNull(compareBy<IndexedValue<T>> { turn(it.value) }.thenBy { it.index })
            ?: return items
        return items.filterIndexed { index, _ -> index != oldest.index }
    }

    /** The two oldest timeline lines as one range line. */
    private fun mergeOldest(timeline: List<SnapshotTimelineLine>, caps: SnapshotCaps): List<SnapshotTimelineLine> {
        if (timeline.size < 2) return timeline
        val sorted = timeline.sortedBy { it.t }
        val (first, second) = sorted[0] to sorted[1]
        // Half the words for each side, so the older range keeps a gist and the newer turn its own.
        val half = caps.timelineWords / 2
        val merged = SnapshotTimelineLine(
            t = first.t,
            through = second.through ?: second.t,
            line = SnapshotValidator.words(first.line.removeSuffix("…"), half).removeSuffix("…") + "; " +
                SnapshotValidator.words(second.line, caps.timelineWords - half),
        )
        return listOf(merged) + sorted.drop(2)
    }
}

/**
 * What the prompt says when it leaves out the oldest turns and no snapshot
 * stands for them. Always the same bytes, as the block of a snapshot is.
 */
object LeftOutNote {
    private const val MISSING = "Older turns of this conversation are not here: it is longer than you can read at once. " +
        "The turns that follow are its latest, word for word."
    private const val HONEST = "When something depends on the older turns, say that you no longer have them instead of guessing what they said."

    const val TEXT = "<earlier_turns_missing>\n$MISSING\n$HONEST\n</earlier_turns_missing>"

    /** For a turn that has the engine's tools. */
    const val WITH_SEARCH = "<earlier_turns_missing>\n$MISSING\nSearch earlier exchanges: search_knowledge_base(scope=\"this_conversation\").\n$HONEST\n</earlier_turns_missing>"
}

/**
 * Turns a snapshot document into the `<conversation_snapshot>` block that
 * opens the first verbatim user turn. Deterministic: the same document and
 * turn range always render to the same bytes, so the block keeps the
 * vendor's prompt cache between checkpoints.
 */
object SnapshotRenderer {
    fun render(doc: SnapshotDoc, throughTurn: Int, nextTurn: Int): String = buildString {
        appendLine("<conversation_snapshot turns=\"1–$throughTurn\">")
        if (doc.goal.isNotBlank()) appendLine("Goal: ${oneLine(doc.goal)}")
        section("Decisions", doc.decisions)
        section("Facts", doc.facts)
        section("Open questions", doc.open)
        if (doc.attachments.isNotEmpty()) {
            appendLine("Attachments: " + doc.attachments.joinToString(" · ") { a ->
                val name = a.filename.ifBlank { a.attachmentId }
                val note = a.note.takeIf { it.isNotBlank() }?.let { "; ${oneLine(it)}" }.orEmpty()
                "${oneLine(name)} (T${a.t}$note)"
            })
        }
        if (doc.sources.isNotEmpty()) {
            appendLine("Sources: " + doc.sources.joinToString(" · ") { s ->
                val number = s.n?.let { "[$it] " }.orEmpty()
                val url = s.url?.let { " — $it" }.orEmpty()
                "$number${oneLine(s.title)}$url (T${s.t})"
            })
        }
        if (doc.conventions.isNotEmpty()) {
            appendLine("Conventions: " + doc.conventions.joinToString(" · ") { "${oneLine(it.text)} (T${it.t})" })
        }
        if (doc.timeline.isNotEmpty()) {
            appendLine("Turn by turn:")
            doc.timeline.forEach { line ->
                val label = line.through?.let { "T${line.t}–T$it" } ?: "T${line.t}"
                appendLine("$label: ${oneLine(line.line)}")
            }
        }
        val missing = throughTurn + 1 until nextTurn
        if (missing.isEmpty()) appendLine("Turns $nextTurn onward follow verbatim; the turns before are only summarized here.")
        else appendLine("Turns $nextTurn onward follow verbatim; turns ${missing.first}–${missing.last} are not here, and the turns before them are only summarized.")
        appendLine("To quote or check an earlier turn word for word (the first message is T1), call read_conversation_turn(t).")
        appendLine("Search earlier exchanges: search_knowledge_base(scope=\"this_conversation\").")
        append("</conversation_snapshot>")
    }

    private fun StringBuilder.section(title: String, items: List<SnapshotItem>) {
        if (items.isEmpty()) return
        appendLine("$title:")
        items.forEach { appendLine("- (T${it.t}) ${oneLine(it.text)}") }
    }

    private fun oneLine(text: String) = text.replace(Regex("\\s*\\n\\s*"), " ").trim()
}
