package com.genflowly.service

import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.repository.AdminAuditLogRepository
import io.mockk.coEvery
import io.mockk.mockk
import java.security.MessageDigest
import java.time.Instant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AdminAuditServiceTest {

    private fun sha256(text: String) =
        MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }

    @Test
    fun `secret fields are removed at any depth before hashing, and key order doesn't matter`() {
        val withSecrets = """{"vendor":"openai","apiKey":"sk-1","nested":{"accessToken":"t","clientSecret":"c","keep":1},
            "list":[{"password":"p","name":"n"}],"key":"raw"}"""
        val reordered = """{"list":[{"name":"n"}],"nested":{"keep":1},"vendor":"openai"}"""

        val hash = AdminAuditService.redactedBodyHash(withSecrets.toByteArray())

        assertEquals(sha256("""{"list":[{"name":"n"}],"nested":{"keep":1},"vendor":"openai"}"""), hash)
        assertEquals(hash, AdminAuditService.redactedBodyHash(reordered.toByteArray()))
    }

    @Test
    fun `field names that only look like secrets are kept`() {
        listOf("maxTokens", "rateKey", "tokenCount", "keyLast4", "requestType").forEach {
            assertFalse(AdminAuditService.isSecretField(it), it)
        }
        listOf("apiKey", "api_key", "token", "zillizToken", "secret", "PASSWORD", "privateKey", "credentials", "endpoint").forEach {
            assertTrue(AdminAuditService.isSecretField(it), it)
        }
    }

    @Test
    fun `an empty or non-JSON body is not hashed`() {
        assertNull(AdminAuditService.redactedBodyHash(ByteArray(0)))
        assertNull(AdminAuditService.redactedBodyHash("apiKey=sk-1".toByteArray()))
        assertNotNull(AdminAuditService.redactedBodyHash("[]".toByteArray()))
    }

    @Test
    fun `a row is kept six calendar years, leap days included (HIPAA 164 316(b)(2)(i))`() {
        val written = Instant.parse("2027-01-01T00:00:00Z")
        val sixYearsLater = written.atZone(java.time.ZoneOffset.UTC).plusYears(6).toInstant()
        assertTrue(!written.plus(AdminAuditService.RETENTION).isBefore(sixYearsLater))
    }

    @Test
    fun `timestamps are UTC with millis`() {
        assertEquals("2026-12-16T08:30:00.000Z", AdminAuditService.timestamp(Instant.parse("2026-12-16T08:30:00Z")))
    }

    @Test
    fun `a write that fails or can't start is swallowed`() = runBlocking<Unit> {
        val repo = mockk<AdminAuditLogRepository>()
        coEvery { repo.put(any(), any()) } throws IllegalStateException("ddb down")
        val entry = AdminAuditEntry("CU-1", "t", "r", "/x", "POST", status = 200, outcome = "ok")

        AdminAuditService(repo, CoroutineScope(Dispatchers.Unconfined)).record(entry)?.join()

        val cancelled = CoroutineScope(Dispatchers.Unconfined).apply { coroutineContext[kotlinx.coroutines.Job]?.cancel() }
        AdminAuditService(repo, cancelled).record(entry)?.join()
    }
}
