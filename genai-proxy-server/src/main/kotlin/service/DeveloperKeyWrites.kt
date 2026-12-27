package com.genflowly.service

import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.invalidInput
import com.genflowly.models.GraphNodeTypes
import com.genflowly.models.VersionedType
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.PartFollowerRepository
import com.genflowly.repository.ShareRepository
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject

/**
 * What a developer API key may not change because it can steer a Coding step, which runs on the
 * user's Mac (UA-705). Nothing maps an instruction to the agents that name it, so the rule is:
 * - an agent with a Coding step, as stored or as the write would save it, takes no write at all
 *   ([GraphService.planAgentCommit], [GraphService.deleteAgent], and its drafts here);
 * - an existing instruction or part takes none while the caller's account has an agent with a
 *   Coding step, while it is shared with anyone (their Coding agents may follow it), or, for a
 *   part, while another account's instruction follows it;
 * - a helper takes none while the account has an agent with a Coding step ([HelperService]).
 * A new instruction, part or helper may be made. Every check passes outside [DeveloperKeyCaller].
 */
class DeveloperKeyWrites(
    private val graphs: GraphRepository,
    private val shares: ShareRepository,
    private val instructions: InstructionRepository,
    private val followers: PartFollowerRepository? = null,
) {
    /**
     * Refuses a key's draft, restore, discard or commit of [type] [id], [published] as it is now
     * (null: a new item) and [snapshot] what the write saves, when it saves one.
     */
    suspend fun requireMayWrite(customerId: String, type: VersionedType, id: String, published: Published?, snapshot: JsonElement?) {
        if (!byDeveloperKey()) return
        when (type) {
            VersionedType.AGENT -> listOfNotNull(published?.snapshot, snapshot).firstNotNullOfOrNull(::codingStepName)?.let { step ->
                invalidInput(AgentMessage.AGENT_CODING_STEP_NEEDS_SESSION, "nodeId" to step)
            }
            VersionedType.INSTRUCTION, VersionedType.PART -> if ((published?.version ?: 0) > 0) requireMayChange(customerId, type, id)
            VersionedType.MEMORY -> Unit
        }
    }

    /** Refuses a key's delete of the existing instruction or part [id], as [requireMayWrite] would a change. */
    suspend fun requireMayDelete(customerId: String, type: VersionedType, id: String) {
        if (byDeveloperKey()) requireMayChange(customerId, type, id)
    }

    private suspend fun requireMayChange(customerId: String, type: VersionedType, id: String) {
        val steers = graphs.hasCodingStep(customerId) || shares.getSharesForEntity(id).isNotEmpty() ||
            (type == VersionedType.PART && followedElsewhere(customerId, id))
        if (steers) invalidInput(AgentMessage.AGENT_CODING_INPUT_NEEDS_SESSION)
    }

    private suspend fun followedElsewhere(customerId: String, partId: String): Boolean =
        followers?.followersOf(partId).orEmpty().any { follower ->
            val latest = instructions.getLatestInstructionVersion(follower.instructionId) ?: return@any false
            val creator = instructions.getInstruction(follower.instructionId, latest)?.creator
            creator != null && creator != customerId
        }
}

/** Whether a developer API key is the caller ([DeveloperKeyCaller]). */
suspend fun byDeveloperKey(): Boolean = currentCoroutineContext()[DeveloperKeyCaller] != null

/** Whether any of [customerId]'s agents has a Coding step; an error reading them fails rather than answering no. */
suspend fun GraphRepository.hasCodingStep(customerId: String): Boolean =
    nodePages(customerId, NODE_TYPE_KEY).firstOrNull { page -> page.any { GraphNodeTypes.isCoding(it[NODE_TYPE_KEY]?.s()) } } != null

/** The name (else the id) of a Coding step in an agent snapshot ([com.genflowly.models.api.EditorGraph]'s JSON), or null. */
internal fun codingStepName(snapshot: JsonElement): String? {
    val nodes = runCatching { (snapshot as? JsonObject)?.get("nodes")?.jsonArray }.getOrNull() ?: return null
    return nodes.mapNotNull { it as? JsonObject }.firstOrNull { node ->
        GraphNodeTypes.isCoding((node["nodeType"] as? JsonPrimitive)?.content)
    }?.let { node -> (node["name"] as? JsonPrimitive)?.content ?: (node["nodeId"] as? JsonPrimitive)?.content ?: "" }
}
