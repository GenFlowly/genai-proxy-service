package com.genflowly.service

import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.PartMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.requireInput
import com.genflowly.models.FrozenPart
import com.genflowly.models.InstructionBlock
import com.genflowly.models.NewPartBlock
import com.genflowly.models.Part
import com.genflowly.models.PartBlock
import com.genflowly.models.TextBlock
import com.genflowly.models.api.InstructionPartResponse
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem

/**
 * An instruction's blocks as they publish (each part block resolved to the
 * text it renders with, each new part made) and as a reader sees them.
 */
class InstructionComposer(private val parts: PartService?) {

    /**
     * Published blocks, the part text each rendered with, their rendered
     * text, and the writes that make their new parts, which are [created].
     */
    data class Composed(
        val blocks: List<InstructionBlock>,
        val frozen: Map<String, FrozenPart>,
        val text: String,
        val writes: List<TransactWriteItem> = emptyList(),
        val created: List<Part> = emptyList(),
    )

    /**
     * [blocks] as [authorId] publishes them on [instructionId] over [base], the
     * published snapshot (null for a new instruction). A part may appear once.
     * A part block the author added or changed must name a part they can see,
     * and a pinned version it has; one unchanged since [base] that they can't
     * see keeps the text it rendered with. A new part needs a name and text
     * and is made as its creator's. With [system] (a re-render) the author's
     * visibility doesn't apply but [owner]'s, the instruction's: each part
     * they can see renders the version it names, its latest when it follows;
     * one they can't see, or that is gone, keeps the text it rendered with.
     */
    suspend fun compose(
        authorId: String,
        instructionId: String,
        blocks: List<InstructionBlock>,
        base: InstructionSnapshot?,
        system: Boolean = false,
        owner: String? = null,
    ): Composed {
        val before = base?.content.orEmpty().filterIsInstance<PartBlock>().associateBy { it.partId }
        val placed = mutableSetOf<String>()
        val published = mutableListOf<InstructionBlock>()
        val frozen = linkedMapOf<String, FrozenPart>()
        val writes = mutableListOf<TransactWriteItem>()
        val created = mutableListOf<Part>()
        for (block in blocks) {
            when (block) {
                is TextBlock -> published += block
                is NewPartBlock -> {
                    requireInput(block.name.isNotBlank() && block.text.isNotBlank(), InstructionMessage.INSTRUCTION_NEW_PART_EMPTY)
                    val maker = parts ?: invalidInput(InstructionMessage.INSTRUCTION_NEW_PART_EMPTY)
                    val (part, partWrites) = maker.newPart(authorId, block.name, block.text, fromInstructionId = instructionId)
                    placed += part.id
                    writes += partWrites
                    created += part
                    published += PartBlock(part.id, null)
                    frozen[part.id] = FrozenPart(part.name, part.version, part.text)
                }
                is PartBlock -> {
                    requireInput(placed.add(block.partId), InstructionMessage.INSTRUCTION_PART_DUPLICATE)
                    val previous = base?.frozen?.get(block.partId)
                    frozen[block.partId] = if (system) {
                        systemRendered(block, previous, owner ?: authorId)
                    } else {
                        rendered(authorId, block, unchanged = before[block.partId] == block, previous = previous)
                    }
                    published += block
                }
            }
        }
        return Composed(published, frozen, InstructionRenderer.render(published, frozen), writes, created)
    }

    private suspend fun rendered(authorId: String, block: PartBlock, unchanged: Boolean, previous: FrozenPart?): FrozenPart {
        val name = previous?.name ?: block.partId
        val parts = parts ?: invalidInput(PartMessage.PART_NOT_FOUND, "name" to name, "partId" to block.partId)
        val latest = parts.latest(block.partId, consistent = true) ?: invalidInput(PartMessage.PART_NOT_FOUND, "name" to name, "partId" to block.partId)
        if (parts.accessOf(authorId, latest) == null) {
            if (unchanged && previous != null) return previous
            invalidInput(PartMessage.PART_NOT_FOUND, "name" to name, "partId" to block.partId)
        }
        val row = block.version?.let { pinned ->
            parts.versionOf(block.partId, pinned)
                ?: invalidInput(PartMessage.PART_VERSION_NOT_FOUND, "name" to latest.name, "version" to pinned, "partId" to block.partId)
        } ?: latest
        return FrozenPart(row.name, row.version, row.text)
    }

    private suspend fun systemRendered(block: PartBlock, previous: FrozenPart?, owner: String): FrozenPart {
        val name = previous?.name ?: block.partId
        val latest = parts?.latestSeenBy(owner, block.partId)
        val row = if (latest == null) null else if (block.version != null) parts?.versionOf(block.partId, block.version) else latest
        return row?.let { FrozenPart(it.name, it.version, it.text) } ?: previous ?: invalidInput(PartMessage.PART_NOT_FOUND, "name" to name, "partId" to block.partId)
    }

    /**
     * One entry per part block of [blocks], as [readerId] sees that part,
     * through [seen] when the request has one for [readerId] (a list reads
     * every instruction's parts through one), else through one of its own.
     * A part they can't see is told from a deleted one, and its maker named,
     * only when these blocks were published with it ([frozen]): anyone can put
     * any id in a draft.
     */
    suspend fun describe(
        readerId: String,
        blocks: List<InstructionBlock>,
        frozen: Map<String, FrozenPart>,
        seen: PartService.Reader? = null,
    ): List<InstructionPartResponse> {
        val placed = blocks.filterIsInstance<PartBlock>()
        if (placed.isEmpty()) return emptyList()
        val reader = seen ?: parts?.readerFor(readerId)?.also { it.load(placed.map { block -> block.partId }) }
        return placed.map { block ->
            val shown = frozen[block.partId]
            val latest = reader?.latest(block.partId)
            val access = latest?.let { reader.access(it) }
            if (latest == null || access == null) {
                InstructionPartResponse(
                    partId = block.partId,
                    name = shown?.name.orEmpty(),
                    creatorName = latest?.takeIf { shown != null }?.let { reader.shownCreatorName(it) },
                    version = block.version,
                    renderedVersion = shown?.version,
                    unavailable = true,
                    deleted = reader != null && (latest == null || shown == null),
                    text = shown?.text.orEmpty(),
                )
            } else {
                InstructionPartResponse(
                    partId = block.partId,
                    name = latest.name.orEmpty(),
                    creatorName = reader.creatorName(latest.creator),
                    visibility = access.visibility,
                    role = access.role,
                    version = block.version,
                    renderedVersion = shown?.version,
                    latestVersion = latest.version,
                    text = shown?.text.orEmpty(),
                )
            }
        }
    }
}
