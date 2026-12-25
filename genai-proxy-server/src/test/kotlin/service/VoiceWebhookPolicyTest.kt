package com.genflowly.service

import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.VoiceMessage
import com.genflowly.models.api.AttachVoiceCallRequest
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.utils.HostResolver
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import java.net.InetAddress
import java.net.UnknownHostException
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/** F-09 (UA-687): the engine POSTs a call's tool calls from inside the network, so the proxy vets the webhook first. */
class VoiceWebhookPolicyTest {
    private val resolver = HostResolver { host ->
        when (host) {
            "hooks.customer.com" -> listOf(InetAddress.getByName("93.184.215.14"))
            "inside.customer.com" -> listOf(InetAddress.getByName("10.0.0.7"))
            else -> throw UnknownHostException(host)
        }
    }
    private val on = VoiceWebhookPolicy(enabled = true, resolver = resolver)

    private fun refusedWith(policy: VoiceWebhookPolicy, url: String?, secret: String? = null) =
        assertFailsWith<InvalidInputException> { policy.requireAllowed(url, secret) }.serverMessage

    @Test
    fun `no webhook needs nothing`() {
        VoiceWebhookPolicy(enabled = false).requireAllowed(null, null)
    }

    @Test
    fun `webhooks are refused while the deployment hasn't enabled them`() {
        assertEquals(VoiceMessage.VOICE_WEBHOOK_DISABLED, refusedWith(VoiceWebhookPolicy(enabled = false, resolver = resolver), "https://hooks.customer.com/tools"))
    }

    @Test
    fun `an enabled webhook must be https on a public host`() {
        on.requireAllowed("https://hooks.customer.com/tools", "s3cret-value")
        listOf(
            "http://hooks.customer.com/tools",
            "https://genai-retrieval-server-production.flycast/runs/r1/cancel",
            "https://10.0.0.7/hook",
            "https://inside.customer.com/hook",
            "https://unknown.customer.com/hook",
            "https://hooks.customer.com:8080/tools",
        ).forEach { assertEquals(VoiceMessage.VOICE_WEBHOOK_URL_REFUSED, refusedWith(on, it), it) }
    }

    @Test
    fun `the secret is short and printable`() {
        assertEquals(VoiceMessage.VOICE_WEBHOOK_SECRET_INVALID, refusedWith(on, "https://hooks.customer.com/tools", "a\r\nX-Injected: 1"))
        assertEquals(VoiceMessage.VOICE_WEBHOOK_SECRET_INVALID, refusedWith(on, "https://hooks.customer.com/tools", "x".repeat(300)))
    }

    @Test
    fun `a refused webhook never reaches the engine`() = runTest {
        val engine = mockk<RetrievalServerClient>()
        val credentials = mockk<CustomerCredentialsService>()
        coEvery { credentials.hasCustomerApiKey(any(), any()) } returns true
        coEvery { engine.attachVoiceCall(any(), any(), any(), any(), any()) } returns JsonObject(emptyMap())
        val service = VoiceSessionService(
            mockk(), mockk(), credentials, engine, mockk(), Json, mockk(relaxed = true), webhooks = on,
        )
        assertFailsWith<InvalidInputException> {
            service.attachCallControl("CU-1", AttachVoiceCallRequest("rtc_1", webhookUrl = "https://genai-retrieval-server-production.flycast/runs/r1/cancel"))
        }
        coVerify(exactly = 0) { engine.attachVoiceCall(any(), any(), any(), any(), any()) }
        service.attachCallControl("CU-1", AttachVoiceCallRequest("rtc_1", webhookUrl = "https://hooks.customer.com/tools"))
        coVerify(exactly = 1) { engine.attachVoiceCall("rtc_1", "CU-1", null, "https://hooks.customer.com/tools", null) }
    }
}
