package com.genflowly.models

import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.api.AIConfigPreferences
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

/** Settings › Defaults › Context: never-set fields read as the defaults, and a save out of range is refused by code. */
class ContextSettingsTest {

    @Test
    fun `nothing stored reads as the defaults`() {
        val settings = ContextSettings.of(null)
        assertEquals(true, settings.enabled)
        assertEquals(70, settings.summarizeAtPercent)
        assertEquals(6, settings.turnsPerSnapshot)
        assertEquals(SnapshotSize.MEDIUM, settings.snapshotSize)
        assertEquals(2000, settings.snapshotSize.tokens)
        assertEquals(5, settings.rebuildEvery)
        assertNull(settings.snapshotModel)
        assertEquals(ContextSettings.of(AIConfigPreferences()), settings)
    }

    @Test
    fun `stored values are read, and a stored value out of range falls back to its default`() {
        val stored = ContextSettings.of(
            AIConfigPreferences(
                contextSnapshotsEnabled = false,
                contextSummarizeAtPercent = 85,
                contextTurnsPerSnapshot = 3,
                contextSnapshotSize = "large",
                contextRebuildEvery = 1,
                contextSnapshotModel = AIConfig(AIVendor.OPENAI, "gpt-5.4-nano"),
            )
        )
        assertEquals(ContextSettings(false, 85, 3, SnapshotSize.LARGE, 1, AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")), stored)

        val odd = ContextSettings.of(
            AIConfigPreferences(
                contextSummarizeAtPercent = 60,
                contextTurnsPerSnapshot = 2,
                contextSnapshotSize = "huge",
                contextRebuildEvery = 0,
                contextSnapshotModel = AIConfig(AIVendor.OPENAI, ""),
            )
        )
        assertEquals(ContextSettings(), odd)
    }

    @Test
    fun `every choice in range saves`() {
        for (percent in listOf(50, 70, 85)) ContextSettings.validate(AIConfigPreferences(contextSummarizeAtPercent = percent))
        for (c in 3..20) ContextSettings.validate(AIConfigPreferences(contextTurnsPerSnapshot = c))
        for (size in listOf("small", "medium", "large")) ContextSettings.validate(AIConfigPreferences(contextSnapshotSize = size))
        for (k in 1..20) ContextSettings.validate(AIConfigPreferences(contextRebuildEvery = k))
        ContextSettings.validate(AIConfigPreferences())
        ContextSettings.validate(null)
    }

    @Test
    fun `values out of range are refused with their own code`() {
        fun codeOf(prefs: AIConfigPreferences) = assertFailsWith<InvalidInputException> { ContextSettings.validate(prefs) }

        assertEquals(GenerationMessage.GENERATION_CONTEXT_SUMMARIZE_AT_INVALID, codeOf(AIConfigPreferences(contextSummarizeAtPercent = 60)).serverMessage)
        val turns = codeOf(AIConfigPreferences(contextTurnsPerSnapshot = 2))
        assertEquals(GenerationMessage.GENERATION_CONTEXT_TURNS_PER_SNAPSHOT_INVALID, turns.serverMessage)
        assertEquals(mapOf("min" to "3", "max" to "20"), turns.params)
        assertEquals(GenerationMessage.GENERATION_CONTEXT_TURNS_PER_SNAPSHOT_INVALID, codeOf(AIConfigPreferences(contextTurnsPerSnapshot = 21)).serverMessage)
        assertEquals(GenerationMessage.GENERATION_CONTEXT_SNAPSHOT_SIZE_INVALID, codeOf(AIConfigPreferences(contextSnapshotSize = "Medium")).serverMessage)
        assertEquals(GenerationMessage.GENERATION_CONTEXT_REBUILD_EVERY_INVALID, codeOf(AIConfigPreferences(contextRebuildEvery = 0)).serverMessage)
        assertEquals(GenerationMessage.GENERATION_CONTEXT_REBUILD_EVERY_INVALID, codeOf(AIConfigPreferences(contextRebuildEvery = 21)).serverMessage)
    }

    @Test
    fun `a save without context fields carries no context update`() {
        assertNull(ContextPreferences.of(null))
        assertNull(ContextPreferences.of(AIConfigPreferences(indexChats = true)))
        assertEquals(ContextPreferences(turnsPerSnapshot = 4), ContextPreferences.of(AIConfigPreferences(contextTurnsPerSnapshot = 4)))
    }
}
