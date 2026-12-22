package com.genflowly.service

import com.genflowly.DynamoDBConstants.GRAPH_CATEGORY_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.models.AgentCategory
import com.genflowly.models.GraphNodeTypes
import com.genflowly.models.Space
import com.genflowly.repository.GraphRepository
import com.genflowly.utils.TtlCache
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Duration

/**
 * The space a chat turn's agent runs in: build for a Code agent, chat for
 * any other agent and for a turn without one. A Code agent is stored as CODE
 * or has a Coding agent step; rows saved before the CODE category still say
 * CONVERSATION, so the steps are checked too.
 *
 * Every chat turn asks, and the common case reads nothing: the graph row is
 * the one the turn already read to check access, a CODE row answers at once,
 * and any other graph's answer is cached under its step ids. A commit that
 * adds or swaps a step changes those ids (a step that changes type gets a new
 * id), so a commit is never answered from a stale entry, on this machine or
 * another; the TTL only bounds the cache. A miss is one consistent
 * BatchGetItem of the graph's steps.
 */
class AgentSpaces(
    private val graphRepository: GraphRepository,
    ttl: Duration = Duration.ofSeconds(60),
    capacity: Int = 10_000,
    nanoTime: () -> Long = System::nanoTime,
) {
    private val hasCodingStep = TtlCache<String, Boolean>(ttl, capacity, nanoTime)

    /** The space of the agent whose live graph row is [graphItem]; no agent (null) is chat. */
    suspend fun spaceOf(graphItem: Map<String, AttributeValue>?): Space {
        if (graphItem == null) return Space.CHAT
        if (graphItem[GRAPH_CATEGORY_KEY]?.s() == AgentCategory.CODE.name) return Space.BUILD
        val nodeIds = graphItem[GRAPH_NODE_IDS_KEY]?.l()?.mapNotNull { it.s() }.orEmpty()
        if (nodeIds.isEmpty()) return Space.CHAT
        val coding = hasCodingStep.getOrLoad(nodeIds.sorted().joinToString(",")) {
            graphRepository.getCustomerGraphNodes(nodeIds).any { GraphNodeTypes.isCoding(it[NODE_TYPE_KEY]?.s()) }
        } ?: false
        return if (coding) Space.BUILD else Space.CHAT
    }
}
