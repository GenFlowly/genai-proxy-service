package com.genflowly.service

import com.genflowly.models.MissingModel
import com.genflowly.models.ResolvedAgent
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.RequestAgentMapRepository
import kotlinx.coroutines.CancellationException
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * Tells a customer which of their agents names a model that its vendor no longer has (UA-924): the note is on the
 * mapping of the action, and the apps show it at the step that names the model.
 */
class MissingModels(
    private val requestAgentMap: RequestAgentMapRepository,
    private val agents: AgentResolutionService,
    private val cacheVersions: CacheVersionService,
) {
    /** [agent] ran for [customerId]: [missing] is its model, or null when that answered. Never fails the run. */
    suspend fun note(customerId: String, agent: ResolvedAgent, missing: MissingModel?) {
        if (missing == agent.missingModel) return
        try {
            requestAgentMap.saveMissingModel(customerId, agent.requestType.name, agent.graphId, missing)
            agents.invalidate(agent.requestType)
            cacheVersions.bumpCustomer(customerId, CacheVersionRepository.Resource.REQUEST_AGENTS)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn(e) { "${agent.requestType}: what became of the agent's model wasn't noted" }
        }
    }
}
