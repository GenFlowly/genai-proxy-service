package com.genflowly.service

import com.genflowly.models.AIVendor
import com.genflowly.models.MissingModel
import com.genflowly.models.RequestType
import com.genflowly.models.ResolvedAgent
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.RequestAgentMapRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import io.mockk.verify
import kotlin.test.Test
import kotlinx.coroutines.test.runTest

class MissingModelsTest {
    private val map = mockk<RequestAgentMapRepository> { coEvery { saveMissingModel(any(), any(), any(), any()) } returns true }
    private val agents = mockk<AgentResolutionService>(relaxed = true)
    private val versions = mockk<CacheVersionService>(relaxed = true)
    private val models = MissingModels(map, agents, versions)
    private val missing = MissingModel(AIVendor.OPENAI, "gpt-4", runsOn = "gpt-5.4-nano")
    private fun agent(known: MissingModel? = null) =
        ResolvedAgent(RequestType.INSTRUCTION_PERSONA, "k", "GRP1", customerOverride = true, missingModel = known)

    @Test
    fun `news is saved on the customer's mapping, and their apps load it`() = runTest {
        models.note("CU1", agent(), missing)
        coVerify(exactly = 1) { map.saveMissingModel("CU1", "INSTRUCTION_PERSONA", "GRP1", missing) }
        verify(exactly = 1) { agents.invalidate(RequestType.INSTRUCTION_PERSONA) }
        coVerify(exactly = 1) { versions.bumpCustomer("CU1", CacheVersionRepository.Resource.REQUEST_AGENTS) }
        models.note("CU1", agent(missing), null)
        coVerify(exactly = 1) { map.saveMissingModel("CU1", "INSTRUCTION_PERSONA", "GRP1", null) }
    }

    @Test
    fun `what the mapping says already is not written again`() = runTest {
        models.note("CU1", agent(missing), missing)
        models.note("CU1", agent(), null)
        coVerify(exactly = 0) { map.saveMissingModel(any(), any(), any(), any()) }
    }

    @Test
    fun `a failed write leaves the run its answer`() = runTest {
        coEvery { map.saveMissingModel(any(), any(), any(), any()) } throws IllegalStateException("down")
        models.note("CU1", agent(), missing)
    }
}
