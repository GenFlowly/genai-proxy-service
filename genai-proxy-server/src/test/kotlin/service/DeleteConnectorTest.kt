package com.genflowly.service

import com.genflowly.messages.NotFoundException
import com.genflowly.models.api.CustomerTool
import com.genflowly.repository.CodingPreferenceRepository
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

    private val stopped = IllegalStateException("stopped")

    /** What a deletion is asked for by goes last, so one that stopped can be asked for again. */
    @Test
    fun `a connector keeps its rows until its key and what allows it are gone`() = runTest {
        val credentials = mockk<CustomerCredentialsService>(relaxed = true)
        val preferences = mockk<CodingPreferenceRepository>()
        val whole = ConnectorsService(tools, Json, HttpClient(MockEngine { respond("{}") }), "http://engine", codingPreferences = preferences, credentials = credentials)
        coEvery { tools.listCustomerTools("CU-1") } returns listOf(
            CustomerTool(name = "wiki", description = "Reads the wiki.", parameters = "{}", provider = "mcp", request = """{"url":"https://wiki.example/mcp"}""", credentialRef = "WIKI", responseTransform = "{}"),
        )
        val id = whole.listConnectors("CU-1").connectors.single().id

        coEvery { preferences.removeServer("CU-1", any()) } throws stopped
        assertFailsWith<IllegalStateException> { whole.deleteConnector("CU-1", id) }
        coEvery { preferences.removeServer("CU-1", any()) } returns 1
        coEvery { credentials.removeToolCredentials("CU-1", "WIKI") } throws stopped
        assertFailsWith<IllegalStateException> { whole.deleteConnector("CU-1", id) }
        coVerify(exactly = 0) { tools.deleteCustomerTool(any(), any()) }

        coEvery { credentials.removeToolCredentials("CU-1", "WIKI") } returns Unit
        whole.deleteConnector("CU-1", id)
        coVerify(exactly = 1) { tools.deleteCustomerTool("CU-1", "wiki") }
    }

    @Test
    fun `a server on the Mac stays until no preference allows it, and one nobody has changes none`() = runTest {
        val preferences = mockk<CodingPreferenceRepository>()
        val local = LocalMcpServerService(servers, preferences)
        coEvery { servers.get("CU-1", "lms_1") } returns mockk()
        coEvery { servers.delete("CU-1", "lms_1") } returns true

        coEvery { preferences.removeServer("CU-1", any()) } throws stopped
        assertFailsWith<IllegalStateException> { local.remove("CU-1", "lms_1") }
        coVerify(exactly = 0) { servers.delete(any(), any()) }
        coEvery { preferences.removeServer("CU-1", any()) } returns 1
        local.remove("CU-1", "lms_1")
        coVerify(exactly = 1) { servers.delete("CU-1", "lms_1") }

        coEvery { servers.get("CU-1", "lms_2") } returns null
        assertFailsWith<NotFoundException> { local.remove("CU-1", "lms_2") }
        coVerify(exactly = 2) { preferences.removeServer(any(), any()) }
    }
}
