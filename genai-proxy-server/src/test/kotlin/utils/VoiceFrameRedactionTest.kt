package com.genflowly.utils

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * Voice error frames relayed to the client lose any key the vendor quoted
 * (UA-505); audio and transcript frames are passed through untouched.
 */
class VoiceFrameRedactionTest {

    private val key = "sk-proj-" + (1..40).joinToString("") { "AbC9".substring(it % 4, it % 4 + 1) }
    private val marker = SecretRedaction.MARKER

    @Test
    fun `a vendor error frame loses the key and keeps its words`() {
        val frame = """{"type":"error","message":"Incorrect API key provided: $key. You can find your API key at https://platform.openai.com/account/api-keys."}"""
        val out = VoiceFrameRedaction.redact(frame)
        assertFalse(out.contains(key), out)
        assertTrue(out.contains("\"type\":\"error\""), out)
        assertTrue(out.contains("Incorrect API key provided: $marker"), out)
    }

    @Test
    fun `the retrieval server's connect failure is scrubbed too`() {
        val frame = """{"type":"error","message":"Failed to connect to openai: Error code: 401 - {'error': {'message': 'Incorrect API key provided: ${key.take(10)}...${key.takeLast(4)}'}}"}"""
        val out = VoiceFrameRedaction.redact(frame)
        assertFalse(out.contains(key.takeLast(4)), out)
        assertTrue(out.contains("Failed to connect to openai"), out)
    }

    @Test
    fun `a nested error object is scrubbed`() {
        val frame = """{"type":"error","error":{"type":"invalid_request_error","code":"invalid_api_key","message":"Incorrect API key provided: $key"}}"""
        val out = VoiceFrameRedaction.redact(frame)
        assertFalse(out.contains(key), out)
        assertTrue(out.contains("\"code\":\"invalid_api_key\""), out)
    }

    @Test
    fun `other frames are returned as the same object`() {
        val audio = """{"type":"response.audio.delta","delta":"UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAAB9AAACABAAZGF0YQAAAAA="}"""
        assertSame(audio, VoiceFrameRedaction.redact(audio))
        val transcript = """{"type":"response.audio_transcript.done","transcript":"There was no error today."}"""
        assertEquals(transcript, VoiceFrameRedaction.redact(transcript))
    }

    @Test
    fun `a frame that mentions an error but is not JSON is still scrubbed`() {
        val out = VoiceFrameRedaction.redact("error: Bearer $key refused")
        assertFalse(out.contains(key), out)
    }
}
