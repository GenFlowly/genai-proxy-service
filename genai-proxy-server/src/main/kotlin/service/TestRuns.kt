package com.genflowly.service

import java.util.UUID

/**
 * Test runs (the agent editor's Try it) save no conversation, so their durable
 * runs can't be authorized through a conversation's pending runs. The proxy
 * names each one after its customer instead; only that customer can reattach
 * to or resume it. Customer ids hold no underscore, so the prefix is exact.
 */
object TestRuns {
    private const val PREFIX = "test_"

    fun newRunId(customerId: String): String = "$PREFIX${customerId}_${UUID.randomUUID().toString().replace("-", "")}"

    fun isTestRun(runId: String): Boolean = runId.startsWith(PREFIX)

    fun belongsTo(runId: String, customerId: String): Boolean =
        customerId.isNotBlank() && runId.startsWith("$PREFIX${customerId}_")
}
