package com.genflowly.service

import com.genflowly.DynamoDBConstants.DELETED_AT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_CATEGORY_KEY
import com.genflowly.DynamoDBConstants.GRAPH_TEMPLATE_KEY
import com.genflowly.DynamoDBConstants.GRAPH_EDGES_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ENTRY_POINT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_IS_DEFAULT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_LAYOUT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_INPUT_NAME_KEY
import com.genflowly.DynamoDBConstants.GRAPH_MAX_ITERATIONS_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NAME_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.DynamoDBConstants.LATEST_VERSION_KEY
import com.genflowly.DynamoDBConstants.NODE_CONFIG_KEY
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.DynamoDBConstants.NODE_NAME_KEY
import com.genflowly.DynamoDBConstants.SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.SYNC_UPDATED_AT_KEY
import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.DynamoDBConstants.VERSION_KEY
import com.genflowly.GENERATION_NODE_TYPE
import com.genflowly.TOOL_EXECUTOR_NODE_TYPE
import com.genflowly.models.AgentCategory
import com.genflowly.models.AgentInputName
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.models.api.AgentValidationResponse
import com.genflowly.models.api.EditorGraph
import com.genflowly.models.api.EditorGraphNode
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.conflict
import com.genflowly.repository.AgentRows
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.EntityVersionRepository.VersionRow
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import java.time.Instant
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import com.genflowly.models.BuiltinTools
import com.genflowly.models.GenerationNodeConfig
import com.genflowly.models.GraphNodeTypes
import com.genflowly.models.NodeModelPreference
import com.genflowly.SYSTEM_SCOPE
import com.genflowly.config.ConversationReads
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ListRefusedException
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.messages.requireInput
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.RequestAgentMapRepository
import com.genflowly.models.api.AgentNodeResponse
import com.genflowly.models.api.AgentResponse
import com.genflowly.models.api.CreateAgentRequest
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.NewAgentNode
import com.genflowly.models.api.GetCustomerAgentsResponse
import com.genflowly.models.api.UpdateAgentNodePatch
import com.genflowly.models.api.UpdateAgentRequest
import com.genflowly.utils.HeapWeight
import com.genflowly.utils.PARALLEL_READS
import com.genflowly.utils.mapConcurrently
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import mu.KotlinLogging
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.count
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.flow.transform
import software.amazon.awssdk.core.exception.SdkException
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

private val logger = KotlinLogging.logger {}

/** How long a copy of the System agents is kept at most, even while their version stands. */
private const val SYSTEM_AGENTS_MAX_AGE_NANOS = 60_000_000_000L

/** What the instruction names of one agent's own view may take; no name anyone reads comes near it. */
private const val ONE_AGENT_NAMES_BYTES = 1024L * 1024

/** Thrown when a non-admin tries to edit a System-owned agent in place (→ HTTP 403). */
class SystemAgentEditForbiddenException(graphId: String) :
    RuntimeException(AgentMessage.AGENT_SYSTEM_READ_ONLY.text(mapOf("graphId" to graphId))), HasServerMessage {
    override val serverMessage = AgentMessage.AGENT_SYSTEM_READ_ONLY
    override val params = mapOf("graphId" to graphId)
}

