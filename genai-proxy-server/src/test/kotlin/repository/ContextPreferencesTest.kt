package com.genflowly.repository

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ContextPreferences
import com.genflowly.models.ContextSettings
import com.genflowly.models.SnapshotSize
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** The context settings are stored with the other preferences, only when sent, and read back with defaults. */
class ContextPreferencesTest {

    private val ddb = mockk<DynamoDbClient>()
    private val repo = CustomerProfileRepository(ddb, KotlinLogging.logger("ContextPreferencesTest"))

    @Test
    fun `only the context fields sent are written`() = runTest {
        val update = slot<UpdateItemRequest>()
        every { ddb.updateItem(capture(update)) } returns UpdateItemResponse.builder().build()

        repo.savePreferences(
            "CU1", preferredModels = null, otherPreferences = null,
            context = ContextPreferences(turnsPerSnapshot = 3, snapshotModel = AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")),
        )
        val expression = update.captured.updateExpression()
        assertTrue(expression.contains("#contextTurnsPerSnapshot = :contextTurnsPerSnapshot"), expression)
        assertEquals("3", update.captured.expressionAttributeValues().getValue(":contextTurnsPerSnapshot").n())
        val model = update.captured.expressionAttributeValues().getValue(":contextSnapshotModel").m()
        assertEquals("OPENAI", model.getValue("aiVendor").s())
        assertEquals("gpt-5.4-nano", model.getValue("model").s())
        assertFalse(expression.contains("contextSnapshotsEnabled"))
        assertFalse(expression.contains("contextSnapshotSize"))

        repo.savePreferences("CU1", preferredModels = null, otherPreferences = null, indexChats = true)
        assertFalse(update.captured.updateExpression().contains("context"))
    }

    @Test
    fun `a blank snapshot model clears the stored one`() = runTest {
        val update = slot<UpdateItemRequest>()
        every { ddb.updateItem(capture(update)) } returns UpdateItemResponse.builder().build()

        repo.savePreferences(
            "CU1", preferredModels = null, otherPreferences = null,
            context = ContextPreferences(snapshotModel = AIConfig(AIVendor.OPENAI, "")),
        )
        assertTrue(update.captured.updateExpression().endsWith("REMOVE #contextSnapshotModel"), update.captured.updateExpression())
    }

    @Test
    fun `stored settings are read back, defaults filling the rest`() = runTest {
        val request = slot<GetItemRequest>()
        every { ddb.getItem(capture(request)) } returnsMany listOf(
            GetItemResponse.builder().item(
                mapOf(
                    "contextSnapshotsEnabled" to AttributeValue.builder().bool(false).build(),
                    "contextSnapshotSize" to AttributeValue.builder().s("small").build(),
                    "contextSnapshotModel" to AttributeValue.builder().m(
                        mapOf(
                            "aiVendor" to AttributeValue.builder().s("OPENAI").build(),
                            "model" to AttributeValue.builder().s("gpt-5.4-nano").build(),
                        )
                    ).build(),
                )
            ).build(),
            GetItemResponse.builder().build(),
        )

        val stored = repo.getContextSettings("CU1")
        assertEquals(
            ContextSettings(enabled = false, snapshotSize = SnapshotSize.SMALL, snapshotModel = AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")),
            stored
        )
        assertTrue(request.captured.projectionExpression().contains("#contextTurnsPerSnapshot"))
        assertEquals(ContextSettings(), repo.getContextSettings("CU2"))
    }

    @Test
    fun `the full preferences read carries the context fields`() = runTest {
        every { ddb.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().item(
            mapOf(
                "contextTurnsPerSnapshot" to AttributeValue.builder().n("4").build(),
                "contextRebuildEvery" to AttributeValue.builder().n("2").build(),
                "contextSummarizeAtPercent" to AttributeValue.builder().n("50").build(),
            )
        ).build()

        val prefs = repo.getAIConfigPreferences("CU1")!!
        assertEquals(4, prefs.contextTurnsPerSnapshot)
        assertEquals(2, prefs.contextRebuildEvery)
        assertEquals(50, prefs.contextSummarizeAtPercent)
        assertEquals(null, prefs.contextSnapshotsEnabled)
    }
}
