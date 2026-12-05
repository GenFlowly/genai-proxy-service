package com.genflowly.service

import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NAME_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.NODE_CONFIG_KEY
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.DynamoDBConstants.NODE_NAME_KEY
import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.TOOL_EXECUTOR_NODE_TYPE
import com.genflowly.models.BuiltinTools
import com.genflowly.models.GraphNodeTypes
import com.genflowly.models.api.Helper
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.HelperRepository
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import java.time.Instant

private val logger = KotlinLogging.logger {}

@Serializable
data class HelperMigrationReport(
    val applied: Boolean,
    val accounts: List<AccountMigration>,
)

@Serializable
data class AccountMigration(
    val customerId: String,
    /** Library rows to create: one per distinct (name, config) in the account. */
    val helpersCreated: List<MigratedHelper>,
    /** Inline profiles that matched a helper already in the library (or a built-in). */
    val helpersReused: List<MigratedHelper>,
    val agents: List<MigratedAgent>,
    /** Agents left as they are: moving a helper there would change what it does. */
    val skipped: List<SkippedAgent> = emptyList(),
)

@Serializable
data class SkippedAgent(val agentId: String, val name: String, val helpers: List<SkippedHelper>)

/**
 * An inline helper the library can't take as it is, and why: [TOOLS_LOST] (it
 * would lose [tools]; a library helper keeps only built-in helper tools, and
 * one left with none runs with the default ones) or [STANDS_IN_FOR_GENERAL]
 * (named "general", it is what a helper call without a name runs; in the
 * library it would be renamed and the call would run the built-in instead).
 */
@Serializable
data class SkippedHelper(val name: String, val reason: String, val tools: List<String> = emptyList()) {
    companion object {
        const val TOOLS_LOST = "tools_lost"
        const val STANDS_IN_FOR_GENERAL = "stands_in_for_general"
    }
}

@Serializable
data class MigratedHelper(val id: String, val name: String, val fromAgents: List<String>)

@Serializable
data class MigratedAgent(
    val agentId: String,
    val name: String,
    /** LLM steps that get the helperIds. */
    val llmSteps: List<String>,
    val helperIds: List<String>,
    /** Tools steps whose inline profiles are removed. */
    val toolsSteps: List<String>,
)

/**
 * Moves helper profiles stored inline in Tools steps ("subagents") into the
 * account's helper library and has the agent's answering LLM steps list them
 * by id instead. Profiles with the same name and config in one account become
 * one helper; a name already taken by a different helper gets " (2)", " (3)"….
 * Dry run unless [apply]; a second run finds nothing left to move.
 */
