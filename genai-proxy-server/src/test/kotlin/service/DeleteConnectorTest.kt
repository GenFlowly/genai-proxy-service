package com.genflowly.service

import com.genflowly.messages.NotFoundException
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.repository.LocalMcpServerRepository
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import software.amazon.awssdk.services.dynamodb.model.ProvisionedThroughputExceededException
import kotlin.test.Test
import kotlin.test.assertFailsWith

class DeleteConnectorTest {

    private val servers = mockk<LocalMcpServerRepository>()
    private val tools = mockk<CustomerToolsRepository>(relaxed = true)
    private val connectors = ConnectorsService(
        tools, Json, HttpClient(MockEngine { respond("{}") }), "http://engine", localServers = LocalMcpServerService(servers, mockk(relaxed = true)),
    )

    @Test
    fun `a server that can't be read is not said to be missing`() = runTest {
        coEvery { servers.get("CU-1", "lms_1") } throws ProvisionedThroughputExceededException.builder().message("busy").build()

        assertFailsWith<ProvisionedThroughputExceededException> { connectors.deleteConnector("CU-1", "lms_1") }
        coVerify(exactly = 0) { tools.listCustomerTools(any()) }
    }

    @Test
    fun `an id nobody has is not found`() = runTest {
        coEvery { servers.get("CU-1", "lms_1") } returns null
        coEvery { tools.listCustomerTools("CU-1") } returns emptyList()

        assertFailsWith<NotFoundException> { connectors.deleteConnector("CU-1", "lms_1") }
    }
}
