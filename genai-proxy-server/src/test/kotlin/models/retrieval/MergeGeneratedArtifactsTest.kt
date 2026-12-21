package com.genflowly.models.retrieval

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

/** A turn's generated files, gathered from every event that carries them: each file once. */
class MergeGeneratedArtifactsTest {

    private fun file(id: String) = """{"artifact_id":"$id","key":"artifacts/$id.pdf","media_type":"application/pdf","filename":"$id.pdf"}"""

    private fun ids(json: String) = parseGeneratedArtifacts(json).map { it.attachmentId }

    @Test
    fun `the first event's files are kept as they came`() {
        assertEquals(listOf("a", "b"), ids(mergeGeneratedArtifacts(null, "[${file("a")},${file("b")}]")))
    }

    @Test
    fun `a file already held is not added again, a new one is`() {
        val merged = mergeGeneratedArtifacts("[${file("a")}]", "[${file("a")},${file("b")}]")

        assertEquals(listOf("a", "b"), ids(merged))
    }

    @Test
    fun `a file twice in one event is kept once`() {
        assertEquals(listOf("a"), ids(mergeGeneratedArtifacts(null, "[${file("a")},${file("a")}]")))
    }

    @Test
    fun `a malformed event keeps what was held`() {
        val held = "[${file("a")}]"

        assertEquals(held, mergeGeneratedArtifacts(held, "not json"))
        assertEquals(listOf("b"), ids(mergeGeneratedArtifacts("not json", "[${file("b")}]")))
    }
}
