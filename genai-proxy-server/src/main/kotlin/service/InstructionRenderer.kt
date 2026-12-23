package com.genflowly.service

import com.genflowly.models.FrozenPart
import com.genflowly.models.InstructionBlock
import com.genflowly.models.NewPartBlock
import com.genflowly.models.PartBlock
import com.genflowly.models.TextBlock

/**
 * An instruction's blocks as the one text every reader uses. The Mac app and
 * iOS render the same way; the fixtures in test resources `render-fixtures/`
 * hold them to it byte for byte.
 */
object InstructionRenderer {

    /**
     * Exactly one text block renders as it is. Otherwise each block gives a
     * segment (a part block the text [partText] finds for it, else its
     * [frozen] text), trimmed of spaces, tabs, CR and LF at both ends; empty
     * segments are dropped and the rest joined by one blank line.
     */
    fun render(
        blocks: List<InstructionBlock>,
        frozen: Map<String, FrozenPart> = emptyMap(),
        partText: (PartBlock) -> String? = { null },
    ): String {
        (blocks.singleOrNull() as? TextBlock)?.let { return it.text }
        return blocks.mapNotNull { block ->
            when (block) {
                is TextBlock -> block.text
                is PartBlock -> partText(block) ?: frozen[block.partId]?.text
                is NewPartBlock -> block.text
            }?.let(::trimSegment)?.takeIf { it.isNotEmpty() }
        }.joinToString(SEPARATOR)
    }

    /**
     * [blocks] with [partId]'s box turned into [text], and every run of text
     * blocks side by side joined into one the way [render] joins segments, so
     * the instruction reads the same and the sheet shows one paragraph break
     * where the box was.
     */
    fun partAsText(blocks: List<InstructionBlock>, partId: String, text: String): List<InstructionBlock> {
        val joined = mutableListOf<InstructionBlock>()
        val run = mutableListOf<TextBlock>()
        fun flush() {
            if (run.size == 1) joined += run.single()
            else if (run.size > 1) joined += TextBlock(run.map { trimSegment(it.text) }.filter { it.isNotEmpty() }.joinToString(SEPARATOR))
            run.clear()
        }
        for (block in blocks) {
            val shown = if (block is PartBlock && block.partId == partId) TextBlock(text) else block
            if (shown is TextBlock) run += shown else {
                flush()
                joined += shown
            }
        }
        flush()
        return joined
    }

    /** [segment] without ' ', '\t', '\r' and '\n' at either end; other whitespace (a non-breaking space) stays. */
    fun trimSegment(segment: String): String = segment.trim { it == ' ' || it == '\t' || it == '\r' || it == '\n' }

    private const val SEPARATOR = "\n\n"
}
