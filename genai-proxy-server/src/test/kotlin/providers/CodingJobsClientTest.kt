package com.genflowly.providers

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

class CodingJobsClientTest {
    private fun body(json: String) = Json.parseToJsonElement(json).jsonObject

    @Test
    fun `the heartbeat passes on the job the runner holds, null included`() {
        assertEquals("job_1", CodingJobsClient.runnerBody("CU-A", "R1", body("""{"jobId":"job_1"}"""))["job_id"]?.toString()?.trim('"'))
        assertEquals(JsonNull, CodingJobsClient.runnerBody("CU-A", "R1", body("""{"jobId":null}"""))["job_id"])
    }

    @Test
    fun `a heartbeat that doesn't say leaves the job out`() {
        val sent = CodingJobsClient.runnerBody("CU-A", "R1", body("""{"adapters":[]}"""))
        assertFalse("job_id" in sent)
        assertEquals(setOf("customer_id", "runner_id", "adapters"), sent.keys)
    }
}
