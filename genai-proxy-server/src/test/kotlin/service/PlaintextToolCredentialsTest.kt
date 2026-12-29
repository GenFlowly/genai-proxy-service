package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.KeyMessage
import com.genflowly.observability.Metrics
import com.genflowly.providers.KMSProvider
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.KeySave
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/**
 * UA-593: every plain tool key that reaches the proxy is counted, and with the
 * flag on it is refused with a code the apps translate, before anything is
 * encrypted or stored. A settings-only save carries no key and passes.
 */
class PlaintextToolCredentialsTest {

    private val kms = mockk<KMSProvider>()
    private val repository = mockk<CustomerCredentialsRepository>(relaxed = true)
    private val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT).also { Metrics.init(it, service = "test-svc") }

    init {
        coEvery { kms.encrypt(any(), any()) } answers { "enc-${firstArg<String>()}" }
        coEvery { repository.saveCustomerToolCredentials(any(), any(), any(), any(), any()) } returns SAVED
    }

    private fun service(refuse: Boolean) = CustomerCredentialsService(
        kms, repository, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), AppScope(), mockk(relaxed = true), mockk(relaxed = true), refusePlaintextCredentials = refuse,
    )

    private fun counted(result: String) =
        registry.find("credential_plaintext_received_total").tags("result", result).counter()?.count() ?: 0.0

    @Test
    fun `with the flag off a plain key is still stored, and counted`() = runTest {
        service(refuse = false).storeToolCredentials("CU1", "WEB_SEARCH", "api_key", mapOf("api_key" to "k"))

        assertEquals(1.0, counted("accepted"))
        coVerify(exactly = 1) { repository.saveCustomerToolCredentials("CU1", "WEB_SEARCH", "api_key", any(), any()) }
    }

    @Test
    fun `with the flag on a plain key is refused before anything is stored`() = runTest {
        val refused = assertFailsWith<InvalidInputException> {
            service(refuse = true).storeToolCredentials("CU1", "WEB_SEARCH", "api_key", mapOf("api_key" to "k"))
        }

        assertEquals(KeyMessage.KEY_PLAINTEXT_REFUSED, refused.serverMessage)
        assertEquals(1.0, counted("refused"))
        coVerify(exactly = 0) { kms.encrypt(any(), any()) }
        coVerify(exactly = 0) { repository.saveCustomerToolCredentials(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a connector's key without addresses is counted by what became of it, and only the Mac app's gives way`() = runTest {
        fun unlisted(result: String) = registry.find("connector_key_without_addresses_total").tags("result", result).counter()?.count() ?: 0.0
        suspend fun store(toolType: String, fromMac: Boolean) =
            service(refuse = false).storeToolCredentials("CU1", toolType, "api_key", mapOf("token" to "k"), fromMac = fromMac)
        coEvery { repository.saveCustomerToolCredentials(any(), "CRM", any(), any(), any(), unlessListed = true) } returnsMany listOf(SAVED, KeySave.Listed)

        store("CRM", fromMac = false)
        store("CRM", fromMac = true)
        store("WEB_SEARCH", fromMac = true)
        assertEquals(2.0, unlisted("accepted"))
        assertEquals(0.0, unlisted("refused"))

        assertEquals(KeyMessage.KEY_TYPE_ON_WEBSITE, assertFailsWith<InvalidInputException> { store("CRM", fromMac = true) }.serverMessage)
        assertEquals(2.0, unlisted("accepted"))
        assertEquals(1.0, unlisted("refused"))
    }

    @Test
    fun `settings alone carry no key and are never counted`() = runTest {
        service(refuse = true).storeToolCredentials("CU1", "WEB_SEARCH", "api_key", credentials = null, settings = mapOf("max_searches_per_turn" to "5"))

        assertEquals(0.0, counted("accepted") + counted("refused"))
    }

    private companion object {
        val SAVED = KeySave.Saved(emptyMap())
    }
}
