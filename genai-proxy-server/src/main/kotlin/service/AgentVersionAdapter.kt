package com.genflowly.service

import com.genflowly.DynamoDBConstants.GRAPH_IS_DEFAULT_KEY
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.models.VersionedType
import com.genflowly.models.api.EditorGraph
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

/**
 * Agents in the versioning system. A version is the whole agent as the
 * editor holds it ([EditorGraph]: settings, steps, edges, canvas layout); its
 * published copy is the agent's live graph and step rows, which chats and
 * the retrieval server read. Owners edit their agents; everyone reads System
 * ones, which admins edit through the admin API.
 */
class AgentVersionAdapter(
    private val graphService: GraphService,
    private val agentSpecService: AgentSpecService,
) : VersionedAdapter {
    override val type = VersionedType.AGENT

    override suspend fun published(customerId: String, id: String): Published? {
        val agent = graphService.publishedAgent(id) ?: return null
        if (agent.ownerId != customerId && agent.ownerId != SYSTEM_GRAPH_OWNER) return null
        return publishedOf(agent, editable = agent.ownerId == customerId)
    }

    override suspend fun publishedSystem(id: String): Published? =
        graphService.publishedAgent(id)?.takeIf { it.ownerId == SYSTEM_GRAPH_OWNER }?.let { publishedOf(it, editable = true) }

    private fun publishedOf(agent: GraphService.PublishedAgent, editable: Boolean) = Published(
        ownerId = agent.ownerId,
        version = agent.version,
        snapshot = json.encodeToJsonElement(EditorGraph.serializer(), agent.snapshot),
        editable = editable,
        createdAt = agent.updatedAt,
    )

    override fun normalize(snapshot: JsonElement): JsonElement =
        json.encodeToJsonElement(EditorGraph.serializer(), decode(snapshot))

    override suspend fun publish(
        authorId: String,
        id: String,
        published: Published?,
        snapshot: JsonElement,
        version: Int,
        bearerToken: String?,
    ): Publication {
        val current = graphService.publishedAgent(id) ?: notFound(AgentMessage.AGENT_GRAPH_NOT_FOUND, "graphId" to id)
        val plan = graphService.planAgentCommit(
            current.ownerId, id, current, decode(snapshot), version,
            isDefault = current.row[GRAPH_IS_DEFAULT_KEY]?.bool() ?: false,
        )
        return Publication(
            items = plan.items,
            snapshot = json.encodeToJsonElement(EditorGraph.serializer(), plan.snapshot),
            afterCommit = { graphService.agentCommitted(plan.ownerId) },
        )
    }

    override suspend fun render(customerId: String, snapshot: JsonElement, ownerId: String): String =
        agentSpecService.render(agentSpecService.specOf(customerId, decode(snapshot), ownerId).spec, "yaml")

    /** The parser's message quotes the draft and names server classes, so the refusal says only what it is. */
    private fun decode(snapshot: JsonElement): EditorGraph = try {
        json.decodeFromJsonElement(EditorGraph.serializer(), snapshot)
    } catch (e: Exception) {
        invalidInput(VersionMessage.VERSION_DRAFT_INVALID, "problem" to "it is not an agent")
    }

    private companion object {
        val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    }
}
