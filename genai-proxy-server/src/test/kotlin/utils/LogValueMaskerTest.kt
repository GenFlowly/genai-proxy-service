package com.genflowly.utils

import ch.qos.logback.classic.LoggerContext
import ch.qos.logback.classic.joran.JoranConfigurator
import org.slf4j.MDC
import java.io.ByteArrayOutputStream
import java.io.PrintStream
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The production log configuration (resources/logback.xml) scrubs every
 * string it writes (UA-501): the message, the throwable's message in the
 * stack trace, and MDC values, whichever logger wrote them and however the
 * call site formatted them. Ids stay readable.
 */
class LogValueMaskerTest {

    private val key = "sk-proj-" + (1..40).joinToString("") { "AbC9".substring(it % 4, it % 4 + 1) }
    private val runId = "run_b549ca72bc46d79f590b090f4fc3d8"
    private val conversationId = "3f6a2d1e-7b8c-4d5e-9f0a-1b2c3d4e5f6a"

    /** Lines written by a fresh logger context configured from the real logback.xml. */
    private fun logged(block: (org.slf4j.Logger) -> Unit): String {
        val stdout = System.out
        val captured = ByteArrayOutputStream()
        System.setOut(PrintStream(captured, true))
        // The app's context gets its MDC adapter from LoggerFactory; a bare one has none and the
        // encoder's MDC provider would NPE. The global adapter is the one MDC.put writes to.
        val context = LoggerContext().apply { mdcAdapter = MDC.getMDCAdapter() }
        try {
            JoranConfigurator().apply {
                setContext(context)
                doConfigure(checkNotNull(javaClass.classLoader.getResource("logback.xml")))
            }
            block(context.getLogger("com.genflowly.test"))
            context.stop()
        } finally {
            System.setOut(stdout)
        }
        val out = captured.toString(Charsets.UTF_8)
        val status = context.statusManager.copyOfStatusList.joinToString("\n") { "${it.level} ${it.message} ${it.throwable ?: ""}" }
        check(out.isNotBlank()) { "nothing was logged; logback status:\n$status" }
        return out
    }

    @Test
    fun `a key in the message, the exception and the MDC never reaches the line`() {
        MDC.put("request_id", "req-$key")
        val out = try {
            logged { logger ->
                logger.error(
                    "Retrieval server /tools/dry-run returned 401: {\"detail\":\"Incorrect API key provided: $key\"}",
                    RuntimeException("Error code: 401 - Authorization: Bearer $key"),
                )
            }
        } finally {
            MDC.remove("request_id")
        }
        assertFalse(out.contains(key), out)
        assertTrue(out.contains("Incorrect API key provided: ${SecretRedaction.MARKER}"), out)
        assertTrue(out.contains("RuntimeException"), out)
        assertTrue(out.contains("\"service\":\"genai-proxy-server\""), out)
    }

    @Test
    fun `ids and ordinary lines are unchanged`() {
        val out = logged { logger ->
            logger.warn("Durable run {} for conversation {} ended without its terminal event", runId, conversationId)
        }
        assertTrue(out.contains("Durable run $runId for conversation $conversationId ended without its terminal event"), out)
        assertFalse(out.contains(SecretRedaction.MARKER), out)
    }
}
