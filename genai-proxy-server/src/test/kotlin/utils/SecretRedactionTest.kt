package com.genflowly.utils

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Vendor error text never carries any part of a key out: each vendor's real
 * 401 wording, fed a fake key, comes back with its plain words and without
 * a single 4-character slice of the key.
 */
class SecretRedactionTest {

    private val marker = SecretRedaction.MARKER

    /** A key-shaped string made at run time, so the source holds no key-shaped literal for the secret scan. */
    private fun fakeKey(prefix: String, length: Int, seed: Long = 7): String {
        val alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
        var x = seed
        return prefix + (1..length).map {
            x = (x * 1_103_515_245 + 12_345) and 0x7fff_ffff
            alphabet[(x % alphabet.length).toInt()]
        }.joinToString("")
    }

    private fun assertNoSliceOf(key: String, text: String?) {
        val out = text.orEmpty()
        key.windowed(4).forEach { slice ->
            assertFalse(slice in out, "\"$slice\" of the key survived in: $out")
        }
    }

    private fun assertKept(words: String, text: String?) =
        assertTrue(text.orEmpty().contains(words), "\"$words\" missing from: $text")

    private val openAiSite = "You can find your API key at https://platform.openai.com/account/api-keys."

    @Test
    fun `OpenAI's elided key is removed and its sentence kept`() {
        val key = fakeKey("sk-proj-", 40)
        val tail = key.takeLast(4)
        listOf(
            "Incorrect API key provided: ${key.take(11)}...$tail. $openAiSite",
            "Incorrect API key provided: ${key.take(8)}${"*".repeat(44)}$tail. $openAiSite",
            "Error code: 401 - {'error': {'message': 'Incorrect API key provided: ${key.take(10)}…$tail.', " +
                "'type': 'invalid_request_error', 'param': None, 'code': 'invalid_api_key'}}",
        ).forEach { vendorText ->
            val out = SecretRedaction.redact(vendorText)
            assertNoSliceOf(key, out)
            assertKept("Incorrect API key provided: $marker", out)
        }
        assertKept(openAiSite, SecretRedaction.redact("Incorrect API key provided: ${key.take(11)}...$tail. $openAiSite"))
        assertKept("invalid_request_error", SecretRedaction.redact("'type': 'invalid_request_error'"))
    }

    @Test
    fun `Anthropic's message is kept and its request id removed`() {
        val key = fakeKey("sk-ant-api03-", 48, seed = 11)
        val requestId = fakeKey("req_011", 20, seed = 13)
        val vendorText = "Error code: 401 - {'type': 'error', 'error': {'type': 'authentication_error', 'message': 'invalid x-api-key'}, " +
            "'request_id': '$requestId'} (key $key)"
        val out = SecretRedaction.redact(vendorText)
        assertNoSliceOf(key.removePrefix("sk-ant-api03-"), out)
        assertFalse("sk-ant" in out.orEmpty())
        assertKept("invalid x-api-key", out)
        assertKept("authentication_error", out)
        assertFalse(requestId in out.orEmpty())
    }

    @Test
    fun `Gemini's message is kept and a key in the URL is removed`() {
        val key = fakeKey("AIza", 35, seed = 17)
        val vendorText = "400 INVALID_ARGUMENT. {'error': {'code': 400, 'message': 'API key not valid. Please pass a valid API key.', " +
            "'status': 'INVALID_ARGUMENT'}} at https://generativelanguage.googleapis.com/v1beta/models?key=$key"
        val out = SecretRedaction.redact(vendorText, maxLength = 1_000)
        assertNoSliceOf(key, out)
        assertKept("API key not valid. Please pass a valid API key.", out)
        assertKept("?key=$marker", out)
        assertNoSliceOf(key, SecretRedaction.redact("API key not valid: $key"))
    }

