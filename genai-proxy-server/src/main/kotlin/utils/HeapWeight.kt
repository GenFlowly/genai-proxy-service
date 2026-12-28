package com.genflowly.utils

import com.genflowly.models.Instruction
import com.genflowly.models.Message
import com.genflowly.models.Part
import com.genflowly.models.PartBlock
import com.genflowly.models.TextBlock
import com.genflowly.models.api.CustomerMemory
import com.genflowly.repository.MessageHead
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/**
 * The heap a stored row takes while it is read, turned into an answer and written, estimated from its
 * content. Length alone is no measure: a character is one byte or two, and written as one to six.
 * Nothing that is kept may hold a stored log as objects: a dense one parses into many times its size
 * (`[0,0,0]` costs some 40 bytes a character), a real one into 12 to 16 times ([StoredJson]).
 */
object HeapWeight {
    /** What an item list keeps of one item before it reads its text (`repository/ItemHead`). */
    const val HEAD_BYTES = 500L
    /** The objects around a row's values: its map, the model object and the answer's own. */
    private const val ROW_BYTES = 2_000L
    private const val THREAD_MESSAGE_BYTES = 1_000L
    /** A message of a chat's map: its ids, times and numbers; a share of its usage. */
    private const val MAP_ENTRY_BYTES = 800L
    /** A turn of a chat's outline: its ids and sender, as objects and as JSON. */
    private const val OUTLINE_TURN_BYTES = 800L
    /** A memory's ids and times, as objects and as JSON. */
    private const val MEMORY_BYTES = 1_500L
    private const val VALUE_BYTES = 120L
    /** A block of an instruction; a part's box beside its text: ids, names, versions, who made it. */
    private const val BLOCK_BYTES = 200L
    private const val BOX_BYTES = 1_500L
    /** A parsed JSON object, array, and each further member of one, with its key, value and map entry. */
    private const val JSON_OBJECT_BYTES = 230L
    private const val JSON_ARRAY_BYTES = 90L
    private const val JSON_MEMBER_BYTES = 95L

    /**
     * The most [ofOpened] is for a message, over the bytes DynamoDB counts for it: a character held as two
     * bytes and written as six, one byte stored. The ids and names every row stores are more than an
     * eighth of [ROW_BYTES].
     */
    const val OPENED_PER_STORED_BYTE = 8L

    fun ofRow(row: Map<String, AttributeValue>): Long = ROW_BYTES + row.values.sumOf { ofValue(it) }

    /** A message as opening its conversation holds and writes it: its logs as text. */
    fun ofOpened(message: Message): Long = ROW_BYTES + ofText(message.text, parsed = false) +
        listOfNotNull(message.activityJson, message.webSourcesJson, message.learnedFactsJson, message.errorJson).sumOf { ofText(it, parsed = false) } +
        message.attachments.sumOf { file ->
            BLOCK_BYTES + listOfNotNull(file.attachmentId, file.s3Key, file.mediaType, file.filename).sumOf { ofText(it, parsed = false) }
        } + message.usageByModel.size * 2 * BLOCK_BYTES

    /** A message a chat's map keeps, without its content. */
    fun ofHead(head: MessageHead): Long = MAP_ENTRY_BYTES + (head.usage?.shares?.size ?: 0) * BLOCK_BYTES +
        listOfNotNull(head.previousMessageId, head.instructionId, head.instructionVersion).sumOf { it.length.toLong() }

    /** A turn of an outline while it is answered: its [replies]' ids and the start of its prompt. */
    fun ofOutlineTurn(replies: Int, preview: String): Long = OUTLINE_TURN_BYTES + replies * VALUE_BYTES + ofText(preview, parsed = false)

    /** A thread a generation keeps while it runs: its texts, tool exchanges and what is left of its logs, and once the request they are sent in. */
    fun ofThread(messages: List<Message>): Long = messages.sumOf { message ->
        THREAD_MESSAGE_BYTES + ofText(message.text, parsed = false) +
            listOfNotNull(message.toolCallsJson, message.toolResultsJson, message.activityJson, message.webSourcesJson).sumOf { ofText(it, parsed = true) }
    }

