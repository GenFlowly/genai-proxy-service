package observability

import com.genflowly.models.AIVendor
import com.genflowly.observability.Metrics
import com.genflowly.observability.metricVendor
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import kotlinx.coroutines.test.runTest
import java.io.File
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse

class MetricsTest {

    private fun freshRegistry(): PrometheusMeterRegistry {
        val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)
        Metrics.init(registry, service = "test-svc")
        return registry
    }

    @Test
    fun `counter keeps single _total suffix and allowed dims`() {
        val registry = freshRegistry()
        Metrics.count(
            "llm_cost_usd_total", 0.5,
            "vendor" to "anthropic", "model" to "claude-sonnet-4-6",
        )
        val scraped = registry.scrape()
        assertContains(scraped, "llm_cost_usd_total{")
        assertFalse(scraped.contains("llm_cost_usd_total_total"))
        assertContains(scraped, "vendor=\"anthropic\"")
        assertContains(scraped, "service=\"test-svc\"")
    }

    @Test
    fun `disallowed dimensions are dropped`() {
        val registry = freshRegistry()
        Metrics.count("some_op_total", 1.0, "customer_id" to "cust-1", "status" to "ok")
        val scraped = registry.scrape()
        assertFalse(scraped.contains("customer_id"))
        assertContains(scraped, "status=\"ok\"")
    }

    /** A dropped one leaves the charts and alerts that ask for it empty, and nothing says so. */
    @Test
    fun `the code counts with allowed dimensions only`() {
        val dropped = File("src/main/kotlin").walk().filter { it.extension == "kt" }.flatMap { file ->
            val code = file.readText()
            Regex("""Metrics\.(count|observe)\(""").findAll(code).flatMap { call ->
                var depth = 1
                val arguments = code.substring(call.range.last + 1).takeWhile { char ->
                    if (char == '(') depth++ else if (char == ')') depth--
                    depth > 0
                }
                Regex(""""(\w+)" to """).findAll(arguments).map { it.groupValues[1] }.filter { it !in Metrics.allowedDimensions }.map { "${file.name}: $it" }
            }
        }.toList()
        assertEquals(emptyList(), dropped)
    }

    @Test
    fun `a platform key's kind and a usage write's category are kept`() {
        val registry = freshRegistry()
        Metrics.count("platform_key_invalidated_total", 1.0, "kind" to "llm")
        Metrics.count("usage_rollup_write_total", 1.0, "category" to "llm", "result" to "ok")
        val scraped = registry.scrape()
        assertContains(scraped, "platform_key_invalidated_total{kind=\"llm\"")
        assertContains(scraped, "usage_rollup_write_total{category=\"llm\",result=\"ok\"")
    }

    @Test
    fun `tracked emits status ok and error and rethrows`() = runTest {
        val registry = freshRegistry()
        val result = Metrics.tracked("unit_op") { 42 }
        assertEquals(42, result)
        assertFailsWith<IllegalStateException> {
            Metrics.tracked("unit_op") { error("boom") }
        }
        val scraped = registry.scrape()
        assertContains(scraped, "unit_op_total{service=\"test-svc\",status=\"error\"")
        assertContains(scraped, "unit_op_total{service=\"test-svc\",status=\"ok\"")
        assertContains(scraped, "unit_op_duration_seconds_count")
    }

    @Test
    fun `metric emission never throws without init`() {
        // A second registry init replaces the first; emitting on a name that
        // already exists with different tags must not propagate errors.
        val registry = freshRegistry()
        Metrics.count("clash_total", 1.0, "status" to "ok")
        Metrics.count("clash_total", 1.0, "vendor" to "openai")
        assertContains(registry.scrape(), "clash_total")
    }

    @Test
    fun `vendor label aligns with retrieval-server naming`() {
        assertEquals("anthropic", AIVendor.CLAUDE.metricVendor())
        assertEquals("openai", AIVendor.OPENAI.metricVendor())
        assertEquals("gemini", AIVendor.GEMINI.metricVendor())
    }
}
