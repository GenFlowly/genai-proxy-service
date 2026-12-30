package com.genflowly.providers

import com.genflowly.models.api.CustomerIndexStatus
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import software.amazon.awssdk.core.SdkBytes
import software.amazon.awssdk.core.exception.ApiCallTimeoutException
import software.amazon.awssdk.services.lambda.LambdaClient
import software.amazon.awssdk.services.lambda.model.InvocationType
import software.amazon.awssdk.services.lambda.model.InvokeRequest
import software.amazon.awssdk.services.lambda.model.InvokeResponse
import software.amazon.awssdk.services.lambda.model.TooManyRequestsException

/** What the proxy asks the index-status Lambda and makes of its answers, against the file that the Lambda's own tests read. */
class IndexStatusClientTest {
    private val fixture = Json.parseToJsonElement(File("../encoding-server/tests/fixtures/index_status.json").readText()).jsonObject
    private val customer = "CU-1a2b3c"
    private val asked = slot<InvokeRequest>()
    private val lambda = mockk<LambdaClient>()
    private val client = IndexStatusClient(lambda, "status-function")

    /** The call to mock: in MockK's own scope `invoke` means something else. */
    private fun ask(request: InvokeRequest): InvokeResponse = lambda.invoke(request)

    private fun answers(payload: String, functionError: String? = null) = every { ask(capture(asked)) } returns
        InvokeResponse.builder().payload(SdkBytes.fromUtf8String(payload)).functionError(functionError).build()

    private fun isUnavailable(what: String) = assertFailsWith<IndexStatusUnavailableException>(what) { runBlocking { client.of(customer) } }

    @Test
    fun `the customer's id is all it asks with, and all it says is passed on`() = runBlocking {
        answers(fixture.getValue("answer").toString())
        val status = Json { explicitNulls = true }.encodeToJsonElement(CustomerIndexStatus.serializer(), client.of(customer)).jsonObject
        assertEquals(without(fixture.getValue("answer")), without(status))
        assertEquals(fixture.getValue("request"), Json.parseToJsonElement(asked.captured.payload().asUtf8String()))
        assertEquals("status-function" to InvocationType.REQUEST_RESPONSE, asked.captured.functionName() to asked.captured.invocationType())
    }

    /** [answer] without its version and what is null or empty in it. */
    private fun without(answer: JsonElement): JsonElement = when (answer) {
        is JsonObject -> JsonObject(answer.filterKeys { it != "v" }.filterValues { it !is JsonNull }.mapValues { without(it.value) })
        else -> answer
    }

    @Test
    fun `an item's id or text in the answer goes nowhere`() = runBlocking {
        val answer = fixture.getValue("answer").jsonObject
        val told = JsonObject(answer + mapOf(
            "items" to JsonPrimitive("MEM#secret"),
            "holds" to Json.parseToJsonElement("""[{"code": "MEM#secret is too long", "waits": 1, "until": "2026-12-27T17:21:00Z", "itemKey": "MEM#secret"}]"""),
        ))
        answers(told.toString())
        val status = client.of(customer)
        assertEquals("no_code", status.holds.single().code)
        assertFalse("secret" in status.toString())
    }

    @Test
    fun `a refusal, a failure and what is no status are all not available now`() {
        for (refused in fixture.getValue("refused").jsonArray) {
            answers(refused.jsonObject.getValue("answer").toString())
            isUnavailable("$refused")
        }
        answers("""{"errorMessage": "postgres_unavailable", "errorType": "Exception"}""", functionError = "Unhandled")
        isUnavailable("failed")
        answers(fixture.getValue("answer").toString(), functionError = "Unhandled")
        isUnavailable("failed with an answer")
        for (odd in listOf("", "null", "[]", "Task timed out")) {
            answers(odd)
            isUnavailable(odd)
        }
        for (error in listOf(TooManyRequestsException.builder().build(), ApiCallTimeoutException.create(35_000))) {
            every { ask(any<InvokeRequest>()) } throws error
            isUnavailable(error.javaClass.simpleName)
        }
    }
}