    @Test
    fun `xAI's masked key is removed`() {
        val key = fakeKey("xai-", 40, seed = 19)
        listOf(
            "Incorrect API key provided: ${key.take(2)}***${key.takeLast(2)}. You can obtain an API key from https://console.x.ai.",
            "Incorrect API key provided: ${key.take(8)}${"*".repeat(28)}${key.takeLast(3)}. You can obtain an API key from https://console.x.ai.",
        ).forEach { vendorText ->
            val out = SecretRedaction.redact(vendorText)
            assertNoSliceOf(key, out)
            assertEquals("Incorrect API key provided: $marker. You can obtain an API key from https://console.x.ai.", out)
        }
    }

    @Test
    fun `Voyage's message is kept and its key and bearer token removed`() {
        val key = fakeKey("pa-", 43, seed = 23)
        val out = SecretRedaction.redact(
            "Client error '401 Unauthorized' for url 'https://api.voyageai.com/v1/embeddings': Provided API key is invalid. " +
                "Authorization: Bearer $key"
        )
        assertNoSliceOf(key, out)
        assertKept("Provided API key is invalid.", out)
        assertKept("Authorization: $marker", out)
        val bare = SecretRedaction.redact("Provided API key is invalid: $key")
        assertNoSliceOf(key, bare)
        assertEquals("Provided API key is invalid: $marker", bare)
    }

    @Test
    fun `the key the caller passes is removed whatever its shape`() {
        val key = "custom." + fakeKey("", 6, seed = 29) + ".k3y"
        val out = SecretRedaction.redact("The key $key was refused", key)
        assertNoSliceOf(key, out)
        assertEquals("The key $marker was refused", out)
    }

    @Test
    fun `labelled values, bearer tokens, masked tails and long runs are removed`() {
        val value = fakeKey("", 12, seed = 31)
        assertEquals("api_key=$marker", SecretRedaction.redact("api_key=$value"))
        assertEquals("\"api_key\": \"$marker\"", SecretRedaction.redact("\"api_key\": \"$value\""))
        assertEquals("Bearer $marker sent", SecretRedaction.redact("Bearer ${fakeKey("", 10, seed = 37)}.payload.sig sent"))
        assertEquals("key $marker refused", SecretRedaction.redact("key ****${value.take(4)} refused"))
        assertEquals("key $marker refused", SecretRedaction.redact("key ${value.take(4)}**** refused"))
        assertEquals("id $marker", SecretRedaction.redact("id ${fakeKey("", 32, seed = 41).lowercase()}"))
        assertEquals("blob $marker end", SecretRedaction.redact("blob ${fakeKey("", 16, seed = 43)}+/${fakeKey("", 8, seed = 47)}== end"))
        assertEquals(
            "see https://platform.openai.com/account/api-keys",
            SecretRedaction.redact("see https://platform.openai.com/account/api-keys"),
        )
    }

    @Test
    fun `whitespace is collapsed and the text capped`() {
        assertEquals("one two three", SecretRedaction.redact("  one\n\ttwo   three \n"))
        assertTrue(SecretRedaction.redact("word ".repeat(100))!!.length <= SecretRedaction.MAX_LENGTH)
        assertEquals(50, SecretRedaction.redact("x".repeat(10) + " " + "word ".repeat(100), maxLength = 50)!!.length)
        assertNull(SecretRedaction.redact("   "))
        assertNull(SecretRedaction.redact(null))
    }

    @Test
    fun `a huge body is cut before redaction without leaving a key fragment`() {
        val key = fakeKey("sk-", 90, seed = 53)
        val body = "x ".repeat(1_995) + key
        val out = SecretRedaction.redact(body, maxLength = 10_000)
        assertNoSliceOf(key, out)
    }

    @Test
    fun `a throwable for the log keeps every class and stack and redacts every message`() {
        val key = fakeKey("sk-", 48, seed = 61)
        val root = IllegalArgumentException("vendor said: invalid api key $key")
        val failure = IllegalStateException("call failed with Bearer $key", RuntimeException("wrapped", root))

        val logged = failure.redactedForLog()

        assertEquals("java.lang.IllegalStateException: call failed with Bearer $marker", logged.message)
        assertEquals(failure.stackTrace.toList(), logged.stackTrace.toList())
        val chain = generateSequence(logged) { it.cause }.toList()
        assertEquals(
            listOf("java.lang.IllegalStateException", "java.lang.RuntimeException", "java.lang.IllegalArgumentException"),
            chain.map { it.message!!.substringBefore(":") },
        )
        assertEquals(root.stackTrace.toList(), chain.last().stackTrace.toList())
        chain.forEach { assertNoSliceOf(key, it.message) }
    }

