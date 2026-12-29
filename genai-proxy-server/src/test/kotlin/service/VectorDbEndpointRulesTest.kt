package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.KeyMessage
import com.genflowly.providers.KMSProvider
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.KeySave
import com.genflowly.utils.HostResolver
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import java.net.InetAddress
import java.net.UnknownHostException
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/** F-20 (UA-699): the engine connects to a customer's vector DB from inside the network, so its endpoint must be public. */
class VectorDbEndpointRulesTest {
    private val kms = mockk<KMSProvider>()
    private val repository = mockk<CustomerCredentialsRepository>(relaxed = true)
    private val resolver = HostResolver { host ->
        when (host) {
            "in03-abc.cloud.zilliz.com" -> listOf(InetAddress.getByName("34.120.1.10"))
            "milvus.customer.com" -> listOf(InetAddress.getByName("10.0.4.20"))
            else -> throw UnknownHostException(host)
        }
    }
    private val service = CustomerCredentialsService(
        kms, repository, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), AppScope(), mockk(relaxed = true), mockk(relaxed = true), hostResolver = resolver,
    )

    init {
        coEvery { kms.encrypt(any(), any()) } answers { "enc-${firstArg<String>()}" }
        coEvery { repository.saveCustomerVectorDBConfig(any(), any(), any(), any(), any()) } returns KeySave.Saved(emptyMap())
    }

    @Test
    fun `a public https endpoint is stored`() = runTest {
        service.storeCustomerVectorDBConfig("CU1", "Zilliz", "https://in03-abc.cloud.zilliz.com:19530", "t")
        coVerify { repository.saveCustomerVectorDBConfig("CU1", "Zilliz", "enc-https://in03-abc.cloud.zilliz.com:19530", "enc-t", any()) }
    }

    @Test
    fun `an endpoint inside the network, over http or on another port is refused before anything is stored`() = runTest {
        listOf(
            "http://in03-abc.cloud.zilliz.com", "https://10.0.0.8:19530", "https://milvus.customer.com",
            "https://milvus.internal:19530", "https://localhost:19530", "https://in03-abc.cloud.zilliz.com:6379",
        ).forEach { endpoint ->
            val e = assertFailsWith<InvalidInputException> { service.storeCustomerVectorDBConfig("CU1", "Zilliz", endpoint, "t") }
            assertEquals(KeyMessage.KEY_VECTOR_DB_ENDPOINT_REFUSED, e.serverMessage, endpoint)
        }
        coVerify(exactly = 0) { kms.encrypt(any(), any()) }
        coVerify(exactly = 0) { repository.saveCustomerVectorDBConfig(any(), any(), any(), any(), any()) }
    }
}