    /**
     * An instruction while a list or a Mac's page answers it: its text, its blocks (which repeat it, or
     * the text around its parts) and each part's box with the text it rendered with.
     */
    fun ofInstruction(row: Instruction): Long = ROW_BYTES + labels(row).sumOf { ofText(it, parsed = false) } +
        ofText(row.instructions, parsed = false, copies = if (row.blocks == null) 2 else 1) +
        row.blocks.orEmpty().sumOf { block ->
            when (block) {
                is TextBlock -> BLOCK_BYTES + ofText(block.text, parsed = false)
                is PartBlock -> BOX_BYTES
                else -> BLOCK_BYTES
            }
        } + row.frozen.values.sumOf { BLOCK_BYTES + ofText(it.name, parsed = false) + ofText(it.text, parsed = false) }

    /** A part while a list or a Mac's page answers it. */
    fun ofPart(part: Part): Long = ROW_BYTES + ofText(part.name, parsed = false) + ofText(part.text, parsed = false)

    /** A memory while the list answers it. */
    fun ofMemory(memory: CustomerMemory): Long = MEMORY_BYTES + ofText(memory.text, parsed = false) +
        ofText(memory.category.orEmpty(), parsed = false) + memory.placements.size * BLOCK_BYTES

    /** JSON an answer carries as elements: its objects, and every text held and written. */
    fun ofJson(element: JsonElement): Long = when (element) {
        is JsonObject -> JSON_OBJECT_BYTES + element.entries.sumOf { (key, value) -> JSON_MEMBER_BYTES + key.length + ofJson(value) }
        is JsonArray -> JSON_ARRAY_BYTES + element.sumOf { JSON_MEMBER_BYTES + ofJson(it) }
        is JsonPrimitive -> ofText(element.content, parsed = false)
    }

    /** An instruction kept in memory and nothing else. */
    fun held(row: Instruction): Long = ROW_BYTES + labels(row).sumOf(::held) + held(row.instructions) +
        row.blocks.orEmpty().sumOf { BLOCK_BYTES + if (it is TextBlock) held(it.text) else 0 } +
        row.frozen.values.sumOf { BLOCK_BYTES + held(it.name) + held(it.text) }

    /** A part kept in memory and nothing else. */
    fun held(part: Part): Long = ROW_BYTES + held(part.name) + held(part.text)

    private fun held(text: String): Long = text.length.toLong() * if (text.any { it > '\u00ff' }) 2 else 1

    /** An instruction's short texts; its maker decides how long they are. */
    private fun labels(row: Instruction): List<String> = listOfNotNull(row.name, row.icon, row.color, row.category) + row.tags.orEmpty()

    private fun ofValue(value: AttributeValue): Long = VALUE_BYTES + when {
        value.s() != null -> ofText(value.s(), parsed = false)
        value.hasM() -> value.m().values.sumOf { ofValue(it) }
        value.hasL() -> value.l().sumOf { ofValue(it) }
        value.hasSs() -> value.ss().sumOf { ofText(it, parsed = false) }
        else -> 0L
    }

    /** [text] held as a string and written out as JSON, [copies] times; when [parsed], held as the elements it parses into too. */
    fun ofText(text: String, parsed: Boolean, copies: Int = 1): Long {
        var written = 0L
        var elements = 0L
        var wide = false
        var quoted = false
        var escaped = false
        for (c in text) {
            written += when {
                c == '"' || c == '\\' || c == '\n' || c == '\r' || c == '\t' -> 2
                c < ' ' -> 6
                c < '\u0080' -> 1
                c < '\u0800' || c.isSurrogate() -> 2
                else -> 3
            }
            if (c > '\u00ff') wide = true
            if (!parsed) continue
            when {
                escaped -> escaped = false
                quoted -> if (c == '\\') escaped = true else if (c == '"') quoted = false
                c == '"' -> quoted = true
                c == '{' -> elements += JSON_OBJECT_BYTES
                c == '[' -> elements += JSON_ARRAY_BYTES
                c == ',' || c == ':' -> elements += JSON_MEMBER_BYTES
            }
        }
        val held = text.length.toLong() * if (wide) 2 else 1
        return (if (parsed) 2 * held else held) + copies * written + elements
    }
}
