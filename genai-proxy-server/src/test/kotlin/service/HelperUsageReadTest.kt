package com.genflowly.service

import com.genflowly.models.api.Helper
import com.genflowly.models.api.UpsertHelperRequest
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.HelperRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.ProvisionedThroughputExceededException
import kotlin.test.Test
import kotlin.test.assertFailsWith

/** Which agents use a helper is what tells whether it can go: when it can't be read, nobody is told that none does. */
class HelperUsageReadTest {
    private val graphs = mockk<GraphRepository>(relaxed = true).also {
        every { it.nodePages(any(), *anyVararg()) } returns flow { throw ProvisionedThroughputExceededException.builder().message("busy").build() }
    }
    private val helpers = mockk<HelperRepository>(relaxed = true).also {
        coEvery { it.getHelper("CU-1", "HLP-1") } returns Helper("HLP-1", "Reader", prompt = "Read.")
        coEvery { it.listHelpers("CU-1") } returns listOf(Helper("HLP-1", "Reader", prompt = "Read."))
    }
    private val service = HelperService(helpers, graphs, mockk(relaxed = true))

    @Test
    fun `a helper isn't shown, changed or deleted as unused`() = runTest {
        for (ask in listOf<suspend () -> Unit>(
            { service.listHelpers("CU-1") }, { service.getHelper("CU-1", "HLP-1") }, { service.deleteHelper("CU-1", "HLP-1") },
            { service.updateHelper("CU-1", "HLP-1", UpsertHelperRequest(name = "Reader", description = "Reads.", prompt = "Read.")) },
        )) assertFailsWith<ProvisionedThroughputExceededException> { ask() }

        coVerify(exactly = 0) { helpers.putHelper(any(), any()) }
        coVerify(exactly = 0) { helpers.deleteHelper(any(), any()) }
    }
}
