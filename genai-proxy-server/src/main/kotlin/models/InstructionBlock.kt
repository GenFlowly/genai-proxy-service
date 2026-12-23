package com.genflowly.models

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json

/**
 * One piece of an instruction's content, discriminated in JSON by `type`:
 * text, a part placed by id, or a part still being written in a draft.
 */
@Serializable
sealed class InstructionBlock

@Serializable
@SerialName("text")
data class TextBlock(val text: String = "") : InstructionBlock()

/** A part placed in the instruction: pinned to [version], or following its latest when null. */
@Serializable
@SerialName("part")
data class PartBlock(val partId: String, val version: Int? = null) : InstructionBlock()

/** A part written in a draft that doesn't exist yet; publishing makes it a part and this a [PartBlock] following it. */
@Serializable
@SerialName("newpart")
data class NewPartBlock(val name: String = "", val text: String = "") : InstructionBlock()

/** The part text a published part block rendered with, kept so the instruction still reads when the part can't be. */
@Serializable
data class FrozenPart(val name: String = "", val version: Int = 0, val text: String = "")

/** Blocks and frozen parts as stored text, read leniently. */
object InstructionBlocksJson {
    val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val blocks = ListSerializer(InstructionBlock.serializer())
    private val frozen = MapSerializer(String.serializer(), FrozenPart.serializer())

    fun encodeBlocks(value: List<InstructionBlock>): String = json.encodeToString(blocks, value)
    fun decodeBlocks(text: String): List<InstructionBlock>? = runCatching { json.decodeFromString(blocks, text) }.getOrNull()
    fun encodeFrozen(value: Map<String, FrozenPart>): String = json.encodeToString(frozen, value)
    fun decodeFrozen(text: String): Map<String, FrozenPart> = runCatching { json.decodeFromString(frozen, text) }.getOrDefault(emptyMap())
}
