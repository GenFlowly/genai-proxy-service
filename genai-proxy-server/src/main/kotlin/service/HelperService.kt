package com.genflowly.service

import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NAME_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.NODE_CONFIG_KEY
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.HelperMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.messages.params
import com.genflowly.messages.requireInput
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
import software.amazon.awssdk.core.exception.SdkException
import java.time.Instant

private val logger = KotlinLogging.logger {}

/** A built-in helper can't be changed or deleted (→ 403). */
class BuiltInHelperException : RuntimeException(HelperMessage.HELPER_BUILT_IN_READ_ONLY.english), HasServerMessage {
    override val serverMessage = HelperMessage.HELPER_BUILT_IN_READ_ONLY
    override val params = emptyMap<String, String>()
}

/** The helper is still listed by these agents (→ 409); nothing was deleted. */
class HelperInUseException(val usedBy: List<HelperUsage>) :
    RuntimeException(HelperMessage.HELPER_IN_USE.text(mapOf("count" to usedBy.size.toString()))), HasServerMessage {
    override val serverMessage = HelperMessage.HELPER_IN_USE
    override val params = mapOf("count" to usedBy.size.toString())
}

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
    /** What a helper may name: by default only its owner's own and System instructions. */
    private val readable: ReadableInstructions = ReadableInstructions(instructionRepository),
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
        val builtInIds = builtIns.map { it.id }.toSet()
        // System's rows hold the seeded copies of the built-ins, which are listed once, as built-ins
        val own = helperRepository.listHelpers(customerId).filter { it.id !in builtInIds }.sortedBy { it.name.lowercase() }
        return (builtIns + own).map { it.copy(usedBy = usage[it.id].orEmpty()) }
    }

    /** @throws com.genflowly.messages.NotFoundException (→ 404) when the account can't see it. */
    suspend fun getHelper(customerId: String, helperId: String): Helper {
        val helper = findVisible(customerId, helperId) ?: notFound(HelperMessage.HELPER_NOT_FOUND, "helperId" to helperId)
        return helper.copy(usedBy = usageByHelper(customerId)[helperId].orEmpty())
    }

    suspend fun createHelper(customerId: String, req: UpsertHelperRequest): Helper {
        val clean = validate(customerId, req, selfId = null, existing = null)
        val now = Instant.now().toString()
        val helper = clean.copy(id = com.genflowly.models.generateHelperId(), createdAt = now, updatedAt = now)
        helperRepository.putHelper(customerId, helper)
        return helper
    }

    /**
     * @throws BuiltInHelperException (→ 403) for a built-in.
     * @throws com.genflowly.messages.NotFoundException (→ 404) when the account has no such helper.
     * @throws InvalidInputException (→ 400) AGENT_CODING_INPUT_NEEDS_SESSION for a developer key while
     *   the account has an agent with a Coding step ([DeveloperKeyWrites]).
     */
    suspend fun updateHelper(customerId: String, helperId: String, req: UpsertHelperRequest): Helper {
        val existing = ownOrThrow(customerId, helperId)
        if (byDeveloperKey() && graphRepository.hasCodingStep(customerId)) invalidInput(AgentMessage.AGENT_CODING_INPUT_NEEDS_SESSION)
        val clean = validate(customerId, req, selfId = helperId, existing = existing)
        val helper = clean.copy(id = helperId, createdAt = existing.createdAt, updatedAt = Instant.now().toString())
        helperRepository.putHelper(customerId, helper)
        return helper.copy(usedBy = usageByHelper(customerId)[helperId].orEmpty())
    }

    /**
     * @throws BuiltInHelperException (→ 403) for a built-in.
     * @throws HelperInUseException (→ 409) while an agent still lists it.
     * @throws com.genflowly.messages.NotFoundException (→ 404) when the account has no such helper.
     */
    suspend fun deleteHelper(customerId: String, helperId: String) {
        ownOrThrow(customerId, helperId)
        // Fails closed: a read that fails must not make the helper look unused.
        val usedBy = usageByHelper(customerId, failClosed = true)[helperId].orEmpty()
        if (usedBy.isNotEmpty()) throw HelperInUseException(usedBy)
        helperRepository.deleteHelper(customerId, helperId)
    }

    /**
     * Those of [instructionIds] that an agent of [customerId], or a helper of theirs apart from the
     * [removed] ones, names. A read that fails fails this: it must not make an instruction look unused.
     */
    suspend fun instructionsInUse(customerId: String, instructionIds: Collection<String>, removed: Set<String>): Set<String> {
        val used = helperRepository.listHelpers(customerId).filterNot { it.id in removed }.mapNotNullTo(mutableSetOf()) { it.instructionId }
        graphRepository.nodePages(customerId, NODE_CONFIG_KEY).collect { page ->
            page.forEach { node -> instructionIds.filterTo(used) { it in node[NODE_CONFIG_KEY]?.s().orEmpty() } }
        }
        return used
    }

    /** True when [ownerId]'s agents may list [helperId]: its own helper or a built-in. */
    suspend fun isUsableBy(ownerId: String, helperId: String): Boolean =
        builtIns.any { it.id == helperId } || helperRepository.getHelper(ownerId, helperId) != null

    private suspend fun findVisible(customerId: String, helperId: String): Helper? =
        builtIns.firstOrNull { it.id == helperId } ?: helperRepository.getHelper(customerId, helperId)

    private suspend fun ownOrThrow(customerId: String, helperId: String): Helper {
        if (builtIns.any { it.id == helperId }) {
            throw BuiltInHelperException()
        }
        return helperRepository.getHelper(customerId, helperId)
            ?: notFound(HelperMessage.HELPER_NOT_FOUND, "helperId" to helperId)
    }

    /**
     * The helper [req] describes, checked. Its instruction must exist and, unless the helper is
     * System's or keeps the instruction and version it had ([existing]), be one [customerId] may
     * read: otherwise it answers HELPER_INSTRUCTION_NOT_FOUND, as for an instruction that doesn't exist.
     */
    private suspend fun validate(customerId: String, req: UpsertHelperRequest, selfId: String?, existing: Helper?): Helper {
        profileProblems(req).firstOrNull()?.let { throw it }
        val name = req.name.trim()
        val taken = (builtIns + helperRepository.listHelpers(customerId))
            .any { it.id != selfId && it.name.equals(name, ignoreCase = true) }
        requireInput(!taken, HelperMessage.HELPER_NAME_TAKEN, "name" to name)
        val description = req.description.trim()
        val tools = req.tools.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        val vendor = req.vendor?.trim()?.takeIf { it.isNotEmpty() }
        val model = req.model?.trim()?.takeIf { it.isNotEmpty() }

        val instructionId = req.instructionId?.trim()?.takeIf { it.isNotEmpty() }
        if (instructionId != null) {
            val kept = existing != null && existing.instructionId == instructionId && existing.instructionVersion == req.instructionVersion
            val head = (if (kept || customerId == SYSTEM_GRAPH_OWNER) instructionRepository.head(instructionId) else readable.head(customerId, instructionId))
                ?: invalidInput(HelperMessage.HELPER_INSTRUCTION_NOT_FOUND, "instructionId" to instructionId)
            val version = req.instructionVersion ?: head.version
            requireInput(
                instructionRepository.getInstruction(instructionId, version) != null,
                HelperMessage.HELPER_INSTRUCTION_VERSION_NOT_FOUND, "instructionId" to instructionId, "version" to version,
            )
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
    private suspend fun usageByHelper(customerId: String, failClosed: Boolean = false): Map<String, List<HelperUsage>> = try {
        val listed = HashMap<String, Set<String>>()
        graphRepository.nodePages(customerId, NODE_ID_KEY, NODE_CONFIG_KEY).collect { page ->
            page.forEach { node -> helperIdsOf(node[NODE_CONFIG_KEY]?.s()).toSet().takeIf { it.isNotEmpty() }?.let { listed[node[NODE_ID_KEY]?.s() ?: ""] = it } }
        }
        val usage = mutableMapOf<String, MutableList<HelperUsage>>()
        graphRepository.graphPages(customerId, GRAPH_ID_KEY, GRAPH_NAME_KEY, GRAPH_NODE_IDS_KEY).collect { page ->
            page.forEach { graph ->
                val graphId = graph[GRAPH_ID_KEY]?.s() ?: return@forEach
                graph[GRAPH_NODE_IDS_KEY]?.l()?.mapNotNull { it.s() }.orEmpty().flatMap { listed[it].orEmpty() }.toSet()
                    .forEach { usage.getOrPut(it) { mutableListOf() }.add(HelperUsage(graphId, graph[GRAPH_NAME_KEY]?.s() ?: "")) }
            }
        }
        usage
    } catch (e: SdkException) {
        if (failClosed) throw e
        logger.error(e) { "Could not read which agents of $customerId use a helper" }
        emptyMap()
    }

    companion object {
        private const val BUILT_INS_RESOURCE = "config/builtin-helpers.json"
        private const val MAX_NAME_LENGTH = 60

        /** The built-in general helper (builtin-helpers.json), the library's "general". */
        const val GENERAL_HELPER_ID = "HLP_GENERAL"
        private val NAME_PATTERN = Regex("^[A-Za-z0-9 _()-]+$")

        /** Built-in tools a helper may use: never spawn_agent (helpers don't nest) or memories. */
        val HELPER_TOOLS = listOf(
            "search_knowledge_base", "web_search", "generate_pdf", "write_todos", "fs_write", "fs_read", "fs_list",
        )

        private val configJson = Json { ignoreUnknownKeys = true }

        /** What's wrong with a helper's own fields (its name's uniqueness and instruction aside), as the failures a person sees. */
        fun profileProblems(req: UpsertHelperRequest): List<InvalidInputException> {
            val issues = mutableListOf<InvalidInputException>()
            fun issue(message: HelperMessage, vararg values: Pair<String, Any?>) {
                issues += InvalidInputException(message, params(*values))
            }
            val name = req.name.trim()
            when {
                name.isEmpty() -> issue(HelperMessage.HELPER_NAME_MISSING)
                name.length > MAX_NAME_LENGTH -> issue(HelperMessage.HELPER_NAME_TOO_LONG, "max" to MAX_NAME_LENGTH)
                !NAME_PATTERN.matches(name) -> issue(HelperMessage.HELPER_NAME_INVALID)
            }
            if (req.description.isBlank()) issue(HelperMessage.HELPER_DESCRIPTION_MISSING)
            val unknown = req.tools.map { it.trim() }.filter { it.isNotEmpty() && it !in HELPER_TOOLS }.distinct()
            if (unknown.isNotEmpty()) {
                issue(
                    HelperMessage.HELPER_TOOLS_NOT_ALLOWED,
                    "tools" to unknown.joinToString(", "), "allowed" to HELPER_TOOLS.joinToString(", "),
                )
            }
            if (!req.vendor.isNullOrBlank() && req.model.isNullOrBlank()) issue(HelperMessage.HELPER_VENDOR_NEEDS_MODEL)
            req.maxRounds?.let { if (it !in 1..100) issue(HelperMessage.HELPER_MAX_ROUNDS_OUT_OF_RANGE, "maxRounds" to it) }
            req.maxTurnTokens?.let {
                if (it !in 1_000..500_000) issue(HelperMessage.HELPER_MAX_TURN_TOKENS_OUT_OF_RANGE, "maxTurnTokens" to it)
            }
            return issues
        }

        /** Same name (any case) and the same profile. */
        fun sameHelper(a: Helper, b: Helper): Boolean =
            a.name.equals(b.name, ignoreCase = true) && profileOf(a) == profileOf(b)

        private fun profileOf(h: Helper) =
            h.copy(id = "", name = "", builtIn = false, createdAt = null, updatedAt = null, usedBy = emptyList())

        /**
         * [name], or "[name] (2)", "(3)"… when a helper in [library] already has
         * it, shortened so the result is still a valid name.
         */
        fun freeName(name: String, library: List<Helper>): String {
            val taken = library.map { it.name.lowercase() }.toSet()
            if (name.lowercase() !in taken) return name
            return generateSequence(2) { it + 1 }
                .map { n -> " ($n)".let { suffix -> name.take(MAX_NAME_LENGTH - suffix.length).trimEnd() + suffix } }
                .first { it.lowercase() !in taken }
        }

        /** The helpers an LLM step's config uses: the helperIds it may call, then the helper it runs as (`helper`). */
        fun helperIdsOf(config: String?): List<String> {
            val obj = configOf(config) ?: return emptyList()
            val runsAs = (obj["helper"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
            return (callableHelperIdsOf(config) + listOfNotNull(runsAs)).distinct()
        }

        /** The helperIds an LLM step may call through spawn_agent (empty for any other config). */
        fun callableHelperIdsOf(config: String?): List<String> =
            (configOf(config)?.get("helperIds") as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()

        private fun configOf(config: String?): JsonObject? =
            config?.let { runCatching { configJson.parseToJsonElement(it) as? JsonObject }.getOrNull() }
    }
}