    @Test
    fun `a request that DynamoDB calls invalid is logged without its message, which quotes the request`() {
        val invalid = software.amazon.awssdk.services.dynamodb.model.DynamoDbException.builder().message("Value 'the note text' at 'key' failed to satisfy constraint")
            .awsErrorDetails(software.amazon.awssdk.awscore.exception.AwsErrorDetails.builder().errorCode("ValidationException").errorMessage("Value 'the note text' at 'key'").build()).build()
        val logged = RuntimeException("wrapped", invalid).redactedForLog().cause!!
        assertEquals("${invalid.javaClass.name}: ValidationException", logged.message)
        assertEquals(invalid.stackTrace.toList(), logged.stackTrace.toList())
    }

    @Test
    fun `a throwable without a message, or with a deep cause chain, is logged within bounds`() {
        val bare = IllegalStateException()
        assertEquals("java.lang.IllegalStateException", bare.redactedForLog().message)
        var deep: Throwable = RuntimeException("bottom")
        repeat(50) { deep = RuntimeException("level $it", deep) }
        assertTrue(generateSequence(deep.redactedForLog()) { it.cause }.count() <= 9)
    }

    @Test
    fun `a log line loses keys, bearer tokens and JWTs but keeps ids`() {
        val key = fakeKey("sk-proj-", 40, seed = 71)
        val jwt = listOf("eyJ" + fakeKey("", 30, seed = 72), "eyJ" + fakeKey("", 40, seed = 73), fakeKey("", 43, seed = 74))
            .joinToString(".")
        val mistral = fakeKey("", 32, seed = 75) + "9aZ"
        val line = "run_b549ca72bc46d79f590b090f4fc3d8 conv 3f6a2d1e-7b8c-4d5e-9f0a-1b2c3d4e5f6a CU92726CAF17F6 " +
            "sha 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 " +
            "ANTHROPIC_CONTEXT_OVERFLOW_ERROR_CODE_NAME /aws/lambda/encoding-service-production-create-and-store-lambda " +
            "Authorization: Bearer $key token=$jwt mistral $mistral\n  at line two"

        val out = SecretRedaction.redactLog(line)!!

        // The random parts only: "-pro" of the prefix also sits in "…-production-…".
        assertNoSliceOf(key.removePrefix("sk-proj-"), out)
        jwt.split(".").forEach { assertNoSliceOf(it.removePrefix("eyJ"), out) }
        assertNoSliceOf(mistral, out)
        listOf(
            "run_b549ca72bc46d79f590b090f4fc3d8", "3f6a2d1e-7b8c-4d5e-9f0a-1b2c3d4e5f6a", "CU92726CAF17F6",
            "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "ANTHROPIC_CONTEXT_OVERFLOW_ERROR_CODE_NAME",
            "/aws/lambda/encoding-service-production-create-and-store-lambda", "\n  at line two",
        ).forEach { assertKept(it, out) }
    }

    @Test
    fun `markdown bold in a logged prompt is kept, masked keys are not`() {
        assertNull(SecretRedaction.redactLog("Your arguments are data-driven.\n\n**For every pitch, answer in this order:**\n1. Who pays"))
        assertKept(marker, SecretRedaction.redactLog("key xa***yz rejected"))
        assertKept(marker, SecretRedaction.redactLog("key sk-********abcd rejected"))
    }

    @Test
    fun `a log line with nothing to hide is reported unchanged`() {
        assertNull(SecretRedaction.redactLog("Durable run run_1 ended without its terminal event"))
        assertNull(SecretRedaction.redactLog(""))
        assertNull(SecretRedaction.redactLog(null))
    }
}