class GraphService(
    private val graphRepository: GraphRepository,
    private val instructionRepository: InstructionRepository,
    private val requestAgentMapRepository: RequestAgentMapRepository,
    private val cacheVersionService: CacheVersionService,
    /** Checks the helperIds an LLM step lists; null skips the check. */
    private val helperService: HelperService? = null,
    /** The owner's own tools, which a step may list besides the built-ins; null skips the tools check. */
    private val customerToolsRepository: CustomerToolsRepository? = null,
    /** The versioning system's store: every write to an agent commits a version through it. */
    private val versions: EntityVersionRepository? = null,
    /** The owner's saved test runs, deleted with the agent. */
    private val testRuns: com.genflowly.repository.AgentTestRunRepository? = null,
    /** Numbers every Code agent commit and deletion for the Mac app's Build sync; null numbers nothing. */
    private val buildSync: com.genflowly.repository.BuildSyncSequenceRepository? = null,
    /** What a step may name, and the names a step shows: by default only its owner's own and System instructions. */
    private val readable: ReadableInstructions = ReadableInstructions(instructionRepository),
    /** What a list of agents is counted against. */
    private val reads: ConversationReads = ConversationReads(),
) {

    /** The System agents with their steps, as read at [readAt] (System.nanoTime) under the System agents [version]. */
    private class SystemAgents(
        val version: Long,
        val readAt: Long,
        val graphs: List<Map<String, AttributeValue>>,
        val nodeById: Map<String, Map<String, AttributeValue>>,
    )

    @Volatile
    private var systemAgentsCopy: SystemAgents? = null

    private val snapshotJson = kotlinx.serialization.json.Json { encodeDefaults = true }

    private val nodeConfigJson = kotlinx.serialization.json.Json {
        encodeDefaults = false
        ignoreUnknownKeys = true
    }

    // The /agents and /request-agents client caches are version-gated: every
    // mutation of graphs, nodes or map entries in this service must bump the
    // matching counter or clients serve stale data until the next bump.
    private suspend fun bumpAgentsVersion(ownerId: String) {
        if (ownerId == SYSTEM_GRAPH_OWNER) {
            cacheVersionService.bumpSystem(CacheVersionRepository.Resource.AGENTS)
        } else {
            cacheVersionService.bumpCustomer(ownerId, CacheVersionRepository.Resource.AGENTS)
        }
    }

    private suspend fun bumpRequestAgentsVersion(ownerId: String) {
        if (ownerId == SYSTEM_GRAPH_OWNER) {
            cacheVersionService.bumpSystem(CacheVersionRepository.Resource.REQUEST_AGENTS)
        } else {
            cacheVersionService.bumpCustomer(ownerId, CacheVersionRepository.Resource.REQUEST_AGENTS)
        }
    }

    // ─── Generation agents (1-node graphs behind the request-agent map) ───────

    /**
     * Creates a 1-node GENERATION agent owned by [customerId]: a graph whose
     * single node references the instruction holding the system-prompt
     * template. Used by the admin panel for the global request-agent map, and
     * later by customers building their own agents.
     *
     * @throws IllegalArgumentException on a blank name or missing instruction.
     */
    suspend fun createGenerationAgent(customerId: String, req: CreateAgentRequest): AgentResponse {
        requireInput(req.name.isNotBlank(), AgentMessage.AGENT_NAME_BLANK)
        requireInput(
            req.thinkingLevel == null || req.thinkingLevel in setOf("none", "low", "medium", "high"),
            AgentMessage.AGENT_THINKING_LEVEL_INVALID
        )
        val instruction = readable.head(customerId, req.instructionId)
        val instructionVersion = req.instructionVersion ?: instruction?.version
            ?: invalidInput(AgentMessage.AGENT_INSTRUCTION_NOT_FOUND, "instructionId" to req.instructionId)
        requireInput(
            instruction != null && instructionRepository.getInstruction(req.instructionId, instructionVersion) != null,
            AgentMessage.AGENT_INSTRUCTION_VERSION_NOT_FOUND,
            "instructionId" to req.instructionId, "version" to instructionVersion
        )

        val nodeConfig = GenerationNodeConfig(
            instructionId = req.instructionId,
            instructionVersion = req.instructionVersion,
            inputTemplate = req.inputTemplate,
            outputFormat = req.outputFormat,
            modelPreference = req.modelPreference?.let {
                NodeModelPreference(vendor = it.aiVendor.name, model = it.model)
            },
            maxTokens = req.maxTokens,
            thinkingLevel = req.thinkingLevel
        )
        val configJson = nodeConfigJson.encodeToString(GenerationNodeConfig.serializer(), nodeConfig)

        val category = (req.category?.let { AgentCategory.parse(it) } ?: AgentCategory.CONVERSATION).name
        val graphId = com.genflowly.models.generateGraphId()
        val snapshot = EditorGraph(
            name = req.name,
            category = category,
            maxIterations = 1,
            entryPoint = "gen",
            edges = """{"edges":[{"from":"gen","to":"__end__"}]}""",
            nodes = listOf(EditorGraphNode("gen", GENERATION_NODE_TYPE, req.name, configJson)),
        )
        val plan = planAgentCommit(customerId, graphId, null, snapshot, version = 1, isDefault = false, validate = false)
        commitAgent(customerId, plan, null, VersionReason.CREATED)
        logger.info { "Created generation agent $graphId ('${req.name}') → instruction ${req.instructionId} for $customerId" }
        return committedAgent(customerId, graphId, isSystem = false)
    }

    // ─── System-published default graph ───────────────────────────────────────
    //
    // There is no per-customer seeding. The admin panel authors and publishes a
    // single default graph owned by SYSTEM_GRAPH_OWNER; every customer without
    // an own default graph is served that graph (isSystem=true in responses).
    // Customers never edit System graphs in place — they fork explicitly via
    // [forkAgent] and edit the fork.

    /** The published System default graph, hydrated, or null when unpublished. */
    suspend fun getSystemDefaultAgentOrNull(): AgentResponse? {
        val item = graphRepository.getDefaultCustomerGraph(SYSTEM_GRAPH_OWNER) ?: return null
        return agentResponseFrom(item, nodesOf(item), isSystem = true)
    }

    /**
     * Publishes the System default graph for the first time (admin only).
     * @throws IllegalArgumentException when one is already published.
     */
    suspend fun publishSystemDefaultGraph(req: CreateGraphAgentRequest): AgentResponse {
        requireInput(
            graphRepository.getDefaultCustomerGraph(SYSTEM_GRAPH_OWNER) == null,
            AgentMessage.AGENT_SYSTEM_DEFAULT_ALREADY_PUBLISHED
        )
        return createGraphAgent(SYSTEM_GRAPH_OWNER, req.copy(isDefault = true), isSystem = true, reason = VersionReason.ADMIN)
    }

    /**
     * Publishes a System-owned, non-default agent for the seeders: every id (graph, nodes) is
     * supplied by the caller and the graph's live row is written with a
     * conditional create, so racing instances writing identical ids/content
     * cannot produce duplicates. Returns the (created or already-present)
     * hydrated agent.
     */
    suspend fun publishSeededSystemAgent(
        req: CreateGraphAgentRequest,
        graphId: String,
        nodeIdByTempId: Map<String, String>,
    ): AgentResponse {
        requireInput(req.name.isNotBlank(), AgentMessage.AGENT_NAME_BLANK)
        requireInput(req.nodes.isNotEmpty(), AgentMessage.AGENT_NODES_EMPTY)
        validateTempIds(req.nodes)
        req.nodes.forEach { require(it.tempId in nodeIdByTempId) { "node '${it.tempId}' is missing a seeded nodeId" } }

        if (graphRepository.getCustomerGraph(graphId) == null) {
            val plan = planAgentCommit(
                SYSTEM_GRAPH_OWNER, graphId, null, snapshotOf(req), version = 1, isDefault = false, fixedIds = nodeIdByTempId,
            )
            // Racing instances write the same ids and content: the loser's
            // conditional create is refused and it reuses the winner's agent.
            if (commitAgent(SYSTEM_GRAPH_OWNER, plan, null, VersionReason.SYSTEM, refusedIsConflict = false)) {
                logger.info { "Published seeded System agent $graphId ('${req.name}')" }
            } else {
                logger.info { "Seeded graph $graphId already exists — another instance won; reusing it" }
            }
        }
        bumpAgentsVersion(SYSTEM_GRAPH_OWNER)

        val item = graphRepository.getCustomerGraph(graphId)
            ?: throw IllegalStateException("Seeded graph $graphId not readable after creation.")
        return agentResponseFrom(item, nodesOf(item), isSystem = true)
    }

    /**
     * Applies an agent update to the published System default graph (admin only),
     * recorded as [adminId]'s version.
     * isDefault is pinned to true — the System graph must stay the default.
     * @throws IllegalStateException when no System graph is published yet.
     */
    suspend fun updateSystemDefaultGraph(req: UpdateAgentRequest, adminId: String): AgentResponse {
        val item = graphRepository.getDefaultCustomerGraph(SYSTEM_GRAPH_OWNER)
            ?: notFound(AgentMessage.AGENT_SYSTEM_DEFAULT_NOT_PUBLISHED)
        val graphId = item[GRAPH_ID_KEY]?.s()
            ?: throw IllegalStateException("System default graph is missing its graphId.")
        return applyAgentUpdate(item, SYSTEM_GRAPH_OWNER, graphId, req.copy(isDefault = null), isSystem = true, authorId = adminId)
    }

    /**
     * Explicitly forks a System (shared) agent into a customer-owned copy named
     * `<agent-name>-<version>-forked` (version = the source's latest at fork
     * time). The fork inherits the source's category; for request-type agents
     * the customer's map overrides are mirrored onto the fork so it takes
     * effect; a fork of the System default graph becomes the customer's
     * default. This is the ONLY way for non-admins to derive an editable copy
     * — direct edits of System agents are rejected (see [updateAgent]).
     *
     * @throws IllegalStateException when the graph is missing or not System-owned (→ 404).
     */
    suspend fun forkAgent(customerId: String, graphId: String): AgentResponse {
        val source = graphRepository.getCustomerGraph(graphId)
            ?: notFound(AgentMessage.AGENT_GRAPH_NOT_FOUND, "graphId" to graphId)
        if (source["customerId"]?.s() != SYSTEM_GRAPH_OWNER) {
            // Only System agents are forkable; anything else reads as not-found
            // (customers fork their own agents by just editing them).
            notFound(AgentMessage.AGENT_GRAPH_NOT_FOUND, "graphId" to graphId)
        }

        val requestTypeByGraphId = (
            requestAgentMapRepository.listMapEntries(SYSTEM_SCOPE) +
                requestAgentMapRepository.listMapEntries(customerId)
            ).associate { it.graphId to it.requestType }
        val version = source[LATEST_VERSION_KEY]?.n()?.toInt() ?: 1
        val sourceName = source[GRAPH_NAME_KEY]?.s() ?: "Agent"

        val published = publishedAgent(graphId) ?: notFound(AgentMessage.AGENT_GRAPH_NOT_FOUND, "graphId" to graphId)
        val category = AgentCategory.of(
            published.snapshot.nodes.map { it.nodeType },
            source[GRAPH_CATEGORY_KEY]?.s()
                ?: requestTypeByGraphId[graphId]?.let { AgentCategory.categoryForRequestType(it)?.name }
                ?: AgentCategory.CONVERSATION.name,
        )
        val forkedId = com.genflowly.models.generateGraphId()
        // Every step is new to the fork, so each gets its own id; a fork of the
        // System default graph replaces it as the customer's default.
        val plan = planAgentCommit(
            customerId, forkedId, null,
            published.snapshot.copy(name = "$sourceName-$version-forked", category = category),
            version = 1,
            isDefault = source[GRAPH_IS_DEFAULT_KEY]?.bool() ?: false,
            validate = false,
        )
        commitAgent(customerId, plan, null, VersionReason.FORKED, details = mapOf("forkedFrom" to graphId, "forkedFromVersion" to "$version"))
        logger.info { "Forked System graph $graphId v$version into $forkedId for customer $customerId" }
        val forked = graphRepository.getCustomerGraph(forkedId)
            ?: throw IllegalStateException("Forked graph $forkedId not readable after creation.")

        // Forking a request-type agent only takes effect through the map:
        // mirror every SYSTEM mapping of the original as a per-customer
        // override pointing at the fork. (The default graph needs no map —
        // its fork wins by being the customer's isDefault graph.)
        if (source[GRAPH_IS_DEFAULT_KEY]?.bool() != true) {
            val mirroredEntries = requestAgentMapRepository.listMapEntries(SYSTEM_SCOPE)
                .filter { it.graphId == graphId }
            mirroredEntries.forEach { entry ->
                requestAgentMapRepository.putMapEntry(
                    entry.copy(scope = customerId, graphId = forkedId, updatedBy = customerId)
                )
                logger.info {
                    "Customer $customerId override: ${entry.requestType} → fork $forkedId of $graphId"
                }
            }
            if (mirroredEntries.isNotEmpty()) bumpRequestAgentsVersion(customerId)
        }
        bumpAgentsVersion(customerId)

        return agentResponseFrom(forked, nodesOf(forked), isSystem = false)
    }

    /**
     * Deletes an agent: the graph and every node it owns. Deleting an owned
     * default graph is allowed — the customer falls back to the System
     * default graph (i.e. this doubles as "reset to default").
     *
     * The graph goes first, in one write with its sync number when a Mac may
     * have the agent, so there is no deleted agent a Mac isn't told of. What
     * is left of one whose deletion stopped goes when it is asked for again.
     * @throws IllegalStateException when not found / not owned (→ 404).
     */
    suspend fun deleteAgent(customerId: String, graphId: String) {
        // Not-owned deliberately reads as not-found (no resource-existence
        // leak) and also shields System-owned graphs from customer deletes.
        val graph = graphRepository.graphHeads(customerId, listOf(graphId)).singleOrNull()
            ?: notFound(AgentMessage.AGENT_GRAPH_NOT_FOUND, "graphId" to graphId)

        val nodeIds = graph[GRAPH_NODE_IDS_KEY]?.l()?.map { it.s() } ?: emptyList()
        val steps = if (buildSync != null || byDeveloperKey()) graphRepository.nodeTypesEverSaved(nodeIds).associateBy { it[NODE_ID_KEY]?.s() } else emptyMap()
        // A step nothing is known of counts as a coding one: a key deletes no agent that may have one, and a Mac may have it.
        val coding = nodeIds.firstOrNull { id -> steps[id]?.get(com.genflowly.DynamoDBConstants.NODE_TYPE_KEY)?.s()?.let(GraphNodeTypes::isCoding) != false }
        if (coding != null && byDeveloperKey()) {
            invalidInput(AgentMessage.AGENT_CODING_STEP_NEEDS_SESSION, "nodeId" to (steps[coding]?.get(NODE_NAME_KEY)?.s() ?: coding))
        }
        val mayBeOnAMac = coding != null || graph.containsKey(SYNC_SEQ_KEY)
        when {
            buildSync == null || !mayBeOnAMac -> graphRepository.deleteCustomerGraph(graphId)
            graph.containsKey(DELETED_AT_KEY) -> numberForSync(customerId, graphId)
            else -> buildSync.allocate(customerId) { seq -> listOf(graphRepository.deleteNumbered(graphId, seq)) }
        }
        nodeIds.forEach { graphRepository.deleteCustomerGraphNode(it) }
        versions?.deleteItem(VersionedType.AGENT, graphId)

        // Drop this customer's request-type overrides that pointed at the
        // deleted graph — resolution reverts to the System mapping.
        val removedOverrides = requestAgentMapRepository.listMapEntries(customerId)
            .filter { it.graphId == graphId }
        removedOverrides.forEach { requestAgentMapRepository.deleteMapEntry(customerId, it.requestType) }
        if (removedOverrides.isNotEmpty()) bumpRequestAgentsVersion(customerId)
        bumpAgentsVersion(customerId)
        // They hold what was asked and answered, so failing to delete them fails the deletion, which is asked for again.
        testRuns?.deleteAll(customerId, graphId)

        logger.info { "Deleted agent $graphId (+${nodeIds.size} node(s)) for customer $customerId" }
    }

    // ─── Agents (hydrated graph + nodes view) ────────────────────────────────

    /**
     * Returns all of the customer's graphs, each with its nodes fully hydrated,
     * then the System agents (see [systemAgents]). There is no limit on how
     * many agents a customer makes, so the list counts what it gathers.
     * @throws ListRefusedException AGENTS_TOO_LARGE past what one answer may take.
     */
    suspend fun getCustomerAgents(customerId: String): GetCustomerAgentsResponse {
        val (usage, system) = coroutineScope {
            val usageRead = async { usageOf(customerId) }
            val systemRead = async { systemAgents() }
            usageRead.await() to systemRead.await()
        }
        return reads.gather(customerId, tooLarge = { ListRefusedException(AgentMessage.AGENTS_TOO_LARGE) }) { gathering ->
            (system.graphs + system.nodeById.values).forEach { gathering.take(HeapWeight.ofRow(it)) }
            agentsOf(customerId, system, usage, gathering)
        }
    }

    private suspend fun agentsOf(
        customerId: String, system: SystemAgents, usage: Map<String, GraphRepository.AgentUsage>, gathering: ConversationReads.Gathering,
    ): GetCustomerAgentsResponse {
        val (graphs, nodeById) = ownRows(customerId, gathering)

        // An agent saved before categories existed takes its category from the
        // request-agent map; every agent saved since carries its own.
        val requestTypeByGraphId =
            if ((graphs + system.graphs).all { it[GRAPH_CATEGORY_KEY] != null }) {
                emptyMap()
            } else {
                (
                    requestAgentMapRepository.listMapEntries(SYSTEM_SCOPE) +
                        requestAgentMapRepository.listMapEntries(customerId)
                    ).associate { it.graphId to it.requestType }
            }

        fun stepConfigs(graphItems: List<Map<String, AttributeValue>>, nodes: Map<String, Map<String, AttributeValue>>) =
            graphItems.flatMap { it[GRAPH_NODE_IDS_KEY]?.l().orEmpty() }
                .mapNotNull { nodes[it.s()]?.get(NODE_CONFIG_KEY)?.s() }
        val counted = { bytes: Long -> gathering.take(bytes); true }
        val names = instructionNames(customerId, stepConfigs(graphs, nodeById), counted)
        val systemNames = instructionNames(SYSTEM_GRAPH_OWNER, stepConfigs(system.graphs, system.nodeById), counted)

        val ownAgents = graphs.map { graphItem ->
            agentResponseFrom(graphItem, nodeById, isSystem = false, requestTypeByGraphId, usage, names)
        }

        // System-owned agents follow the instruction ownership model: they are
        // visible to every customer read-only, and editing one forks it into a
        // customer-owned copy. ALL accessible agents are always listed — the
        // customer picks which one to converse with; the System default is
        // shown even when the customer has a default fork of their own.
        val agents = mutableListOf<AgentResponse>()
        system.graphs.forEach { graphItem ->
            val isDefaultGraph = graphItem[GRAPH_IS_DEFAULT_KEY]?.bool() ?: false
            val response = agentResponseFrom(graphItem, system.nodeById, isSystem = true, requestTypeByGraphId, usage, systemNames)
            if (isDefaultGraph) agents.add(0, response) else agents.add(response)
        }
        // Own agents go after the System default but before the System
        // request agents, keeping the primary chat agent on top.
        val insertAt = if (agents.firstOrNull()?.isDefault == true) 1 else 0
        agents.addAll(insertAt, ownAgents)

        logger.info { "Fetched ${agents.size} agent(s) for customer $customerId" }
        return GetCustomerAgentsResponse(agents = agents)
    }

    /** The customer's own graphs, and their steps by id, a page at a time. A failed read fails the list: none of them would look deleted. */
    private suspend fun ownRows(
        customerId: String, gathering: ConversationReads.Gathering,
    ): Pair<List<Map<String, AttributeValue>>, Map<String, Map<String, AttributeValue>>> {
        suspend fun counted(pages: Flow<List<Map<String, AttributeValue>>>) = buildList {
            pages.collect { page -> page.forEach { row -> gathering.take(HeapWeight.ofRow(row)); add(row) } }
        }
        val graphs = counted(graphRepository.graphPages(customerId))
        return graphs to counted(graphRepository.nodePages(customerId)).associateBy { it[NODE_ID_KEY]?.s() ?: "" }
    }

    /**
     * The System agents with their steps, the same for every customer. A copy
     * is kept while the System agents version stands: every write to a System
     * agent bumps it, on whichever server instance. The index they're read
     * from catches up with a write a moment after the bump, so a copy also
     * expires after [SYSTEM_AGENTS_MAX_AGE_NANOS]. When the version can't be
     * read, or a read fails, nothing is kept.
     */
    private suspend fun systemAgents(): SystemAgents {
        val version = cacheVersionService.systemVersion(CacheVersionRepository.Resource.AGENTS)
        val now = System.nanoTime()
        systemAgentsCopy?.let { copy ->
            if (version != null && copy.version == version && now - copy.readAt < SYSTEM_AGENTS_MAX_AGE_NANOS) return copy
        }
        val read = try {
            coroutineScope {
                val graphs = async { graphRepository.graphPages(SYSTEM_GRAPH_OWNER).toList().flatten() }
                val nodes = async { graphRepository.nodePages(SYSTEM_GRAPH_OWNER).toList().flatten() }
                SystemAgents(version ?: -1, now, graphs.await(), nodes.await().associateBy { it[NODE_ID_KEY]?.s() ?: "" })
            }
        } catch (e: Exception) {
            logger.error(e) { "Could not read the System agents; listing without them" }
            return SystemAgents(-1, now, emptyList(), emptyMap())
        }
        if (version != null) systemAgentsCopy = read
        return read
    }

    /**
     * A single agent, hydrated. Resolves the customer's own graphs and, as a
     * read-only fallback, the System-published default graph.
     * @throws IllegalStateException when not found / not owned (→ 404).
     */
    /**
     * Tool names a step of `ownerId`'s agents may list: the built-ins and the
     * owner's active tools, as the runtime binds them; null when they can't be
     * checked.
     */
    internal suspend fun knownToolNames(ownerId: String): Set<String>? =
        customerToolsRepository?.let { repo ->
            BuiltinTools.names + repo.listCustomerTools(ownerId).filter { it.status == "active" }.flatMap { it.modelFacingNames() }
        }

    /**
     * A stored graph's category before its steps are counted: one from
     * before categories takes it from the request-agent map, else
     * CONVERSATION. [AgentCategory.of] adds CODE.
     */
    private suspend fun categoryOf(graphId: String, graphItem: Map<String, AttributeValue>, ownerId: String): String =
        graphItem[GRAPH_CATEGORY_KEY]?.s()
            ?: (requestAgentMapRepository.listMapEntries(SYSTEM_SCOPE) + requestAgentMapRepository.listMapEntries(ownerId))
                .firstOrNull { it.graphId == graphId }
                ?.let { AgentCategory.categoryForRequestType(it.requestType)?.name }
            ?: AgentCategory.CONVERSATION.name

    /**
     * The category [planAgentCommit] stores for an agent with steps of
     * [nodeTypes]: CODE when one is a Coding agent step, whatever was asked;
     * else [requested], or [current]'s, or CONVERSATION. Asking for CODE
     * without a coding step is refused, except while [current] is a Code
     * agent: there CODE is what the agent carries as its last coding step
     * goes, not a choice, and falls back as if nothing was asked.
     */
    private suspend fun committedCategory(
        graphId: String,
        ownerId: String,
        current: PublishedAgent?,
        requested: String?,
        nodeTypes: Collection<String>,
    ): String {
        val asked = requested?.let { AgentCategory.parse(it.uppercase()) }
        if (AgentCategory.hasCodingStep(nodeTypes)) return AgentCategory.CODE.name
        if (asked == AgentCategory.CODE) {
            val wasCode = current != null && (
                current.row[GRAPH_CATEGORY_KEY]?.s() == AgentCategory.CODE.name ||
                    AgentCategory.hasCodingStep(current.snapshot.nodes.map { it.nodeType })
                )
            requireInput(wasCode, AgentMessage.AGENT_CATEGORY_CODE_NEEDS_CODING_STEP)
        }
        return asked?.takeUnless { it == AgentCategory.CODE }?.name
            ?: current?.row?.let { categoryOf(graphId, it, ownerId) }
                ?.let { AgentCategory.parse(it.uppercase()) }
                ?.takeUnless { it == AgentCategory.CODE }?.name
            ?: AgentCategory.CONVERSATION.name
    }

    /** An agent that runs for a request type reads that request's variables, which no step writes. */
    internal fun readsRequestVariables(category: String?) =
        category != null && category != AgentCategory.CONVERSATION.name && category != AgentCategory.CODE.name

    /** Every issue with a saved agent (none when it is valid), and what each step can read. */
    suspend fun validationOf(customerId: String, graphId: String): AgentValidationResponse {
        val agent = getAgent(customerId, graphId)
        val result = GraphValidationService.check(
            nodeIds          = agent.nodes.map { it.nodeId },
            nodeTypeById     = agent.nodes.associate { it.nodeId to it.nodeType },
            entryPoint       = agent.entryPoint,
            edgesJson        = agent.edges,
            maxIterations    = agent.maxIterations,
            name             = agent.name,
            isDefault        = null,
            isOnlyGraph      = false,
            nodePatchConfigs = emptyMap(),
            nodeConfigs      = agent.nodes.associate { it.nodeId to it.config },
            requestVariables = readsRequestVariables(agent.category),
            toolNames        = knownToolNames(if (agent.isSystem) SYSTEM_GRAPH_OWNER else customerId),
            nodeNames        = agent.nodes.associate { it.nodeId to it.name },
        )
        return AgentValidationResponse(result.issues.isEmpty(), result.issues, result.readableKeys, result.warnings)
    }

    /** The same check for an agent the editor holds, saved or not, so its steps can offer earlier values before a save. Writes nothing. */
    suspend fun validationOfDraft(customerId: String, graph: EditorGraph): AgentValidationResponse {
        val category = AgentCategory.of(
            graph.nodes.map { it.nodeType },
            graph.category?.let { c -> AgentCategory.entries.firstOrNull { it.name == c.uppercase() }?.name }
                ?: AgentCategory.CONVERSATION.name,
        )
        val result = GraphValidationService.check(
            nodeIds          = graph.nodes.map { it.nodeId },
            nodeTypeById     = graph.nodes.associate { it.nodeId to it.nodeType },
            entryPoint       = graph.entryPoint,
            edgesJson        = graph.edges,
            maxIterations    = graph.maxIterations,
            name             = graph.name,
            isDefault        = null,
            isOnlyGraph      = false,
            nodePatchConfigs = emptyMap(),
            nodeConfigs      = graph.nodes.associate { it.nodeId to it.config },
            requestVariables = readsRequestVariables(category),
            toolNames        = knownToolNames(customerId),
            nodeNames        = graph.nodes.associate { it.nodeId to it.name },
        )
        return AgentValidationResponse(result.issues.isEmpty(), result.issues, result.readableKeys, result.warnings)
    }

    /** The stored type of each of these nodes the customer, or else System, owns. */
    suspend fun storedNodeTypes(customerId: String, nodeIds: Collection<String>): Map<String, String> =
        graphRepository.nodeTypes(nodeIds).filter { it[CUSTOMER_ID_KEY]?.s().let { owner -> owner == customerId || owner == SYSTEM_GRAPH_OWNER } }
            .mapNotNull { node -> node[NODE_ID_KEY]?.s()?.let { id -> node[NODE_TYPE_KEY]?.s()?.let { id to it } } }.toMap()

    /** Marks a System agent as the template seeded from [file], which agent lists badge, and tells clients. */
    suspend fun markTemplate(graphId: String, file: String) {
        graphRepository.setGraphTemplate(graphId, file)
        bumpAgentsVersion(SYSTEM_GRAPH_OWNER)
    }

    suspend fun getAgent(customerId: String, graphId: String): AgentResponse {
        val item = graphRepository.getCustomerGraph(graphId)
            ?: notFound(AgentMessage.AGENT_GRAPH_NOT_FOUND, "graphId" to graphId)
        val owner = item["customerId"]?.s()
        val isSystem = owner == SYSTEM_GRAPH_OWNER
        if (!isSystem && owner != customerId) {
            notFound(AgentMessage.AGENT_GRAPH_NOT_FOUND, "graphId" to graphId)
        }
        val nodeById = nodesOf(item)
        // Same map getCustomerAgents builds, so requestType/category fallback
        // behave identically whether an agent is listed or fetched directly.
        val requestTypeByGraphId = (
            requestAgentMapRepository.listMapEntries(SYSTEM_SCOPE) +
                requestAgentMapRepository.listMapEntries(customerId)
            ).associate { it.graphId to it.requestType }
        return agentResponseFrom(item, nodeById, isSystem = isSystem, requestTypeByGraphId, usageOf(customerId, graphId))
    }

    // ─── Create Agent (multi-node graph from the visual editor) ───────────────

    /**
     * Creates a multi-node agent graph authored in the visual editor. Node
     * references in entryPoint/edges/layout use client tempIds, which are
     * replaced with generated nodeIds before validation.
     *
     * @throws IllegalArgumentException on structural validation failure → HTTP 400.
     */
    suspend fun createGraphAgent(
        ownerId: String,
        req: CreateGraphAgentRequest,
        isSystem: Boolean = false,
        /** Why its first version was made: created in the editor, imported, published by an admin. */
        reason: VersionReason = VersionReason.CREATED,
        /** The Mac's own id of an agent it made, stored with the agent, so a later push finds it. */
        syncClientId: String? = null,
    ): AgentResponse {
        requireInput(req.name.isNotBlank(), AgentMessage.AGENT_NAME_BLANK)
        requireInput(req.nodes.isNotEmpty(), AgentMessage.AGENT_NODES_EMPTY)
        validateTempIds(req.nodes)

        val graphId = com.genflowly.models.generateGraphId()
        val plan = planAgentCommit(ownerId, graphId, null, snapshotOf(req), version = 1, isDefault = req.isDefault, syncClientId = syncClientId)
        commitAgent(ownerId, plan, null, reason)
        logger.info { "Created graph agent $graphId ('${req.name}', ${req.nodes.size} node(s)) for $ownerId" }
        return committedAgent(ownerId, graphId, isSystem)
    }

    // ─── Update Agent (graph + nodes, with structural validation) ─────────────

    /**
     * Atomically edit an agent's graph-level fields and/or per-node configs.
     *
     * Applies a partial (PATCH-style) update:
     *  - Graph fields absent from [req] keep their current DDB values.
     *  - Only nodes listed in [req.nodes] are updated; others are untouched.
     *
     * All structural invariants (entryPoint, edge references, reachability,
     * cycle safety, valid JSON configs, etc.) are validated BEFORE any write.
     *
     * @throws IllegalArgumentException on structural validation failure → mapped to HTTP 400.
     * @throws IllegalStateException    if the graph is not found or not owned → mapped to HTTP 404.
     * @throws SystemAgentEditForbiddenException when a non-admin targets a System agent → HTTP 403.
     */
    suspend fun updateAgent(
        customerId: String,
        graphId: String,
        req: UpdateAgentRequest,
        /**
         * True when the caller is the System operator: server-side seeding,
         * or an admin the caller's route authorized. For everyone else
         * System agents are strictly read-only.
         */
        isAdmin: Boolean = false,
    ): AgentResponse = updateAgent(customerId, graphId, req) { isAdmin }

    /**
     * [updateAgent], asking [mayEditSystemAgent] only when [graphId] is a
     * System agent: true edits it in place as the System operator.
     */
    suspend fun updateAgent(
        customerId: String,
        graphId: String,
        req: UpdateAgentRequest,
        mayEditSystemAgent: suspend () -> Boolean,
    ): AgentResponse {
        val currentGraph = graphRepository.getCustomerGraph(graphId)
        val owner = currentGraph?.get("customerId")?.s()
        if (currentGraph == null || (owner != customerId && owner != SYSTEM_GRAPH_OWNER)) {
            notFound(AgentMessage.AGENT_GRAPH_NOT_FOUND, "graphId" to graphId)
        }

        // System agents are read-only for customers; deriving an editable copy
        // happens only through the explicit [forkAgent] flow.
        if (owner == SYSTEM_GRAPH_OWNER) {
            if (!mayEditSystemAgent()) throw SystemAgentEditForbiddenException(graphId)
            // isDefault is left untouched (null): the System default graph
            // must stay default, and request-type agents must stay non-default.
            return applyAgentUpdate(currentGraph, SYSTEM_GRAPH_OWNER, graphId, req.copy(isDefault = null), isSystem = true, authorId = customerId)
        }

        return applyAgentUpdate(currentGraph, customerId, graphId, req, isSystem = false, authorId = customerId)
    }

    /**
     * Core agent-update logic shared by customer edits and admin edits of the
     * System default graph. Ownership must already be established by callers.
     */
    private suspend fun applyAgentUpdate(
        currentGraph: Map<String, AttributeValue>,
        ownerId: String,
        graphId: String,
        req: UpdateAgentRequest,
        isSystem: Boolean,
        authorId: String,
    ): AgentResponse {
        val published = publishedAgent(graphId) ?: notFound(AgentMessage.AGENT_GRAPH_NOT_FOUND, "graphId" to graphId)
        val current = published.snapshot
        val currentIds = current.nodes.map { it.nodeId }.toSet()

        // ── Structural changes: removals and additions ────────────────────────
        val removeSet = (req.removeNodeIds ?: emptyList()).toSet()
        removeSet.forEach { rid ->
            requireInput(rid in currentIds, AgentMessage.AGENT_REMOVE_NODE_NOT_IN_GRAPH, "nodeId" to rid, "graphId" to graphId)
        }
        val addNodes = req.addNodes ?: emptyList()
        validateTempIds(addNodes)
        addNodes.forEach { n ->
            requireInput(n.tempId !in currentIds, AgentMessage.AGENT_ADD_NODE_TEMP_ID_TAKEN, "tempId" to n.tempId)
        }
        val patches = req.nodes.orEmpty().associateBy { it.nodeId }
        patches.keys.forEach { id ->
            requireInput(id !in removeSet, AgentMessage.AGENT_NODE_REMOVED_AND_PATCHED, "nodeId" to id)
            requireInput(id in currentIds, AgentMessage.AGENT_NODE_NOT_IN_GRAPH, "nodeId" to id, "graphId" to graphId)
        }

        // ── The agent as the update leaves it ─────────────────────────────────
        val nodes = current.nodes.filter { it.nodeId !in removeSet }.map { node ->
            patches[node.nodeId]?.let { patch -> node.copy(name = patch.name ?: node.name, config = patch.config ?: node.config) } ?: node
        } + addNodes.map { EditorGraphNode(it.tempId, it.nodeType, it.name, it.config) }
        val snapshot = current.copy(
            name = req.name ?: current.name,
            maxIterations = req.maxIterations ?: current.maxIterations,
            entryPoint = req.entryPoint ?: current.entryPoint,
            edges = req.edges ?: current.edges,
            layout = req.layout ?: current.layout,
            category = req.category ?: current.category,
            inputName = if (req.inputName != null) AgentInputName.normalize(req.inputName) else current.inputName,
            nodes = nodes,
        )
        val isDefault = req.isDefault ?: currentGraph[GRAPH_IS_DEFAULT_KEY]?.bool() ?: false
        val plan = planAgentCommit(
            ownerId, graphId, published, snapshot, published.version + 1, isDefault,
            isDefaultChanged = req.isDefault != null, isSystem = isSystem,
        )
        commitAgent(authorId, plan, published, if (isSystem) VersionReason.ADMIN else VersionReason.COMMITTED)
        logger.info { "Updated agent $graphId for $ownerId (${addNodes.size} added, ${removeSet.size} removed node(s))" }
        return committedAgent(ownerId, graphId, isSystem)
    }

    // ─── Versions: every write to an agent commits one ─────────────────────────

    /** An agent as published: its live row, its steps' rows and its snapshot. */
    class PublishedAgent(
        val row: Map<String, AttributeValue>,
        val nodeRows: Map<String, Map<String, AttributeValue>>,
        val snapshot: EditorGraph,
    ) {
        val ownerId: String get() = row[CUSTOMER_ID_KEY]?.s() ?: ""
        val version: Int get() = row[LATEST_VERSION_KEY]?.n()?.toInt() ?: 1
        val updatedAt: String? get() = row["updatedAt"]?.s() ?: row["createdAt"]?.s()
        /** When it was last edited, as the Build sync shows it. */
        val syncUpdatedAt: String? get() = row[SYNC_UPDATED_AT_KEY]?.s() ?: updatedAt
    }

    /** An agent version ready to commit: the writes that publish it, and it as stored. */
    class AgentCommit(
        val graphId: String,
        val ownerId: String,
        val version: Int,
        val items: List<TransactWriteItem>,
        val snapshot: EditorGraph,
    )

    /** [graphId] as published, any owner; null when it doesn't exist. */
    suspend fun publishedAgent(graphId: String): PublishedAgent? {
        val row = graphRepository.getCustomerGraph(graphId) ?: return null
        val owner = row[CUSTOMER_ID_KEY]?.s() ?: return null
        val ids = row[GRAPH_NODE_IDS_KEY]?.l()?.map { it.s() }.orEmpty()
        val byId = graphRepository.getCustomerGraphNodes(ids).associateBy { it[NODE_ID_KEY]?.s() ?: "" }
        val nodeRows = ids.mapNotNull { id -> byId[id]?.let { id to it } }.toMap()
        val snapshot = EditorGraph(
            name = row[GRAPH_NAME_KEY]?.s() ?: "",
            category = row[GRAPH_CATEGORY_KEY]?.s(),
            maxIterations = row[GRAPH_MAX_ITERATIONS_KEY]?.n()?.toInt() ?: 10,
            inputName = row[GRAPH_INPUT_NAME_KEY]?.s(),
            entryPoint = row[GRAPH_ENTRY_POINT_KEY]?.s() ?: "",
            edges = row[GRAPH_EDGES_KEY]?.s() ?: "{}",
            nodes = nodeRows.values.map { node ->
                EditorGraphNode(
                    nodeId = node[NODE_ID_KEY]?.s() ?: "",
                    nodeType = node[NODE_TYPE_KEY]?.s() ?: "",
                    name = node[NODE_NAME_KEY]?.s() ?: "",
                    config = node[NODE_CONFIG_KEY]?.s() ?: "{}",
                )
            },
            layout = row[GRAPH_LAYOUT_KEY]?.s(),
        )
        return PublishedAgent(row, nodeRows, snapshot)
    }

    /**
     * Checks [snapshot] and plans committing it as [version] of [graphId]
     * over [current] (null for a new agent). A step [current] has, of the
     * same type, keeps its id; every other step is new and gets one
     * ([fixedIds] names it, else a fresh one), and the edges, the layout and
     * the steps that list steps follow. [validate] false copies an agent as
     * it is (a fork), as before versions. The Build sync shows it with
     * [syncUpdatedAt], when given, else with the time of the commit.
     */
    suspend fun planAgentCommit(
        ownerId: String,
        graphId: String,
        current: PublishedAgent?,
        snapshot: EditorGraph,
        version: Int,
        isDefault: Boolean,
        isDefaultChanged: Boolean = false,
        isSystem: Boolean = ownerId == SYSTEM_GRAPH_OWNER,
        validate: Boolean = true,
        fixedIds: Map<String, String> = emptyMap(),
        syncClientId: String? = null,
        syncUpdatedAt: String? = null,
    ): AgentCommit {
        requireInput(snapshot.name.isNotBlank(), AgentMessage.AGENT_NAME_BLANK)
        requireInput(snapshot.nodes.isNotEmpty(), AgentMessage.AGENT_NODES_EMPTY)
        val currentById = current?.snapshot?.nodes?.associateBy { it.nodeId }.orEmpty()
        val added = snapshot.nodes.filter { node -> currentById[node.nodeId]?.nodeType != node.nodeType }
        validateTempIds(added.map { NewAgentNode(tempId = it.nodeId, nodeType = it.nodeType, name = it.name, config = it.config) })
        val seen = mutableSetOf<String>()
        snapshot.nodes.forEach { node ->
            requireInput(seen.add(node.nodeId), AgentMessage.AGENT_TEMP_ID_DUPLICATE, "tempId" to node.nodeId)
            requireInput(node.name.isNotBlank(), AgentMessage.AGENT_NODE_NAME_MISSING, "tempId" to node.nodeId)
        }
        val idMap = added.associate { it.nodeId to (fixedIds[it.nodeId] ?: com.genflowly.models.generateNodeId()) }
        fun idOf(id: String) = idMap[id] ?: id

        val nodeIds = snapshot.nodes.map { idOf(it.nodeId) }
        val edges = AgentNodeIdRemap.edges(snapshot.edges, idMap)
        val layout = snapshot.layout?.let { AgentNodeIdRemap.layout(it, idMap) }
        val entryPoint = idOf(snapshot.entryPoint)
        val typeById = snapshot.nodes.associate { idOf(it.nodeId) to it.nodeType }
        val nameById = snapshot.nodes.associate { idOf(it.nodeId) to it.name }
        val configById = snapshot.nodes.associate { idOf(it.nodeId) to AgentNodeIdRemap.config(it.nodeType, it.config, idMap) }
        val category = committedCategory(graphId, ownerId, current, snapshot.category, typeById.values)
        val changed = nodeIds.filter { id ->
            val before = currentById[id]
            id in idMap.values || before == null || before.config != configById[id] || before.name != nameById[id]
        }.toSet()

        if (byDeveloperKey()) {
            val coding = nodeIds.firstOrNull { GraphNodeTypes.isCoding(typeById[it]) }?.let { nameById[it] ?: it }
                ?: currentById.values.firstOrNull { GraphNodeTypes.isCoding(it.nodeType) }?.name
            coding?.let { invalidInput(AgentMessage.AGENT_CODING_STEP_NEEDS_SESSION, "nodeId" to it) }
        }

        if (validate) {
            val isOnlyGraph = isDefaultChanged && (isSystem || hasOneGraph(ownerId))
            GraphValidationService.validateAgentUpdate(
                nodeIds          = nodeIds,
                nodeTypeById     = typeById,
                entryPoint       = entryPoint,
                edgesJson        = edges,
                maxIterations    = snapshot.maxIterations,
                name             = snapshot.name,
                isDefault        = if (isDefaultChanged) isDefault else null,
                isOnlyGraph      = isOnlyGraph,
                nodePatchConfigs = configById.filterKeys { it in changed },
                nodeConfigs      = configById,
                requestVariables = readsRequestVariables(category),
                toolNames        = knownToolNames(ownerId),
                nodeNames        = nameById,
                storedConfigs    = currentById.mapValues { it.value.config },
            )
            changed.forEach { id ->
                validateInstructionRef(ownerId, id, configById.getValue(id), typeById[id], readsRequestVariables(category), currentById[id]?.config)
                validateHelperRefs(ownerId, id, configById.getValue(id))
            }
        }

        val now = Instant.now().toString()
        val inputName = AgentInputName.normalize(snapshot.inputName)
        val stored = snapshot.nodes.map { node ->
            val id = idOf(node.nodeId)
            EditorGraphNode(id, node.nodeType, node.name, storedConfig(node.nodeType, configById.getValue(id)))
        }
        val items = stored.filter { it.nodeId in changed }.map { node ->
            AgentRows.nodeRowPut(
                ownerId, node.nodeId, node.nodeType, node.name, node.config, version,
                createdAt = current?.nodeRows?.get(node.nodeId)?.get("createdAt")?.s()
                    ?: if (current?.nodeRows?.containsKey(node.nodeId) == true) now else null,
                now = now,
            )
        } + (currentById.keys - nodeIds.toSet()).map { AgentRows.nodeRowRemove(ownerId, it, now) } +
            AgentRows.graphRowPut(
                current?.row, graphId, ownerId, snapshot.name, isDefault, nodeIds, edges, entryPoint,
                snapshot.maxIterations, layout, category, inputName, version, now, syncClientId, syncUpdatedAt,
            )
        return AgentCommit(
            graphId, ownerId, version, items,
            EditorGraph(snapshot.name, category, snapshot.maxIterations, inputName, entryPoint, edges, stored, layout),
        )
    }

    /**
     * Commits [plan], recording [current] (the agent as it was) first if the
     * versioning system hasn't yet. With [refusedIsConflict] false, a refused
     * commit (the agent changed, or a new one's id is taken) returns false
     * instead of answering 409.
     */
    suspend fun commitAgent(
        authorId: String,
        plan: AgentCommit,
        current: PublishedAgent?,
        reason: VersionReason,
        message: String? = null,
        details: Map<String, String> = emptyMap(),
        extra: List<TransactWriteItem> = emptyList(),
        refusedIsConflict: Boolean = true,
    ): Boolean {
        val store = versions ?: error("Agent versions are not configured")
        val row = VersionRow(
            version = plan.version,
            ownerId = plan.ownerId,
            authorId = authorId,
            createdAt = Instant.now().toString(),
            reason = reason.name,
            message = message,
            details = details,
            snapshot = snapshotJson.encodeToString(EditorGraph.serializer(), plan.snapshot),
        )
        val committed = store.commitVersion(VersionedType.AGENT, plan.graphId, row, plan.items, extra, current?.let(::baselineOf))
        if (!committed) {
            if (!refusedIsConflict) return false
            val now = graphRepository.getCustomerGraph(plan.graphId)?.get(LATEST_VERSION_KEY)?.n()?.toInt()
            conflict(VersionMessage.VERSION_CHANGED_SINCE_DRAFT, "base" to (current?.version ?: 0), "current" to (now ?: plan.version))
        }
        agentCommitted(plan.ownerId)
        // One that was a Code agent is numbered too: a Mac that has it lets go of it.
        val mayBeOnAMac = plan.snapshot.category == AgentCategory.CODE.name || current?.row?.containsKey(SYNC_SEQ_KEY) == true
        if (mayBeOnAMac && plan.ownerId != SYSTEM_GRAPH_OWNER) numberForSync(plan.ownerId, plan.graphId)
        return true
    }

    /** Numbers a Code agent's live row for the Build sync, so the Mac's next pull carries it. The commit stands, whatever becomes of it. */
    private suspend fun numberForSync(ownerId: String, graphId: String) {
        val sequence = buildSync ?: return
        sequence.numberStored("agent") { sequence.allocate(ownerId) { seq -> listOf(graphRepository.syncStamp(graphId, seq)) } }
    }

    /** After a commit to one of [ownerId]'s agents: the client caches that list agents follow it. */
    suspend fun agentCommitted(ownerId: String) {
        bumpAgentsVersion(ownerId)
        // A System agent's name shows up as platformAgentName in
        // /request-agents — a System-side edit must invalidate that cache too.
        if (ownerId == SYSTEM_GRAPH_OWNER) bumpRequestAgentsVersion(SYSTEM_GRAPH_OWNER)
    }

    /** [published] as the version it was before the versioning system kept it. */
    fun baselineOf(published: PublishedAgent) = VersionRow(
        version = published.version,
        ownerId = published.ownerId,
        authorId = published.ownerId,
        createdAt = published.updatedAt ?: Instant.now().toString(),
        reason = VersionReason.BASELINE.name,
        snapshot = snapshotJson.encodeToString(EditorGraph.serializer(), published.snapshot),
    )

    private fun snapshotOf(req: CreateGraphAgentRequest) = EditorGraph(
        name = req.name,
        category = (req.category?.let { AgentCategory.parse(it) } ?: AgentCategory.CONVERSATION).name,
        maxIterations = req.maxIterations,
        inputName = req.inputName,
        entryPoint = req.entryPoint,
        edges = req.edges,
        nodes = req.nodes.map { EditorGraphNode(it.tempId, it.nodeType, it.name, it.config) },
        layout = req.layout,
    )

    private suspend fun hasOneGraph(ownerId: String): Boolean =
        graphRepository.graphPages(ownerId, GRAPH_ID_KEY).transform { page -> page.forEach { emit(it) } }.take(2).count() == 1

    /** The agent a commit just wrote, as the API answers it. */
    private suspend fun committedAgent(ownerId: String, graphId: String, isSystem: Boolean): AgentResponse {
        val item = graphRepository.getCustomerGraph(graphId)
            ?: throw IllegalStateException("Graph $graphId not readable after its commit.")
        val nodeById = nodesOf(item)
        return agentResponseFrom(item, nodeById, isSystem = isSystem, usage = usageOf(ownerId, graphId))
    }

    // ─── Helpers ──────────────────────────────────────────────────────────────

    /** [graph]'s steps by id, read by key. */
    private suspend fun nodesOf(graph: Map<String, AttributeValue>): Map<String, Map<String, AttributeValue>> =
        graphRepository.getCustomerGraphNodes(graph[GRAPH_NODE_IDS_KEY]?.l()?.map { it.s() }.orEmpty())
            .associateBy { it[NODE_ID_KEY]?.s() ?: "" }

    private val tempIdPattern = Regex("^[A-Za-z0-9_-]+$")

    private fun validateTempIds(nodes: List<NewAgentNode>) {
        val seen = mutableSetOf<String>()
        nodes.forEach { n ->
            requireInput(tempIdPattern.matches(n.tempId), AgentMessage.AGENT_TEMP_ID_INVALID, "tempId" to n.tempId)
            requireInput(n.tempId != "__end__", AgentMessage.AGENT_TEMP_ID_RESERVED)
            requireInput(seen.add(n.tempId), AgentMessage.AGENT_TEMP_ID_DUPLICATE, "tempId" to n.tempId)
            requireInput(n.nodeType.isNotBlank(), AgentMessage.AGENT_NODE_TYPE_MISSING, "tempId" to n.tempId)
            GraphNodeTypes.requireAllowed(n.nodeType, AgentMessage.AGENT_NODE_TYPE_UNKNOWN, "node" to n.tempId)
            requireInput(n.name.isNotBlank(), AgentMessage.AGENT_NODE_NAME_MISSING, "tempId" to n.tempId)
        }
    }

    /** An LLM step may list only helpers its owner can use: its own or a built-in. */
    private suspend fun validateHelperRefs(ownerId: String, nodeId: String, config: String) {
        val service = helperService ?: return
        HelperService.helperIdsOf(config).forEach { helperId ->
            requireInput(service.isUsableBy(ownerId, helperId), AgentMessage.AGENT_NODE_HELPER_UNKNOWN, "nodeId" to nodeId, "helperId" to helperId)
        }
    }

    /**
     * Helpers never call helpers, so a helper profile's own `subagents` list
     * in a Tools step's config is dropped before the config is stored.
     */
    private fun storedConfig(nodeType: String, config: String): String {
        if (nodeType != TOOL_EXECUTOR_NODE_TYPE) return config
        val obj = runCatching { nodeConfigJson.parseToJsonElement(config) as? JsonObject }.getOrNull() ?: return config
        val helpers = obj["subagents"] as? JsonArray ?: return config
        if (helpers.none { (it as? JsonObject)?.containsKey("subagents") == true }) return config
        val cleaned = JsonArray(helpers.map { h -> (h as? JsonObject)?.let { JsonObject(it - "subagents") } ?: h })
        return JsonObject(obj + ("subagents" to cleaned)).toString()
    }

    /**
     * Validates the instruction reference in a node config, when present.
     * A request agent's GENERATION node ([instructionRequired]) must have a
     * fully valid [GenerationNodeConfig] with a resolvable instruction, which
     * is what resolves the action; a conversation agent's step may have none,
     * like every other node type, but one it names must resolve, and one it
     * names anew ([storedConfig] named another, or another version) must be
     * one [ownerId] may read ([requireInstructionReadable]).
     */
    private suspend fun validateInstructionRef(
        ownerId: String,
        nodeId: String,
        configJson: String,
        nodeType: String?,
        instructionRequired: Boolean,
        storedConfig: String?,
    ) {
        val stored = storedConfig?.let(::instructionRefOf)
        if (nodeType == GENERATION_NODE_TYPE && (instructionRequired || namesInstruction(configJson))) {
            val config = try {
                nodeConfigJson.decodeFromString(GenerationNodeConfig.serializer(), configJson)
            } catch (e: Exception) {
                throw InvalidInputException(AgentMessage.AGENT_NODE_GENERATION_CONFIG_INVALID, mapOf("nodeId" to nodeId), e)
            }
            requireInstructionReadable(ownerId, nodeId, InstructionRef(config.instructionId, config.instructionVersion), stored)
            return
        }
        val named = instructionRefOf(configJson) ?: return // JSON validity is enforced by GraphValidationService
        requireInstructionReadable(ownerId, nodeId, named, stored)
    }

    /** Whether a step's config names an instruction; one that isn't a JSON object counts, so the strict check reports it. */
    private fun namesInstruction(configJson: String): Boolean {
        val obj = runCatching { jsonParser.parseToJsonElement(configJson).jsonObject }.getOrNull() ?: return true
        return obj["instruction_id"].let { it != null && it !is JsonNull }
    }

    /**
     * The instruction a step names must exist, and a customer's agent may
     * name only an instruction its owner can read: their own, a System one,
     * or one shared with them ([ReadableInstructions]). One they can't read
     * answers as one that doesn't exist, so a step can't probe for ids. The
     * instruction and version the step already had ([stored], such as a forked
     * System agent's) and the System agents' own steps, which only admins
     * edit, need to exist only; another version of it is asked for anew.
     */
    private suspend fun requireInstructionReadable(ownerId: String, nodeId: String, named: InstructionRef, stored: InstructionRef?) {
        val instructionId = named.id
        val instruction =
            if (named == stored || ownerId == SYSTEM_GRAPH_OWNER) instructionRepository.head(instructionId) else readable.head(ownerId, instructionId)
        val version = named.version ?: instruction?.version
            ?: invalidInput(AgentMessage.AGENT_NODE_INSTRUCTION_NOT_FOUND, "nodeId" to nodeId, "instructionId" to instructionId)
        requireInput(
            instruction != null && instructionRepository.getInstruction(instructionId, version) != null,
            AgentMessage.AGENT_NODE_INSTRUCTION_VERSION_NOT_FOUND,
            "nodeId" to nodeId, "instructionId" to instructionId, "version" to version
        )
    }

    /** The instruction a step's config names: its id, and its pinned version (null = the latest). */
    private data class InstructionRef(val id: String, val version: Int?)

    private fun instructionRefOf(configJson: String): InstructionRef? = try {
        val obj = jsonParser.parseToJsonElement(configJson).jsonObject
        (obj["instruction_id"] as? JsonPrimitive)?.contentOrNull?.let { id ->
            InstructionRef(id, (obj["instruction_version"] as? JsonPrimitive)?.intOrNull)
        }
    } catch (e: Exception) {
        null
    }

    /**
     * The names of the instructions that [configs], steps of [ownerId]'s agents, name, each read once and
     * without its text; none for one [ownerId] may not read, such as one no longer shared with them. A
     * name can be as long as a text, and every step that names the instruction shows it: [room] counts it,
     * and the names it has no room for are left out.
     */
    private suspend fun instructionNames(ownerId: String, configs: List<String>, room: (Long) -> Boolean): Map<InstructionRef, String?> {
        val steps = configs.mapNotNull(::instructionRefOf).groupingBy { it }.eachCount()
        val names = HashMap<InstructionRef, String?>()
        for (refs in steps.keys.chunked(PARALLEL_READS)) {
            for ((ref, name) in refs.mapConcurrently(PARALLEL_READS) { it to nameOf(ownerId, it) }) {
                if (name != null && !room(HeapWeight.ofText(name, parsed = false, copies = steps.getValue(ref)))) return names
                names[ref] = name
            }
        }
        return names
    }

    private suspend fun nameOf(ownerId: String, ref: InstructionRef): String? = try {
        readable.name(ownerId, ref.id, ref.version)
    } catch (e: SdkException) {
        null
    }

    /** The customer's use of their agents, by graphId. Display only: a failed read shows none. */
    private suspend fun usageOf(customerId: String): Map<String, GraphRepository.AgentUsage> =
        runCatching { graphRepository.agentUsage(customerId) }
            .onFailure { logger.warn { "Could not read agent usage of $customerId: ${it.message}" } }
            .getOrDefault(emptyMap())

    private suspend fun usageOf(customerId: String, graphId: String): Map<String, GraphRepository.AgentUsage> =
        runCatching { graphRepository.agentUsage(customerId, graphId) }
            .onFailure { logger.warn { "Could not read the usage of agent $graphId: ${it.message}" } }
            .getOrNull()?.let { mapOf(graphId to it) } ?: emptyMap()

    /** Builds a hydrated [AgentResponse] from a live graph item + the owner's nodes. */
    private suspend fun agentResponseFrom(
        graphItem: Map<String, AttributeValue>,
        nodeById: Map<String, Map<String, AttributeValue>>,
        isSystem: Boolean,
        requestTypeByGraphId: Map<String, String> = emptyMap(),
        /** The requesting customer's usage, by graphId. */
        usage: Map<String, GraphRepository.AgentUsage> = emptyMap(),
        /** Instruction names already read (see [instructionNames]); null reads this agent's own. */
        names: Map<InstructionRef, String?>? = null,
    ): AgentResponse {
        val nodeIds = graphItem[GRAPH_NODE_IDS_KEY]?.l()?.map { it.s() } ?: emptyList()
        val instructionNamesByRef = names ?: run {
            var left = ONE_AGENT_NAMES_BYTES
            val ownerId = graphItem["customerId"]?.s().orEmpty()
            instructionNames(ownerId, nodeIds.mapNotNull { nodeById[it]?.get(NODE_CONFIG_KEY)?.s() }) { bytes -> left -= bytes; left >= 0 }
        }
        val hydratedNodes = nodeIds.mapNotNull { nid ->
            nodeById[nid]?.let { nodeItem ->
                val config = nodeItem[NODE_CONFIG_KEY]?.s() ?: "{}"
                AgentNodeResponse(
                    nodeId = nodeItem[NODE_ID_KEY]?.s() ?: nid,
                    nodeType = nodeItem[NODE_TYPE_KEY]?.s() ?: "",
                    name = nodeItem[NODE_NAME_KEY]?.s() ?: "",
                    config = config,
                    instructionName = instructionRefOf(config)?.let { instructionNamesByRef[it] },
                )
            }
        }
        val graphId = graphItem[GRAPH_ID_KEY]?.s() ?: ""
        // Graphs created before categories carry no attribute: derive from the
        // request-agent map when referenced (so a memory/title agent never
        // defaults into the conversation picker), else CONVERSATION. The
        // steps are already read, so CODE costs no extra read.
        val category = AgentCategory.of(
            hydratedNodes.map { it.nodeType },
            graphItem[GRAPH_CATEGORY_KEY]?.s()
                ?: requestTypeByGraphId[graphId]?.let { AgentCategory.categoryForRequestType(it)?.name }
                ?: AgentCategory.CONVERSATION.name,
        )
        return AgentResponse(
            graphId = graphId,
            name = graphItem[GRAPH_NAME_KEY]?.s() ?: "",
            isDefault = graphItem[GRAPH_IS_DEFAULT_KEY]?.bool() ?: false,
            entryPoint = graphItem[GRAPH_ENTRY_POINT_KEY]?.s() ?: "",
            maxIterations = graphItem[GRAPH_MAX_ITERATIONS_KEY]?.n()?.toInt() ?: 10,
            edges = graphItem[GRAPH_EDGES_KEY]?.s() ?: "{}",
            layout = graphItem[GRAPH_LAYOUT_KEY]?.s(),
            inputName = graphItem[GRAPH_INPUT_NAME_KEY]?.s(),
            isSystem = isSystem,
            requestType = requestTypeByGraphId[graphId],
            category = category,
            nodes = hydratedNodes,
            createdAt = graphItem["createdAt"]?.s(),
            updatedAt = graphItem["updatedAt"]?.s(),
            version = graphItem[LATEST_VERSION_KEY]?.n()?.toInt() ?: 1,
            usageCount = usage[graphId]?.count ?: 0,
            lastUsedAt = usage[graphId]?.lastUsedAt,
            isTemplate = isSystem && graphItem[GRAPH_TEMPLATE_KEY] != null,
        )
    }

    private val jsonParser = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }
}