class HelperMigrationService(
    private val graphRepository: GraphRepository,
    private val helperRepository: HelperRepository,
    private val helperService: HelperService,
    private val cacheVersionService: CacheVersionService,
) {
    private val json = Json { ignoreUnknownKeys = true }

    suspend fun migrate(apply: Boolean): HelperMigrationReport {
        val owners = graphRepository.scanLiveGraphNodesOfType(TOOL_EXECUTOR_NODE_TYPE)
            .filter { inlineProfiles(it[NODE_CONFIG_KEY]?.s()).isNotEmpty() }
            .mapNotNull { it[CUSTOMER_ID_KEY]?.s() }
            .distinct()
            .sorted()
        val accounts = owners.mapNotNull { migrateAccount(it, apply) }
        logger.info { "Helper migration (apply=$apply): ${accounts.size} account(s)" }
        return HelperMigrationReport(applied = apply, accounts = accounts)
    }

    private suspend fun migrateAccount(ownerId: String, apply: Boolean): AccountMigration? {
        val nodes = graphRepository.listCustomerGraphNodes(ownerId).associateBy { it[NODE_ID_KEY]?.s() ?: "" }
        val library = (helperService.builtIns + if (ownerId == SYSTEM_GRAPH_OWNER) emptyList() else helperRepository.listHelpers(ownerId))
            .toMutableList()
        val created = linkedMapOf<String, MigratedHelper>()
        val reused = linkedMapOf<String, MigratedHelper>()
        val toCreate = mutableListOf<Helper>()
        val agents = mutableListOf<MigratedAgent>()
        val skipped = mutableListOf<SkippedAgent>()
        val nodeWrites = mutableListOf<Triple<Map<String, *>, String, String>>()

        graphRepository.listCustomerGraphs(ownerId).forEach { graph ->
            val graphId = graph[GRAPH_ID_KEY]?.s() ?: return@forEach
            val graphName = graph[GRAPH_NAME_KEY]?.s() ?: ""
            val graphNodes = graph[GRAPH_NODE_IDS_KEY]?.l()?.mapNotNull { nodes[it.s()] }.orEmpty()
            val toolsNodes = graphNodes.filter {
                it[NODE_TYPE_KEY]?.s() == TOOL_EXECUTOR_NODE_TYPE && inlineProfiles(it[NODE_CONFIG_KEY]?.s()).isNotEmpty()
            }
            if (toolsNodes.isEmpty()) return@forEach
            // A helper the library would change is left where it is, with its agent: one that lists
            // the owner's own tools, or that the library would leave with no tools (it would then
            // run the default ones), or one named "general", which stands in for the built-in.
            val losing = toolsNodes.flatMap { inlineProfiles(it[NODE_CONFIG_KEY]?.s()) }.mapNotNull { profile ->
                val name = (profile["name"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                val tools = (profile["tools"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
                val dropped = tools.filter { it !in HelperService.HELPER_TOOLS }
                when {
                    name == GENERAL_NAME -> SkippedHelper(name, SkippedHelper.STANDS_IN_FOR_GENERAL)
                    dropped.any { it !in BuiltinTools.names } || (tools.isNotEmpty() && dropped.size == tools.size) ->
                        SkippedHelper(name, SkippedHelper.TOOLS_LOST, dropped)
                    else -> null
                }
            }
            if (losing.isNotEmpty()) {
                skipped += SkippedAgent(graphId, graphName, losing)
                return@forEach
            }
            val answering = graphNodes.filter { isAnsweringLlmStep(it[NODE_TYPE_KEY]?.s(), it[NODE_CONFIG_KEY]?.s()) }

            val ids = toolsNodes.flatMap { inlineProfiles(it[NODE_CONFIG_KEY]?.s()) }.map { profile ->
                val candidate = toHelper(profile)
                val match = library.firstOrNull { sameHelper(it, candidate) }
                if (match != null) {
                    val sink = if (toCreate.any { it.id == match.id }) created else reused
                    sink[match.id] = (sink[match.id] ?: MigratedHelper(match.id, match.name, emptyList()))
                        .let { it.copy(fromAgents = (it.fromAgents + graphName).distinct()) }
                    match.id
                } else {
                    val helper = candidate.copy(
                        id = com.genflowly.models.generateHelperId(),
                        name = freeName(candidate.name, library),
                    )
                    library.add(helper)
                    toCreate.add(helper)
                    created[helper.id] = MigratedHelper(helper.id, helper.name, listOf(graphName))
                    helper.id
                }
            }.distinct().let { migrated ->
                // A Tools step that enables spawn_agent also offered the built-in general helper.
                // Library helpers replace that implicit one, so a migrated agent lists it.
                val offeredGeneral = toolsNodes.any { enablesSpawnAgent(it[NODE_CONFIG_KEY]?.s()) }
                if (offeredGeneral) (migrated + HelperService.GENERAL_HELPER_ID).distinct() else migrated
            }

            answering.forEach { node ->
                val config = node[NODE_CONFIG_KEY]?.s() ?: "{}"
                val merged = (HelperService.helperIdsOf(config) + ids).distinct()
                nodeWrites.add(Triple(node, node[NODE_TYPE_KEY]?.s() ?: "", withHelperIds(config, merged)))
            }
            toolsNodes.forEach { node ->
                nodeWrites.add(Triple(node, TOOL_EXECUTOR_NODE_TYPE, withoutInlineProfiles(node[NODE_CONFIG_KEY]?.s() ?: "{}")))
            }
            agents.add(
                MigratedAgent(
                    agentId = graphId,
                    name = graphName,
                    llmSteps = answering.map { it[NODE_ID_KEY]?.s() ?: "" },
                    helperIds = ids,
                    toolsSteps = toolsNodes.map { it[NODE_ID_KEY]?.s() ?: "" },
                )
            )
        }
        if (agents.isEmpty() && skipped.isEmpty()) return null

        if (apply && agents.isNotEmpty()) {
            val now = Instant.now().toString()
            toCreate.forEach { helperRepository.putHelper(ownerId, it.copy(createdAt = now, updatedAt = now)) }
            nodeWrites.forEach { (node, nodeType, config) ->
                @Suppress("UNCHECKED_CAST")
                val item = node as Map<String, software.amazon.awssdk.services.dynamodb.model.AttributeValue>
                graphRepository.updateCustomerGraphNode(
                    nodeId = item[NODE_ID_KEY]!!.s(),
                    nodeType = nodeType,
                    name = item[NODE_NAME_KEY]?.s() ?: "",
                    config = config,
                )
            }
            if (ownerId == SYSTEM_GRAPH_OWNER) {
                cacheVersionService.bumpSystem(CacheVersionRepository.Resource.AGENTS)
            } else {
                cacheVersionService.bumpCustomer(ownerId, CacheVersionRepository.Resource.AGENTS)
            }
        }
        return AccountMigration(ownerId, created.values.toList(), reused.values.toList(), agents, skipped)
    }

    private fun inlineProfiles(config: String?): List<JsonObject> {
        val obj = config?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() } ?: return emptyList()
        return (obj["subagents"] as? JsonArray)?.mapNotNull { it as? JsonObject }
            ?.filter { (it["name"] as? JsonPrimitive)?.contentOrNull?.isNotBlank() == true }
            .orEmpty()
    }

    /** What a helper call without a name runs (retrieval-server subagent.resolve_profile matches it exactly). */
    private val GENERAL_NAME = "general"

    private fun enablesSpawnAgent(config: String?): Boolean {
        val obj = config?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() } ?: return false
        return (obj["tools"] as? JsonArray)?.any { (it as? JsonPrimitive)?.contentOrNull == "spawn_agent" } == true
    }

    /** The LLM steps that run the tool loop: those writing the answer. */
    private fun isAnsweringLlmStep(nodeType: String?, config: String?): Boolean {
        if (GraphNodeTypes.kinds[nodeType] != "llm") return false
        val obj = config?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() } ?: return false
        return (obj["output_key"] as? JsonPrimitive)?.contentOrNull == "generated_response"
    }

    private fun toHelper(profile: JsonObject): Helper {
        fun str(key: String) = (profile[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
        fun int(key: String) = (profile[key] as? JsonPrimitive)?.intOrNull
        return Helper(
            id = "",
            name = str("name")!!.trim(),
            description = str("description") ?: "",
            prompt = str("prompt"),
            instructionId = str("instruction_id"),
            instructionVersion = int("instruction_version"),
            vendor = str("vendor"),
            model = str("model"),
            tools = (profile["tools"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                ?.filter { it in HelperService.HELPER_TOOLS }.orEmpty(),
            maxRounds = int("max_iterations"),
            maxTurnTokens = int("max_turn_tokens"),
        )
    }

    private fun sameHelper(a: Helper, b: Helper): Boolean =
        a.name.equals(b.name, ignoreCase = true) &&
            a.copy(id = "", name = "", builtIn = false, createdAt = null, updatedAt = null, usedBy = emptyList()) ==
            b.copy(id = "", name = "", builtIn = false, createdAt = null, updatedAt = null, usedBy = emptyList())

    private fun freeName(name: String, library: List<Helper>): String {
        val taken = library.map { it.name.lowercase() }.toSet()
        if (name.lowercase() !in taken) return name
        return generateSequence(2) { it + 1 }.map { "$name ($it)" }.first { it.lowercase() !in taken }
    }

    private fun withHelperIds(config: String, ids: List<String>): String {
        val obj = runCatching { json.parseToJsonElement(config) as? JsonObject }.getOrNull() ?: JsonObject(emptyMap())
        return JsonObject(obj + ("helperIds" to JsonArray(ids.map { JsonPrimitive(it) }))).toString()
    }

    private fun withoutInlineProfiles(config: String): String {
        val obj = runCatching { json.parseToJsonElement(config) as? JsonObject }.getOrNull() ?: return config
        return JsonObject(obj - "subagents").toString()
    }
}
