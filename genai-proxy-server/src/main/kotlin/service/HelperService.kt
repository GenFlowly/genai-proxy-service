package com.genflowly.service

import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NAME_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.NODE_CONFIG_KEY
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.models.api.Helper
import com.genflowly.models.api.HelperUsage
import com.genflowly.models.api.UpsertHelperRequest
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.HelperRepository
import com.genflowly.repository.InstructionRepository
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import mu.KotlinLogging
import java.time.Instant

private val logger = KotlinLogging.logger {}

/** A built-in helper can't be changed or deleted (→ 403). */
class BuiltInHelperException(message: String) : RuntimeException(message)

/** The helper is still listed by these agents (→ 409); nothing was deleted. */
class HelperInUseException(val usedBy: List<HelperUsage>) :
    RuntimeException("This helper is used by ${usedBy.size} agent(s); remove it from them first.")

/**
 * The account's helper library. Built-ins are System rows every account
 * sees; an account's own helpers are only ever found under its customerId.
 * `usedBy` is derived from the account's agents: an LLM step's config lists
 * the helperIds it may call.
 */
class HelperService(
    private val helperRepository: HelperRepository,
    private val graphRepository: GraphRepository,
    private val instructionRepository: InstructionRepository,
) {

    private val json = Json { ignoreUnknownKeys = true }

    /** Built-in helper definitions, bundled with the proxy. */
    val builtIns: List<Helper> by lazy {
        val text = checkNotNull(javaClass.classLoader.getResourceAsStream(BUILT_INS_RESOURCE)) {
            "Bundled resource '$BUILT_INS_RESOURCE' not found on the classpath"
        }.bufferedReader(Charsets.UTF_8).use { it.readText() }
        json.parseToJsonElement(text).jsonObject.getValue("helpers").jsonArray
            .map { json.decodeFromJsonElement<Helper>(it).copy(builtIn = true) }
    }

    /** Writes each built-in as a System row when it is missing or differs. */
    suspend fun seedBuiltIns() {
        val stored = helperRepository.listHelpers(SYSTEM_GRAPH_OWNER).associateBy { it.id }
        builtIns.forEach { helper ->
            val current = stored[helper.id]
            if (current == null || current.copy(createdAt = null, updatedAt = null) != helper.copy(builtIn = false)) {
                val now = Instant.now().toString()
                helperRepository.putHelper(
                    SYSTEM_GRAPH_OWNER,
                    helper.copy(builtIn = false, createdAt = current?.createdAt ?: now, updatedAt = now),
                )
                logger.info { "Seeded built-in helper ${helper.id} ('${helper.name}')" }
            }
        }
    }

    suspend fun listHelpers(customerId: String): List<Helper> {
        val usage = usageByHelper(customerId)
        val own = helperRepository.listHelpers(customerId).sortedBy { it.name.lowercase() }
        return (builtIns + own).map { it.copy(usedBy = usage[it.id].orEmpty()) }
    }

    /** @throws IllegalStateException (→ 404) when the account can't see it. */
    suspend fun getHelper(customerId: String, helperId: String): Helper {
        val helper = findVisible(customerId, helperId) ?: throw IllegalStateException("Helper '$helperId' not found.")
        return helper.copy(usedBy = usageByHelper(customerId)[helperId].orEmpty())
    }

    suspend fun createHelper(customerId: String, req: UpsertHelperRequest): Helper {
        val clean = validate(customerId, req, selfId = null)
        val now = Instant.now().toString()
        val helper = clean.copy(id = com.genflowly.models.generateHelperId(), createdAt = now, updatedAt = now)
        helperRepository.putHelper(customerId, helper)
        return helper
    }

    /**
     * @throws BuiltInHelperException (→ 403) for a built-in.
     * @throws IllegalStateException (→ 404) when the account has no such helper.
     */
    suspend fun updateHelper(customerId: String, helperId: String, req: UpsertHelperRequest): Helper {
        val existing = ownOrThrow(customerId, helperId)
        val clean = validate(customerId, req, selfId = helperId)
        val helper = clean.copy(id = helperId, createdAt = existing.createdAt, updatedAt = Instant.now().toString())
        helperRepository.putHelper(customerId, helper)
        return helper.copy(usedBy = usageByHelper(customerId)[helperId].orEmpty())
    }

    /**
     * @throws BuiltInHelperException (→ 403) for a built-in.
     * @throws HelperInUseException (→ 409) while an agent still lists it.
     * @throws IllegalStateException (→ 404) when the account has no such helper.
     */
    suspend fun deleteHelper(customerId: String, helperId: String) {
        ownOrThrow(customerId, helperId)
        // Fails closed: a read that fails must not make the helper look unused.
        val usedBy = usageByHelper(customerId, failClosed = true)[helperId].orEmpty()
        if (usedBy.isNotEmpty()) throw HelperInUseException(usedBy)
        helperRepository.deleteHelper(customerId, helperId)
    }

    /** True when [ownerId]'s agents may list [helperId]: its own helper or a built-in. */
    suspend fun isUsableBy(ownerId: String, helperId: String): Boolean =
        builtIns.any { it.id == helperId } || helperRepository.getHelper(ownerId, helperId) != null

    private suspend fun findVisible(customerId: String, helperId: String): Helper? =
        builtIns.firstOrNull { it.id == helperId } ?: helperRepository.getHelper(customerId, helperId)

    private suspend fun ownOrThrow(customerId: String, helperId: String): Helper {
        if (builtIns.any { it.id == helperId }) {
            throw BuiltInHelperException("Built-in helpers can't be changed or deleted.")
        }
        return helperRepository.getHelper(customerId, helperId)
            ?: throw IllegalStateException("Helper '$helperId' not found.")
    }

    private suspend fun validate(customerId: String, req: UpsertHelperRequest, selfId: String?): Helper {
        val name = req.name.trim()
        require(name.isNotEmpty()) { "A helper needs a name." }
        require(name.length <= MAX_NAME_LENGTH) { "A helper's name is at most $MAX_NAME_LENGTH characters." }
        require(NAME_PATTERN.matches(name)) { "A helper's name uses only letters, digits, spaces, '-' and '_'." }
        val taken = (builtIns + helperRepository.listHelpers(customerId))
            .any { it.id != selfId && it.name.equals(name, ignoreCase = true) }
        require(!taken) { "There is already a helper named '$name'." }
        val description = req.description.trim()
        require(description.isNotEmpty()) { "Say when to use the helper: the agent reads this to decide." }

        val tools = req.tools.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        val unknown = tools.filterNot { it in HELPER_TOOLS }
        require(unknown.isEmpty()) {
            "A helper can't use ${unknown.joinToString(", ")}. Tools a helper can use: ${HELPER_TOOLS.joinToString(", ")}."
        }
        val vendor = req.vendor?.trim()?.takeIf { it.isNotEmpty() }
        val model = req.model?.trim()?.takeIf { it.isNotEmpty() }
        require(vendor == null || model != null) { "A helper on its own vendor needs a model." }
        req.maxRounds?.let { require(it in 1..100) { "maxRounds must be between 1 and 100 (got $it)." } }
        req.maxTurnTokens?.let { require(it in 1_000..500_000) { "maxTurnTokens must be between 1000 and 500000 (got $it)." } }

        val instructionId = req.instructionId?.trim()?.takeIf { it.isNotEmpty() }
        if (instructionId != null) {
            val version = req.instructionVersion
                ?: instructionRepository.getLatestInstructionVersion(instructionId)
                ?: throw IllegalArgumentException("Instruction $instructionId not found.")
            requireNotNull(instructionRepository.getInstruction(instructionId, version)) {
                "Instruction $instructionId v$version not found."
            }
        }
        return Helper(
            id = selfId ?: "",
            name = name,
            description = description,
            prompt = req.prompt?.trim()?.takeIf { it.isNotEmpty() },
            instructionId = instructionId,
            instructionVersion = req.instructionVersion?.takeIf { instructionId != null },
            vendor = vendor,
            model = model,
            tools = tools,
            maxRounds = req.maxRounds,
            maxTurnTokens = req.maxTurnTokens,
        )
    }

    /** helperId → the account's agents whose LLM steps list it. */
    private suspend fun usageByHelper(customerId: String, failClosed: Boolean = false): Map<String, List<HelperUsage>> {
        val nodes = if (failClosed) graphRepository.listCustomerGraphNodesOrThrow(customerId)
            else graphRepository.listCustomerGraphNodes(customerId)
        val graphs = if (failClosed) graphRepository.listCustomerGraphsOrThrow(customerId)
            else graphRepository.listCustomerGraphs(customerId)
        val configs = nodes.associate { (it[NODE_ID_KEY]?.s() ?: "") to (it[NODE_CONFIG_KEY]?.s() ?: "{}") }
        val usage = mutableMapOf<String, MutableList<HelperUsage>>()
        graphs.forEach { graph ->
            val graphId = graph[GRAPH_ID_KEY]?.s() ?: return@forEach
            val name = graph[GRAPH_NAME_KEY]?.s() ?: ""
            val ids = graph[GRAPH_NODE_IDS_KEY]?.l()?.mapNotNull { it.s() }.orEmpty()
                .flatMap { helperIdsOf(configs[it]) }
                .toSet()
            ids.forEach { usage.getOrPut(it) { mutableListOf() }.add(HelperUsage(graphId, name)) }
        }
        return usage
    }

    companion object {
        private const val BUILT_INS_RESOURCE = "config/builtin-helpers.json"
        private const val MAX_NAME_LENGTH = 60

        /** The built-in general helper (builtin-helpers.json), the library's "general". */
        const val GENERAL_HELPER_ID = "HLP_GENERAL"
        private val NAME_PATTERN = Regex("^[A-Za-z0-9 _-]+$")

        /** Built-in tools a helper may use: never spawn_agent (helpers don't nest) or memories. */
        val HELPER_TOOLS = listOf(
            "search_knowledge_base", "web_search", "generate_pdf", "write_todos", "fs_write", "fs_read", "fs_list",
        )

        private val configJson = Json { ignoreUnknownKeys = true }

        /** The helperIds an LLM step's config lists (empty for any other config). */
        fun helperIdsOf(config: String?): List<String> {
            val obj = config?.let { runCatching { configJson.parseToJsonElement(it) as? JsonObject }.getOrNull() }
                ?: return emptyList()
            return (obj["helperIds"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
        }
    }
}
