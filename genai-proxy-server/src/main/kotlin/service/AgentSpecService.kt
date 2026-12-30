package com.genflowly.service

import com.genflowly.models.VersionReason
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.APPROVAL_NODE_TYPE
import com.genflowly.FOR_EACH_NODE_TYPE
import com.genflowly.GENERATION_NODE_TYPE
import com.genflowly.LOOP_NODE_TYPE
import com.genflowly.PARALLEL_NODE_TYPE
import com.genflowly.TOOL_EXECUTOR_NODE_TYPE
import com.genflowly.config.ConversationReads
import com.genflowly.messages.ALL_SERVER_MESSAGES
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.AgentSpecMessage
import com.genflowly.messages.ConflictException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ListRefusedException
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.params
import com.genflowly.models.AgentCategory
import com.genflowly.models.AgentInputName
import com.genflowly.models.GenerationNodeConfig
import com.genflowly.models.GraphNodeTypes
import com.genflowly.models.api.AgentValidationResponse
import com.genflowly.models.api.AgentNodeResponse
import com.genflowly.models.api.AgentResponse
import com.genflowly.models.api.AgentSpecCheckResponse
import com.genflowly.models.api.EditorGraph
import com.genflowly.models.api.EditorGraphNode
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.Helper
import com.genflowly.models.api.ImportAgentResponse
import com.genflowly.models.api.NewAgentNode
import com.genflowly.models.api.ReadableKey
import com.genflowly.models.api.UpsertHelperRequest
import com.genflowly.models.api.ValidationIssue
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.isFailedDatabaseCall
import com.genflowly.repository.isTooLargeForDynamoDb
import com.genflowly.utils.HeapWeight
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/** The spec has issues; nothing was written. */
class AgentSpecInvalidException(val issues: List<ValidationIssue>) :
    IllegalArgumentException(issues.firstOrNull()?.message ?: "The spec isn't valid.")

/**
 * Agents as portable specs, YAML or JSON (specVersion 1):
 *
 * - `name`, `category`, `maxRounds`, and `inputName`: the agent's name for
 *   the person's message, which steps still read as `{original_query}`.
 * - `steps`: `{id, type, name, config}`. A For each or Loop step holds its
 *   steps under `steps`, a Parallel step its branches under
 *   `branches: [{steps}]`, with the rest of their config beside them.
 * - `routes`: `{from, to}`, or `{from, route, type, <value>: <step>}` for a
 *   step that routes by a value, or `{from, type: rules, <path id>: <step>,
 *   __default__: <step>}` for a Route step, whose paths are in its config.
 *   START and END stand for the run's start and end.
 * - `helpers`: every helper of the account's library the steps list; a step
 *   names built-ins by their name (general, reviewer).
 * - `instructions`: name, version and text of every instruction used.
 *
 * Ids hold only inside the spec. A top-level step's tool loop (a Tools step
 * its tool_route runs, then back) is the step's `tools` list, as in the
 * editor; import wires the loop back.
 */
class AgentSpecService(
    private val graphService: GraphService,
    private val helperService: HelperService,
    private val instructionRepository: InstructionRepository,
    private val instructionService: InstructionService,
    /** Whose instructions an export carries: by default only the agent owner's own and System ones. */
    private val readable: ReadableInstructions = ReadableInstructions(instructionRepository),
    /** What an export, which carries the text of every instruction its steps use, is counted against. */
    private val reads: ConversationReads = ConversationReads(),
) {
    private val configJson = Json { ignoreUnknownKeys = true }

    // ── Export ────────────────────────────────────────────────────────────────

    /** A spec, and the node each of its step ids stands for ("<step>#tools" for a step's tool loop). */
    class ExportedSpec(val spec: JsonObject, val stepIds: Map<String, String>)

    // An export carries only instructions its agent's owner may read now: the caller's for their own agent
    // or a draft, whose ids are whatever the request says, and System's for a System agent, which every
    // customer's run of it reads too. Any other stays the id the step has, as one that doesn't exist does.

    /** The agent as a spec, without ids or account data. */
    suspend fun export(customerId: String, graphId: String): JsonObject =
        exportOf(customerId, graphService.getAgent(customerId, graphId)).spec

    /** [export] for an answer that carries more than this agent: its [gathering] counts the texts. */
    suspend fun export(customerId: String, graphId: String, gathering: ConversationReads.Gathering): JsonObject =
        exportOf(customerId, graphService.getAgent(customerId, graphId), gathering).spec

    /** The saved agent as a spec, with the node each step id stands for. */
    suspend fun exportWithIds(customerId: String, graphId: String): ExportedSpec =
        exportOf(customerId, graphService.getAgent(customerId, graphId))

    /** Every issue with the editor's agent, saved or not, and what each of its steps can read. Writes nothing. */
    suspend fun checkDraft(customerId: String, graph: EditorGraph): AgentValidationResponse =
        graphService.validationOfDraft(customerId, graph)

    /** An editor's graph, saved or not, as a spec: a version of [ownerId]'s agent, or [customerId]'s draft. */
    suspend fun specOf(customerId: String, graph: EditorGraph, ownerId: String = customerId): ExportedSpec =
        exportOf(
            customerId,
            AgentResponse(
                graphId = "",
                name = graph.name,
                isDefault = false,
                entryPoint = graph.entryPoint,
                maxIterations = graph.maxIterations,
                inputName = graph.inputName,
                edges = graph.edges,
                nodes = graph.nodes.map { AgentNodeResponse(it.nodeId, it.nodeType, it.name, it.config) },
                category = AgentCategory.of(
                    graph.nodes.map { it.nodeType },
                    graph.category?.let { c -> AgentCategory.entries.firstOrNull { it.name == c.uppercase() }?.name }
                        ?: AgentCategory.CONVERSATION.name,
                ),
                isSystem = ownerId == SYSTEM_GRAPH_OWNER,
            ),
        )

    /** @throws ListRefusedException AGENT_EXPORT_TOO_LARGE when its instructions are more than one answer may take. */
    private suspend fun exportOf(customerId: String, agent: AgentResponse): ExportedSpec =
        reads.gather(customerId, tooLarge = { ListRefusedException(AgentMessage.AGENT_EXPORT_TOO_LARGE) }) { gathering -> exportOf(customerId, agent, gathering) }

    private suspend fun exportOf(customerId: String, agent: AgentResponse, gathering: ConversationReads.Gathering): ExportedSpec {
        val nodes = agent.nodes
        val byId = nodes.associateBy { it.nodeId }
        val configs = nodes.associate { it.nodeId to objectOf(it.config) }
        val edges = objectOf(agent.edges)
        val plain = arrayOf(edges["edges"]).mapNotNull { it as? JsonObject }
        val conditional = arrayOf(edges["conditional_edges"]).mapNotNull { it as? JsonObject }
        val inner = nodes.flatMap { flowMembers(it.nodeType, configs.getValue(it.nodeId)) }.toSet()
        val folds = toolLoops(nodes, configs, plain, conditional, inner)
        val hidden = folds.values.map { it.toolsStep }.toSet()

        // Spec ids in the order the steps are written: top-level steps, each flow's own after it.
        val walk = mutableListOf<String>()
        fun visit(id: String) {
            walk += id
            byId[id]?.let { n -> flowMembers(n.nodeType, configs.getValue(id)).forEach(::visit) }
        }
        nodes.filter { it.nodeId !in inner && it.nodeId !in hidden }.forEach { visit(it.nodeId) }
        val specIds = mutableMapOf<String, String>()
        walk.forEach { id -> specIds[id] = freeId(slug(byId[id]?.name ?: "", '_').ifEmpty { "step" }, specIds.values.toSet(), '_') }
        fun ref(target: String) = when (target) {
            END_NODE -> END
            else -> specIds[target] ?: target
        }

        val helpers = exportHelpers(customerId, walk.flatMap { HelperService.helperIdsOf(configs[it]?.toString()) })
        val instructionRefs = walk.mapNotNull { id ->
            val c = configs.getValue(id)
            c.string("instruction_id")?.let { it to c.int("instruction_version") }
        } + helpers.embedded.mapNotNull { h -> h.instructionId?.let { it to h.instructionVersion } }
        val instructions = exportInstructions(if (agent.isSystem) SYSTEM_GRAPH_OWNER else customerId, instructionRefs, gathering)

        fun stepJson(id: String): JsonObject {
            val n = byId.getValue(id)
            val config = configs.getValue(id)
            val step = linkedMapOf<String, JsonElement>(
                "id" to JsonPrimitive(specIds.getValue(id)),
                "type" to JsonPrimitive(n.nodeType),
                "name" to JsonPrimitive(n.name),
            )
            when (n.nodeType) {
                FOR_EACH_NODE_TYPE, LOOP_NODE_TYPE -> {
                    config.filterKeys { it != "steps" }.forEach { (k, v) -> step[k] = v }
                    step["steps"] = JsonArray(flowMembers(n.nodeType, config).map(::stepJson))
                }
                PARALLEL_NODE_TYPE -> {
                    config.filterKeys { it != "branches" }.forEach { (k, v) -> step[k] = v }
                    step["branches"] = JsonArray(arrayOf(config["branches"]).map { branch ->
                        JsonObject(mapOf("steps" to JsonArray(arrayOf(branch).mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.map(::stepJson))))
                    })
                }
                else -> {
                    // An Approval step names the steps it shows and sends back to: by spec id.
                    val own = if (n.nodeType == APPROVAL_NODE_TYPE) JsonObject(config.mapValues { (k, v) ->
                        if (k in APPROVAL_STEP_KEYS) (v as? JsonPrimitive)?.contentOrNull?.let { JsonPrimitive(ref(it)) } ?: v else v
                    }) else config
                    val portable = portableConfig(own, folds[id], helpers.refs, instructions.refs)
                    if (portable.isNotEmpty()) step["config"] = portable
                }
            }
            return JsonObject(step)
        }

        val routes = mutableListOf<JsonObject>()
        routes += route("from" to START, "to" to ref(agent.entryPoint))
        val outgoing = mutableMapOf<String, MutableList<JsonObject>>()
        plain.forEach { e ->
            val from = e.string("from") ?: return@forEach
            if (from in hidden) return@forEach
            outgoing.getOrPut(from) { mutableListOf() } += route("from" to ref(from), "to" to ref(e.string("to") ?: END_NODE))
        }
        conditional.forEach { c ->
            val from = c.string("from") ?: return@forEach
            val fold = folds[from]
            outgoing.getOrPut(from) { mutableListOf() } += if (fold != null) {
                route("from" to ref(from), "to" to ref(fold.next))
            } else {
                conditionalRoute(c, ::ref)
            }
        }
        val seen = mutableSetOf<String>()
        val queue = ArrayDeque(listOf(agent.entryPoint))
        while (queue.isNotEmpty()) {
            val id = queue.removeFirst()
            if (!seen.add(id)) continue
            outgoing[id].orEmpty().forEach { r ->
                routes += r
                targetsOf(r).forEach { t -> specIds.entries.firstOrNull { it.value == t }?.key?.let(queue::addLast) }
            }
        }
        nodes.forEach { n -> if (n.nodeId !in seen) outgoing[n.nodeId].orEmpty().forEach { routes += it } }

        val spec = JsonObject(linkedMapOf<String, JsonElement>(
            "specVersion" to JsonPrimitive(SPEC_VERSION),
            "name" to JsonPrimitive(agent.name),
            "category" to JsonPrimitive(agent.category.lowercase()),
            "maxRounds" to JsonPrimitive(agent.maxIterations),
        ).apply {
            agent.inputName?.let { put("inputName", JsonPrimitive(it)) }
            put("steps", JsonArray(nodes.filter { it.nodeId !in inner && it.nodeId !in hidden }.map { stepJson(it.nodeId) }))
            put("routes", JsonArray(routes))
            put("helpers", JsonArray(helpers.withInstructionRefs(instructions.refs)))
            put("instructions", JsonArray(instructions.specs))
        })
        val stepIds = specIds.entries.associate { (nodeId, specId) -> specId to nodeId } +
            folds.mapNotNull { (step, fold) -> specIds[step]?.let { "$it$LOOP_SUFFIX" to fold.toolsStep } }
        return ExportedSpec(spec, stepIds)
    }

    fun render(spec: JsonObject, format: String): String = when (format.lowercase()) {
        "json" -> AgentSpecFormat.toJson(spec)
        else -> AgentSpecFormat.toYaml(spec)
    }

    /**
     * A top-level step's tool loop, written as the step's `tools` list, with
     * the Tools step's settings as the step's own (camelCase) forms.
     */
    private class Fold(
        val toolsStep: String,
        val next: String,
        val tools: List<String>?,
        val settings: Map<String, JsonElement> = emptyMap(),
    )

    /**
     * The tool loops a spec writes as `tools`: a Tools step only this step's
     * tool_route runs, which goes back to the step and nowhere else, and holds
     * nothing but the tools. Either the step lists its own tools (the loop's
     * list is empty), or it's the answering step of an agent whose only Tools
     * step this is and where no step lists its own: then it runs exactly the
     * Tools step's list, which it can take as its own.
     */
    private fun toolLoops(
        nodes: List<AgentNodeResponse>,
        configs: Map<String, JsonObject>,
        plain: List<JsonObject>,
        conditional: List<JsonObject>,
        inner: Set<String>,
    ): Map<String, Fold> {
        val types = nodes.associate { it.nodeId to it.nodeType }
        val toolsSteps = nodes.filter { it.nodeType == TOOL_EXECUTOR_NODE_TYPE }.map { it.nodeId }
        val anyOwnList = nodes.any { GraphNodeTypes.kinds[it.nodeType] == "llm" && configs[it.nodeId]?.containsKey("tools") == true }
        val folds = mutableMapOf<String, Fold>()
        conditional.forEach { c ->
            if (c.string("condition_type") != "tool_route") return@forEach
            val step = c.string("from") ?: return@forEach
            val routes = c["routes"] as? JsonObject ?: return@forEach
            val loop = routes.string("builtin") ?: return@forEach
            val next = routes.string("none") ?: return@forEach
            val config = configs[step] ?: return@forEach
            val loopConfig = configs[loop] ?: return@forEach
            val answering = GraphDataFlow.writesAnswer(types[step], config)
            val canonical = routes.keys == setOf("builtin", "caller", "none") &&
                routes.string("caller") == (if (answering) END_NODE else next) &&
                GraphNodeTypes.kinds[types[step]] == "llm" && step !in inner &&
                types[loop] == TOOL_EXECUTOR_NODE_TYPE && loop !in inner &&
                conditional.count { it.string("from") == step } == 1 &&
                plain.none { it.string("from") == step } &&
                plain.filter { it.string("from") == loop || it.string("to") == loop } == plain.filter { it.string("from") == loop && it.string("to") == step }.take(1) &&
                conditional.none { it !== c && (it.string("from") == loop || (it["routes"] as? JsonObject)?.values?.any { v -> (v as? JsonPrimitive)?.contentOrNull == loop } == true) }
            if (!canonical) return@forEach
            val ownList = config.containsKey("tools")
            if (ownList) {
                if (loopConfig.keys == setOf("tools") && arrayOf(loopConfig["tools"]).isEmpty()) {
                    folds[step] = Fold(loop, next, null)
                }
            } else if (answering && toolsSteps == listOf(loop) && !anyOwnList && loopConfig.all { (k, v) ->
                    k == "tools" || k in STEP_FORMS || (k == "subagents" && arrayOf(v).isEmpty())
                }) {
                val listed = (loopConfig["tools"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                var tools = listed ?: UNLISTED_TOOLS_STEP_RUNS
                // Helpers attach spawn_agent to a Tools step that lists its tools.
                if (listed != null && HelperService.callableHelperIdsOf(config.toString()).isNotEmpty() && "spawn_agent" !in tools) {
                    tools = tools + "spawn_agent"
                }
                folds[step] = Fold(loop, next, tools, STEP_FORMS.mapNotNull { (k, form) -> loopConfig[k]?.let { form to it } }.toMap())
            }
        }
        return folds
    }

    private fun portableConfig(
        config: JsonObject,
        fold: Fold?,
        helperRefs: Map<String, String>,
        instructionRefs: Map<Pair<String, Int?>, String>,
    ): JsonObject {
        val out = linkedMapOf<String, JsonElement>()
        config.forEach { (k, v) ->
            out[k] = when (k) {
                "helperIds" -> JsonArray(arrayOf(v).map { id -> (id as? JsonPrimitive)?.contentOrNull?.let { JsonPrimitive(helperRefs[it] ?: it) } ?: id })
                "helper" -> (v as? JsonPrimitive)?.contentOrNull?.let { JsonPrimitive(helperRefs[it] ?: it) } ?: v
                "instruction_id" -> (v as? JsonPrimitive)?.contentOrNull?.let { id ->
                    JsonPrimitive(instructionRefs[id to config.int("instruction_version")] ?: id)
                } ?: v
                else -> v
            }
        }
        if (fold?.tools != null && "tools" !in out) out["tools"] = JsonArray(fold.tools.map(::JsonPrimitive))
        fold?.settings?.forEach { (form, value) -> if (form !in out) out[form] = value }
        return JsonObject(out)
    }

    private class ExportedHelpers(val specs: List<JsonObject>, val refs: Map<String, String>, val embedded: List<Helper>)

    /** The helpers of [helperIds] that are still there. One that can't be read fails the export: without it the spec would name a helper it lacks. */
    private suspend fun exportHelpers(customerId: String, helperIds: List<String>): ExportedHelpers {
        val refs = mutableMapOf<String, String>()
        val specs = mutableListOf<JsonObject>()
        val embedded = mutableListOf<Helper>()
        helperIds.distinct().forEach { helperId ->
            helperService.builtIns.firstOrNull { it.id == helperId }?.let { refs[helperId] = slug(it.name, '-'); return@forEach }
            val helper = try {
                helperService.getHelper(customerId, helperId)
            } catch (_: NotFoundException) {
                return@forEach
            }
            val id = freeId(slug(helper.name, '-').ifEmpty { "helper" }, refs.values.toSet() + builtInRefs(), '-')
            refs[helperId] = id
            embedded += helper
            specs += helperSpec(id, helper)
        }
        return ExportedHelpers(specs, refs, embedded)
    }

    private fun helperSpec(id: String, h: Helper): JsonObject {
        val out = linkedMapOf<String, JsonElement>("id" to JsonPrimitive(id), "name" to JsonPrimitive(h.name))
        out["whenToUse"] = JsonPrimitive(h.description)
        if (h.vendor != null && '/' !in h.vendor) {
            out["model"] = JsonPrimitive("${h.vendor}/${h.model}")
        } else {
            h.vendor?.let { out["vendor"] = JsonPrimitive(it) }
            h.model?.let { out["model"] = JsonPrimitive(it) }
        }
        out["tools"] = JsonArray(h.tools.map(::JsonPrimitive))
        h.maxRounds?.let { out["maxRounds"] = JsonPrimitive(it) }
        h.maxTurnTokens?.let { out["maxTurnTokens"] = JsonPrimitive(it) }
        h.prompt?.let { out["prompt"] = JsonPrimitive(it) }
        return JsonObject(out)
    }

    private class ExportedInstructions(val specs: List<JsonObject>, val refs: Map<Pair<String, Int?>, String>)

    /** Each (instruction, pinned version or latest) [ownerId] may read, once. */
    private suspend fun exportInstructions(
        ownerId: String, refs: List<Pair<String, Int?>>, gathering: ConversationReads.Gathering,
    ): ExportedInstructions {
        val newest = refs.map { it.first }.distinct().associateWith { readable.head(ownerId, it)?.version }
        val ids = mutableMapOf<Pair<String, Int?>, String>()
        val byVersion = mutableMapOf<Pair<String, Int>, String>()
        val specs = mutableListOf<JsonObject>()
        refs.distinct().forEach { (id, pinned) ->
            val version = newest[id]?.let { pinned ?: it } ?: return@forEach
            byVersion[id to version]?.let { ids[id to pinned] = it; return@forEach }
            val instruction = instructionRepository.getInstruction(id, version) ?: return@forEach
            gathering.take(HeapWeight.ofInstruction(instruction))
            val specId = freeId(slug(instruction.name, '-').ifEmpty { "instruction" }, byVersion.values.toSet(), '-')
            byVersion[id to version] = specId
            ids[id to pinned] = specId
            specs += JsonObject(linkedMapOf(
                "id" to JsonPrimitive(specId),
                "name" to JsonPrimitive(instruction.name),
                "version" to JsonPrimitive(version),
                "text" to JsonPrimitive(instruction.instructions),
            ))
        }
        return ExportedInstructions(specs, ids)
    }

    /** Each embedded helper's spec, with the spec id of the instruction it uses. */
    private fun ExportedHelpers.withInstructionRefs(refs: Map<Pair<String, Int?>, String>) = specs.mapIndexed { i, spec ->
        val h = embedded[i]
        val ref = h.instructionId?.let { refs[it to h.instructionVersion] } ?: return@mapIndexed spec
        JsonObject(spec + ("instruction" to JsonPrimitive(ref)) +
            (h.instructionVersion?.let { mapOf("instructionVersion" to JsonPrimitive(it)) } ?: emptyMap()))
    }

    private fun conditionalRoute(c: JsonObject, ref: (String) -> String): JsonObject {
        val routes = (c["routes"] as? JsonObject).orEmpty()
        val type = c.string("condition_type") ?: "bool"
        val out = linkedMapOf<String, JsonElement>("from" to JsonPrimitive(ref(c.string("from")!!)))
        if (type != "rules" && type != "approval") c.string("condition_key")?.let { out["route"] = JsonPrimitive(it) }
        if (type != "value") out["type"] = JsonPrimitive(type)
        val targets = routes.mapValues { (_, v) -> JsonPrimitive(ref((v as? JsonPrimitive)?.contentOrNull ?: "")) }
        if (targets.keys.any { it in ROUTE_KEYS }) out["routes"] = JsonObject(targets) else out.putAll(targets)
        return JsonObject(out)
    }

    private fun targetsOf(route: JsonObject): List<String> {
        (route["to"] as? JsonPrimitive)?.contentOrNull?.let { return listOf(it) }
        val values = (route["routes"] as? JsonObject) ?: JsonObject(route.filterKeys { it !in ROUTE_KEYS })
        return values.values.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
    }

    // ── Check and import ──────────────────────────────────────────────────────

    /**
     * Every issue with the spec (none when it can be imported) and what each
     * step can read. Writes nothing. With [stepIds] (an editor's: the node each
     * step id stood for) a valid spec also comes back as the editor's graph,
     * with those nodes kept and the account's own helpers and instructions; a
     * helper or instruction the account doesn't have yet is an issue, since
     * only an import creates it.
     */
    suspend fun validate(
        customerId: String,
        text: String,
        format: String?,
        stepIds: Map<String, String>? = null,
    ): AgentSpecCheckResponse {
        val checked = check(customerId, text, format, newAgent = stepIds == null)
        if (checked.issues.isNotEmpty() || stepIds == null) {
            return AgentSpecCheckResponse(checked.issues.isEmpty(), checked.issues, checked.readableKeys, warnings = checked.warnings)
        }
        val (graph, issues) = editorGraph(customerId, checked.plan!!, stepIds)
        return AgentSpecCheckResponse(issues.isEmpty(), issues, checked.readableKeys, graph, checked.warnings)
    }

    /** The plan as the editor's graph, using only helpers and instructions the account has. */
    private suspend fun editorGraph(
        customerId: String,
        plan: Plan,
        stepIds: Map<String, String>,
    ): Pair<EditorGraph?, List<ValidationIssue>> {
        val issues = mutableListOf<ValidationIssue>()
        val instructions = mutableMapOf<String, ResolvedInstruction>()
        plan.instructions.forEach { si ->
            val match = matchingInstruction(customerId, si)
            if (match != null) instructions[si.specId] = match
            else issues += ValidationIssue.of(null, "instructions", AgentSpecMessage.AGENT_SPEC_INSTRUCTION_NOT_IN_ACCOUNT, params("name" to si.name), si.line)
        }
        val library = helperService.listHelpers(customerId)
        val helperIds = builtInIdsByRef().toMutableMap()
        plan.helpers.forEach { sh ->
            val instruction = sh.instructionRef?.let { instructions[it] }
            val candidate = helperFrom(sh.request.copy(
                instructionId = instruction?.id,
                instructionVersion = sh.request.instructionVersion?.let { instruction?.version },
            ))
            val match = library.firstOrNull { HelperService.sameHelper(it, candidate) }
            if (match != null) helperIds[sh.specId] = match.id
            else issues += ValidationIssue.of(null, "helpers", AgentSpecMessage.AGENT_SPEC_HELPER_NOT_IN_LIBRARY,
                params("name" to sh.request.name.trim()), sh.line)
        }
        if (issues.isNotEmpty()) return null to issues

        // Each step keeps the node it stood for; a new step gets a "new-n" id, as the editor names them.
        // So does a step whose type changed: a save can't retype a node, so it removes the old one
        // and adds this.
        val storedTypes = graphService.storedNodeTypes(customerId, stepIds.values)
        val taken = stepIds.values.toMutableSet()
        val kept = mutableSetOf<String>()
        var fresh = 0
        fun newId(): String {
            var id: String
            do { id = "new-${++fresh}" } while (id in taken)
            taken += id
            return id
        }
        val nodeIds = plan.steps.associate { s ->
            val key = s.loopOf?.let { "$it$LOOP_SUFFIX" } ?: s.specId
            val keep = stepIds[key]?.takeIf { id -> storedTypes[id].let { it == null || it == s.type } && kept.add(id) }
            s.nodeId to (keep ?: newId())
        }
        val graph = EditorGraph(
            name = plan.name,
            category = plan.category,
            maxIterations = plan.maxRounds,
            inputName = plan.inputName,
            entryPoint = nodeIds.getValue(plan.entry),
            edges = AgentNodeIdRemap.edges(plan.edges.toString(), nodeIds),
            nodes = plan.steps.map { s ->
                val config = accountConfig(s.config, helperIds, instructions).toString()
                EditorGraphNode(nodeIds.getValue(s.nodeId), s.type, s.name, AgentNodeIdRemap.config(s.type, config, nodeIds))
            },
        )
        return graph to emptyList()
    }

    /**
     * Checks the spec, then creates the instructions and helpers it needs (an
     * account helper with the same name and config is reused, one with the
     * same name but another config gets "Name (2)") and the agent. When the agent
     * is refused, they go again, as [importing] says.
     *
     * @throws AgentSpecInvalidException with every issue; nothing is written.
     */
    suspend fun import(customerId: String, text: String, format: String?, bearerToken: String?): ImportAgentResponse {
        lateinit var imported: ImportAgentResponse
        storing(customerId, text, format, bearerToken) { prepared ->
            val agent = graphService.createGraphAgent(customerId, prepared.request, reason = VersionReason.IMPORTED)
            logger.info { "Imported agent ${agent.graphId} ('${prepared.request.name}', ${prepared.request.nodes.size} step(s)) for $customerId" }
            imported = ImportAgentResponse(agent, prepared.helpersCreated, prepared.helpersReused,
                prepared.instructionsCreated, prepared.instructionsReused)
            true
        }
        return imported
    }

    /**
     * A System template as the request that creates it, its steps under their
     * spec ids. Its helpers and instructions are built-ins, so nothing is written.
     * @throws AgentSpecInvalidException when the template has issues.
     */
    suspend fun templateRequest(text: String): CreateGraphAgentRequest =
        prepare(SYSTEM_GRAPH_OWNER, text, "yaml", null).request

    /**
     * Runs [commit] with the request that creates the spec's agent in [customerId]'s account, its helpers
     * and instructions created or reused as [import] does (the Build sync commits the agent itself). When
     * [commit] says that it stored no agent, or the agent is refused, by a check, by the database for its
     * size or since another commit came first, the helpers and instructions this made go again ([takeBack]);
     * any other failure may have come after the commit, so they stay.
     * @throws AgentSpecInvalidException with every issue.
     */
    suspend fun importing(customerId: String, text: String, format: String?, bearerToken: String?, commit: suspend (CreateGraphAgentRequest) -> Boolean) =
        storing(customerId, text, format, bearerToken) { commit(it.request) }

    private suspend fun storing(customerId: String, text: String, format: String?, bearerToken: String?, commit: suspend (Prepared) -> Boolean) {
        val made = Made()
        val stored = try {
            commit(prepare(customerId, text, format, bearerToken, made))
        } catch (e: Exception) {
            if (e is InvalidInputException || e is ConflictException || e.isTooLargeForDynamoDb()) takeBack(customerId, made)
            throw e
        }
        if (!stored) takeBack(customerId, made)
    }

    /** The ids of the helpers and instructions one import made; the ones it reused aren't its own. */
    private class Made(val helpers: MutableList<String> = mutableListOf(), val instructions: MutableList<String> = mutableListOf())

    /** Removes what an import without an agent [made], apart from what an agent of the account uses by now, itself or through a helper. */
    private suspend fun takeBack(customerId: String, made: Made): Unit = withContext(NonCancellable) {
        suspend fun removing(step: suspend () -> Unit): Boolean {
            for (attempt in 1..TAKE_BACK_ATTEMPTS) {
                try {
                    step()
                    return true
                } catch (e: NotFoundException) {
                    return true // An attempt before this one removed it, though its answer was lost.
                } catch (e: Exception) {
                    if (attempt < TAKE_BACK_ATTEMPTS && e.isFailedDatabaseCall()) {
                        delay(TAKE_BACK_WAIT_MS * attempt)
                        continue
                    }
                    logger.warn { "Could not remove what a refused agent import made for $customerId: ${e.javaClass.simpleName}" }
                    return false
                }
            }
            return false
        }
        val removed = made.helpers.filter { removing { helperService.deleteHelper(customerId, it) } }.toSet()
        if (made.instructions.isNotEmpty()) removing {
            val used = helperService.instructionsInUse(customerId, made.instructions, removed)
            (made.instructions - used).forEach { removing { instructionService.takeBack(customerId, it) } }
        }
    }

    private class Prepared(
        val request: CreateGraphAgentRequest,
        val helpersCreated: List<String>,
        val helpersReused: List<String>,
        val instructionsCreated: List<String>,
        val instructionsReused: List<String>,
    )

    /** Checks the spec, creates the instructions and helpers the account lacks, each noted in [made], and builds the create request. */
    private suspend fun prepare(customerId: String, text: String, format: String?, bearerToken: String?, made: Made = Made()): Prepared {
        val checked = check(customerId, text, format, newAgent = true)
        if (checked.issues.isNotEmpty()) throw AgentSpecInvalidException(checked.issues)
        val plan = checked.plan!!
        if (byDeveloperKey()) {
            plan.steps.firstOrNull { GraphNodeTypes.isCoding(it.type) }?.let { step ->
                invalidInput(AgentMessage.AGENT_CODING_STEP_NEEDS_SESSION, "nodeId" to step.name)
            }
        }

        val instructionsCreated = mutableListOf<String>()
        val instructionsReused = mutableListOf<String>()
        val instructions = plan.instructions.associate { si ->
            val match = matchingInstruction(customerId, si)
            val resolved = if (match != null) {
                instructionsReused += si.name
                match
            } else {
                val created = instructionService.createInstruction(customerId, si.name, si.text, null, bearerToken = bearerToken, reason = VersionReason.IMPORTED)
                instructionsCreated += created.name
                made.instructions += created.id
                ResolvedInstruction(created.id, created.version, created.version)
            }
            si.specId to resolved
        }

        val helpersCreated = mutableListOf<String>()
        val helpersReused = mutableListOf<String>()
        val library = helperService.listHelpers(customerId).toMutableList()
        val helperIds = builtInIdsByRef().toMutableMap()
        plan.helpers.forEach { sh ->
            val instruction = sh.instructionRef?.let { instructions[it] }
            val req = sh.request.copy(
                instructionId = instruction?.id,
                instructionVersion = sh.request.instructionVersion?.let { instruction?.version },
            )
            val candidate = helperFrom(req)
            val match = library.firstOrNull { HelperService.sameHelper(it, candidate) }
            if (match != null) {
                helperIds[sh.specId] = match.id
                helpersReused += match.name
            } else {
                val created = helperService.createHelper(customerId, req.copy(name = HelperService.freeName(candidate.name, library)))
                library += created
                helperIds[sh.specId] = created.id
                helpersCreated += created.name
                made.helpers += created.id
            }
        }

        val nodes = plan.steps.map { s ->
            NewAgentNode(tempId = s.nodeId, nodeType = s.type, name = s.name, config = accountConfig(s.config, helperIds, instructions).toString())
        }
        val request = CreateGraphAgentRequest(
            name = plan.name,
            maxIterations = plan.maxRounds,
            entryPoint = plan.entry,
            edges = plan.edges.toString(),
            layout = null,
            inputName = plan.inputName,
            isDefault = false,
            category = plan.category,
            nodes = nodes,
        )
        return Prepared(request, helpersCreated, helpersReused, instructionsCreated, instructionsReused)
    }

    private class ResolvedInstruction(val id: String, val version: Int, val latest: Int)

    /** The account's (or a System) instruction with this name whose text, at some version, is the spec's. */
    private suspend fun matchingInstruction(customerId: String, si: SpecInstruction): ResolvedInstruction? {
        val match = instructionRepository.findVersion(customerId, si.name, si.text)
            ?: instructionRepository.findVersion(SYSTEM_GRAPH_OWNER, si.name, si.text)
            ?: return null
        val latest = instructionRepository.getLatestInstructionVersion(match.id) ?: match.version
        return ResolvedInstruction(match.id, match.version, latest)
    }

    /** A step's config with the account's helper and instruction ids in place of the spec's. */
    private fun accountConfig(
        config: JsonObject,
        helperIds: Map<String, String>,
        instructions: Map<String, ResolvedInstruction>,
    ): JsonObject {
        val out = linkedMapOf<String, JsonElement>()
        val instruction = config.string("instruction_id")?.let { instructions[it] }
        config.forEach { (k, v) ->
            when (k) {
                "helperIds" -> out[k] = JsonArray(arrayOf(v).map { (it as? JsonPrimitive)?.contentOrNull?.let { ref -> JsonPrimitive(helperIds[ref] ?: ref) } ?: it })
                "helper" -> out[k] = (v as? JsonPrimitive)?.contentOrNull?.let { JsonPrimitive(helperIds[it] ?: it) } ?: v
                "instruction_id" -> out[k] = instruction?.let { JsonPrimitive(it.id) } ?: v
                "instruction_version" -> if (instruction != null) out[k] = JsonPrimitive(instruction.version) else out[k] = v
                else -> out[k] = v
            }
        }
        // A text that matched an older version stays at that version.
        if (instruction != null && "instruction_version" !in out && instruction.version != instruction.latest) {
            out["instruction_version"] = JsonPrimitive(instruction.version)
        }
        return JsonObject(out)
    }

    private class SpecStep(
        val specId: String,
        val nodeId: String,
        val type: String,
        val name: String,
        var config: JsonObject,
        val path: List<Any>,
        /** For a Tools step import adds: the step whose loop it runs. */
        val loopOf: String? = null,
    )

    private class SpecHelper(val specId: String, val request: UpsertHelperRequest, val instructionRef: String?, val line: Int?)

    private class SpecInstruction(val specId: String, val name: String, val text: String, val line: Int?)

    private class Plan(
        val name: String,
        val category: String,
        val maxRounds: Int,
        val inputName: String?,
        val steps: List<SpecStep>,
        val entry: String,
        val edges: JsonObject,
        val helpers: List<SpecHelper>,
        val instructions: List<SpecInstruction>,
    )

    private class Checked(
        val issues: List<ValidationIssue>,
        val readableKeys: Map<String, List<ReadableKey>>,
        val plan: Plan?,
        val warnings: List<ValidationIssue> = emptyList(),
    )

    /**
     * [newAgent]: the spec is checked to become a new agent, so a tool a step
     * lists that the account doesn't have is an issue, as its save would
     * find; an editor's spec (its steps' saved lists unknown here) keeps it a
     * warning, and its save decides.
     */
    private suspend fun check(customerId: String, text: String, format: String?, newAgent: Boolean): Checked {
        val bytes = text.toByteArray(Charsets.UTF_8).size
        if (bytes > MAX_SPEC_BYTES) {
            val tooLarge = ValidationIssue.of(null, null, AgentSpecMessage.AGENT_SPEC_TOO_LARGE, params("size" to bytes / 1024, "max" to MAX_SPEC_BYTES / 1024))
            return Checked(listOf(tooLarge), emptyMap(), null)
        }
        val parsed = try {
            AgentSpecFormat.parse(text, format)
        } catch (e: SpecSyntaxException) {
            return Checked(listOf(ValidationIssue.of(null, null, e, e.line).copy(message = e.message.orEmpty())), emptyMap(), null)
        }
        val reader = SpecReader(parsed, builtInRefs())
        val plan = reader.read()
        if (plan == null) return Checked(reader.issues, emptyMap(), null)

        val configs = plan.steps.associate { it.nodeId to it.config.toString() }
        val result = GraphValidationService.check(
            nodeIds = plan.steps.map { it.nodeId },
            nodeTypeById = plan.steps.associate { it.nodeId to it.type },
            entryPoint = plan.entry,
            edgesJson = plan.edges.toString(),
            maxIterations = plan.maxRounds,
            name = plan.name.ifEmpty { null },
            isDefault = false,
            isOnlyGraph = false,
            nodePatchConfigs = configs,
            nodeConfigs = configs,
            requestVariables = graphService.readsRequestVariables(plan.category),
            toolNames = graphService.knownToolNames(customerId),
            nodeNames = plan.steps.associate { it.nodeId to it.name },
            storedConfigs = if (newAgent) emptyMap() else null,
        )
        // The reader already reports a step's unknown type and a route's, each on its line.
        val issues = reader.issues + result.issues
            .filterNot { it.field == "nodeType" && reader.badTypes.contains(it.stepId) }
            .filterNot { it.code == AgentMessage.AGENT_CONDITIONAL_EDGE_TYPE_INVALID.name }
            .map(reader::inSpecTerms)
        val readable = result.readableKeys
            .filterKeys { id -> plan.steps.firstOrNull { it.nodeId == id }?.loopOf == null }
            .map { (id, keys) -> reader.specIdOf(id) to keys.map { k -> k.copy(sourceStepId = k.sourceStepId?.let(reader::specIdOf)) } }
            .toMap()
        return Checked(issues, readable, plan, result.warnings.map(reader::inSpecTerms))
    }

    /** Reads a parsed spec into a plan, collecting every issue on its line. */
    private inner class SpecReader(private val parsed: ParsedSpec, private val builtIns: Set<String>) {
        val issues = mutableListOf<ValidationIssue>()
        val badTypes = mutableSetOf<String>()
        private val steps = mutableListOf<SpecStep>()
        private val bySpecId = mutableMapOf<String, SpecStep>()
        private val routePaths = mutableListOf<Pair<String, List<Any>>>()

        fun specIdOf(nodeId: String): String {
            val step = steps.firstOrNull { it.nodeId == nodeId } ?: return nodeId
            return step.loopOf ?: step.specId
        }

        private fun lineOf(path: List<Any>): Int? {
            var p = path
            while (true) {
                parsed.lineOf(p)?.let { return it }
                if (p.isEmpty()) return null
                p = p.dropLast(1)
            }
        }

        /** [detail] is text the spec's own code didn't write (a parser's), after the message. */
        private fun issue(
            path: List<Any>,
            message: ServerMessage,
            vararg values: Pair<String, Any?>,
            stepId: String? = null,
            field: String? = null,
            detail: String? = null,
        ) {
            val issue = ValidationIssue.of(stepId, field, message, params(*values), lineOf(path))
            issues += if (detail == null) issue else issue.copy(message = "${issue.message}: $detail")
        }

        /** A validator issue in the spec's words, on the line of the step or field it is about. */
        fun inSpecTerms(i: ValidationIssue): ValidationIssue {
            val stepId = i.stepId?.let(::specIdOf)
            val field = when (i.field) {
                "nodeType" -> "type"
                "maxIterations" -> "maxRounds"
                "edges", "entryPoint" -> "routes"
                else -> i.field
            }
            fun specTerms(text: String) =
                text.replace(NODE_TOKEN) { specIdOf(it.value) }.replace("'$END_NODE'", END).replace("nodeId", "step id")
            val message = specTerms(i.message)
            // A code whose own words the spec rewords no longer says what the message does.
            val code = i.code?.takeIf { it !in SPEC_REWORDED_CODES }
            val params = i.params?.takeIf { code != null }?.mapValues { (_, v) -> specTerms(v) }
            val step = stepId?.let { bySpecId[it] }
            val line = when {
                step == null -> lineOf(listOf(TOP_LEVEL_KEY[field] ?: field ?: ""))
                field == "routes" -> routePaths.firstOrNull { it.first == stepId }?.second?.let(::lineOf) ?: lineOf(step.path)
                field == "config" || field == "tools" -> lineOf(step.path + "config")
                field != null -> parsed.lineOf(step.path + field) ?: parsed.lineOf(step.path + "config") ?: lineOf(step.path)
                else -> lineOf(step.path)
            }
            return ValidationIssue(stepId, field, message, line, code, params)
        }

        fun read(): Plan? {
            val root = parsed.root as? JsonObject
            if (root == null) {
                issue(emptyList(), AgentSpecMessage.AGENT_SPEC_NOT_MAPPING)
                return null
            }
            root.keys.filter { it !in TOP_KEYS }.forEach {
                issue(listOf(it), AgentSpecMessage.AGENT_SPEC_KEY_UNKNOWN, "key" to it, "keys" to TOP_KEYS.joinToString(", "))
            }
            val version = root.int("specVersion")
            when {
                version == null -> issue(listOf("specVersion"), AgentSpecMessage.AGENT_SPEC_VERSION_MISSING, "version" to SPEC_VERSION)
                version > SPEC_VERSION ->
                    issue(listOf("specVersion"), AgentSpecMessage.AGENT_SPEC_VERSION_TOO_NEW, "version" to version, "supported" to SPEC_VERSION)
                version < 1 -> issue(listOf("specVersion"), AgentSpecMessage.AGENT_SPEC_VERSION_INVALID, "version" to version)
            }
            val name = root.string("name")?.trim()
            if (name.isNullOrEmpty()) issue(listOf("name"), AgentSpecMessage.AGENT_SPEC_NAME_MISSING, field = "name")
            val category = root["category"]?.let { el ->
                val value = (el as? JsonPrimitive)?.contentOrNull?.trim()?.uppercase()
                AgentCategory.entries.firstOrNull { it.name == value }?.name ?: run {
                    issue(listOf("category"), AgentSpecMessage.AGENT_SPEC_CATEGORY_INVALID,
                        "allowed" to AgentCategory.entries.joinToString(", ") { it.name.lowercase() }, field = "category")
                    null
                }
            } ?: AgentCategory.CONVERSATION.name
            val maxRounds = when (val el = root["maxRounds"]) {
                null -> DEFAULT_MAX_ROUNDS
                else -> (el as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull ?: run {
                    issue(listOf("maxRounds"), AgentSpecMessage.AGENT_SPEC_MAX_ROUNDS_NOT_INTEGER, field = "maxRounds")
                    DEFAULT_MAX_ROUNDS
                }
            }
            val inputName = AgentInputName.normalize((root["inputName"] as? JsonPrimitive)?.contentOrNull)

            val instructions = readInstructions(root["instructions"])
            val helpers = readHelpers(root["helpers"], instructions.map { it.specId }.toSet())
            val stepsEl = root["steps"] as? JsonArray
            if (stepsEl == null || stepsEl.isEmpty()) {
                issue(listOf("steps"), AgentSpecMessage.AGENT_SPEC_STEPS_MISSING)
                return null
            }
            readSteps(stepsEl, listOf("steps"))
            val stepTypes = steps.map { it.type }
            if (category == AgentCategory.CODE.name && !AgentCategory.hasCodingStep(stepTypes)) {
                issue(listOf("category"), AgentMessage.AGENT_CATEGORY_CODE_NEEDS_CODING_STEP, field = "category")
            }
            resolveApprovalSteps()
            if (steps.size > MAX_STEPS) issue(listOf("steps"), AgentSpecMessage.AGENT_SPEC_TOO_MANY_STEPS, "count" to steps.size, "max" to MAX_STEPS)
            checkReferences(helpers.map { it.specId }.toSet(), instructions.map { it.specId }.toSet(), graphService.readsRequestVariables(category))

            val (entry, edges) = readRoutes(root["routes"]) ?: return null
            wireToolLoops(edges)
            return Plan(
                name = name ?: "",
                category = AgentCategory.of(stepTypes, category),
                maxRounds = maxRounds,
                inputName = inputName,
                steps = steps.toList(),
                entry = entry,
                edges = JsonObject(mapOf("edges" to JsonArray(edges.plain), "conditional_edges" to JsonArray(edges.conditional))),
                helpers = helpers,
                instructions = instructions,
            )
        }

        /** An Approval step's `show` and `send_back` name steps by spec id; a run needs their node ids. */
        private fun resolveApprovalSteps() {
            steps.filter { it.type == APPROVAL_NODE_TYPE }.forEach { step ->
                val resolved = step.config.mapValues { (key, value) ->
                    val target = (value as? JsonPrimitive)?.takeIf { it.isString }?.content
                    if (key !in APPROVAL_STEP_KEYS || target == null) return@mapValues value
                    bySpecId[target]?.let { JsonPrimitive(it.nodeId) } ?: run {
                        issue(step.path + "config" + key, AgentSpecMessage.AGENT_SPEC_APPROVAL_STEP_UNKNOWN,
                            "stepId" to step.specId, "key" to key, "target" to target, stepId = step.specId, field = key)
                        value
                    }
                }
                step.config = JsonObject(resolved)
            }
        }

        /** Reads [arr] into steps (flows' own steps after them) and returns their node ids. */
        private fun readSteps(arr: JsonArray, base: List<Any>): List<String> = arr.mapIndexedNotNull { i, el ->
            val path = base + i
            val obj = el as? JsonObject
            if (obj == null) {
                issue(path, AgentSpecMessage.AGENT_SPEC_STEP_NOT_MAPPING)
                return@mapIndexedNotNull null
            }
            val specId = obj.string("id")?.trim()
            when {
                specId.isNullOrEmpty() -> { issue(path, AgentSpecMessage.AGENT_SPEC_STEP_ID_MISSING); return@mapIndexedNotNull null }
                !STEP_ID.matches(specId) || specId == START || specId == END ->
                    issue(path + "id", AgentSpecMessage.AGENT_SPEC_STEP_ID_INVALID, "stepId" to specId, stepId = specId, field = "id")
                bySpecId.containsKey(specId) -> {
                    issue(path + "id", AgentSpecMessage.AGENT_SPEC_STEP_ID_DUPLICATE, "stepId" to specId, stepId = specId, field = "id")
                    return@mapIndexedNotNull null
                }
            }
            val type = obj.string("type")?.trim() ?: ""
            if (type !in GraphNodeTypes.allowed) {
                issue(path + "type", AgentSpecMessage.AGENT_SPEC_STEP_TYPE_UNKNOWN,
                    "stepId" to specId, "type" to type, "allowed" to GraphNodeTypes.allowed.joinToString(", "), stepId = specId, field = "type")
                badTypes += "__s${steps.size + 1}"
            }
            val name = obj.string("name")?.trim()?.takeIf { it.isNotEmpty() } ?: humanize(specId!!)
            val step = SpecStep(specId!!, "__s${steps.size + 1}", type, name, JsonObject(emptyMap()), path)
            steps += step
            bySpecId[specId] = step

            val config = linkedMapOf<String, JsonElement>()
            when (type) {
                FOR_EACH_NODE_TYPE, LOOP_NODE_TYPE, PARALLEL_NODE_TYPE -> {
                    (obj["config"] as? JsonObject)?.let(config::putAll)
                    obj.filterKeys { it !in setOf("id", "type", "name", "config", "steps", "branches") }.forEach { (k, v) -> config[k] = v }
                    if (type == PARALLEL_NODE_TYPE) {
                        val branches = obj["branches"] as? JsonArray
                        if (branches == null) {
                            issue(path, AgentSpecMessage.AGENT_SPEC_BRANCHES_MISSING, "stepId" to specId, stepId = specId, field = "branches")
                        }
                        config["branches"] = JsonArray(branches.orEmpty().mapIndexed { b, branch ->
                            val inner = (branch as? JsonObject)?.get("steps") as? JsonArray
                            if (inner == null) {
                                issue(path + "branches" + b, AgentSpecMessage.AGENT_SPEC_BRANCH_STEPS_MISSING, "stepId" to specId,
                                    stepId = specId, field = "branches")
                            }
                            JsonArray(readSteps(inner.orEmpty().let(::JsonArray), path + "branches" + b + "steps").map(::JsonPrimitive))
                        })
                    } else {
                        val inner = obj["steps"] as? JsonArray
                        if (inner == null) issue(path, AgentSpecMessage.AGENT_SPEC_FLOW_STEPS_MISSING, "stepId" to specId, stepId = specId, field = "steps")
                        config["steps"] = JsonArray(readSteps(inner ?: JsonArray(emptyList()), path + "steps").map(::JsonPrimitive))
                    }
                }
                else -> {
                    obj.keys.filter { it !in setOf("id", "type", "name", "config") }.forEach {
                        issue(path + it, AgentSpecMessage.AGENT_SPEC_STEP_KEY_UNKNOWN, "stepId" to specId, "key" to it, stepId = specId, field = it)
                    }
                    when (val c = obj["config"]) {
                        null -> {}
                        is JsonObject -> config.putAll(c)
                        else -> issue(path + "config", AgentSpecMessage.AGENT_SPEC_STEP_CONFIG_NOT_MAPPING, "stepId" to specId, stepId = specId, field = "config")
                    }
                }
            }
            step.config = JsonObject(config)
            step.nodeId
        }

        private fun readInstructions(el: JsonElement?): List<SpecInstruction> {
            val arr = el as? JsonArray ?: run {
                if (el != null) issue(listOf("instructions"), AgentSpecMessage.AGENT_SPEC_INSTRUCTIONS_NOT_LIST)
                return emptyList()
            }
            val seen = mutableSetOf<String>()
            return arr.mapIndexedNotNull { i, item ->
                val path = listOf("instructions", i)
                val obj = item as? JsonObject
                    ?: run { issue(path, AgentSpecMessage.AGENT_SPEC_INSTRUCTION_NOT_MAPPING); return@mapIndexedNotNull null }
                obj.keys.filter { it !in setOf("id", "name", "version", "text") }.forEach {
                    issue(path + it, AgentSpecMessage.AGENT_SPEC_INSTRUCTION_KEY_UNKNOWN, "key" to it)
                }
                val id = obj.string("id")?.trim()
                val name = obj.string("name")?.trim()
                val text = obj.string("text")
                when {
                    id.isNullOrEmpty() || !STEP_ID.matches(id) -> issue(path + "id", AgentSpecMessage.AGENT_SPEC_INSTRUCTION_ID_INVALID)
                    !seen.add(id) -> issue(path + "id", AgentSpecMessage.AGENT_SPEC_INSTRUCTION_ID_DUPLICATE, "instructionId" to id)
                    name.isNullOrEmpty() -> issue(path + "name", AgentSpecMessage.AGENT_SPEC_INSTRUCTION_NAME_MISSING, "instructionId" to id)
                    text.isNullOrBlank() -> issue(path + "text", AgentSpecMessage.AGENT_SPEC_INSTRUCTION_TEXT_MISSING, "instructionId" to id)
                    obj["version"] != null && (obj.int("version") ?: 0) < 1 ->
                        issue(path + "version", AgentSpecMessage.AGENT_SPEC_INSTRUCTION_VERSION_INVALID, "instructionId" to id)
                    else -> return@mapIndexedNotNull SpecInstruction(id, name, text, lineOf(path))
                }
                null
            }
        }

        private fun readHelpers(el: JsonElement?, instructionIds: Set<String>): List<SpecHelper> {
            val arr = el as? JsonArray ?: run {
                if (el != null) issue(listOf("helpers"), AgentSpecMessage.AGENT_SPEC_HELPERS_NOT_LIST)
                return emptyList()
            }
            val seen = mutableSetOf<String>()
            return arr.mapIndexedNotNull { i, item ->
                val path = listOf("helpers", i)
                val obj = item as? JsonObject
                    ?: run { issue(path, AgentSpecMessage.AGENT_SPEC_HELPER_NOT_MAPPING); return@mapIndexedNotNull null }
                obj.keys.filter { it !in HELPER_KEYS }.forEach {
                    issue(path + it, AgentSpecMessage.AGENT_SPEC_HELPER_KEY_UNKNOWN, "key" to it, "keys" to HELPER_KEYS.joinToString(", "))
                }
                val id = obj.string("id")?.trim()
                if (id.isNullOrEmpty() || !STEP_ID.matches(id)) {
                    issue(path + "id", AgentSpecMessage.AGENT_SPEC_HELPER_ID_INVALID)
                    return@mapIndexedNotNull null
                }
                if (id in builtIns) issue(path + "id", AgentSpecMessage.AGENT_SPEC_HELPER_ID_BUILT_IN, "helperId" to id)
                if (!seen.add(id)) issue(path + "id", AgentSpecMessage.AGENT_SPEC_HELPER_ID_DUPLICATE, "helperId" to id)
                val (vendor, model) = if (obj.containsKey("vendor")) {
                    obj.string("vendor") to obj.string("model")
                } else {
                    val m = obj.string("model")
                    if (m != null && '/' in m) m.substringBefore('/') to m.substringAfter('/') else null to m
                }
                val instructionRef = obj.string("instruction")
                if (instructionRef != null && instructionRef !in instructionIds) {
                    issue(path + "instruction", AgentSpecMessage.AGENT_SPEC_HELPER_INSTRUCTION_UNKNOWN, "helperId" to id, "instructionId" to instructionRef)
                }
                val request = UpsertHelperRequest(
                    name = obj.string("name") ?: "",
                    description = obj.string("whenToUse") ?: "",
                    prompt = obj.string("prompt"),
                    instructionVersion = obj.int("instructionVersion"),
                    vendor = vendor,
                    model = model,
                    tools = (obj["tools"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty(),
                    maxRounds = obj.int("maxRounds"),
                    maxTurnTokens = obj.int("maxTurnTokens"),
                )
                HelperService.profileProblems(request).forEach {
                    val problem = ValidationIssue.of(null, null, it, lineOf(path))
                    issues += problem.copy(message = "Helper '$id': ${problem.message}")
                }
                SpecHelper(id, request, instructionRef, lineOf(path))
            }
        }

        /** Helper and instruction names a step uses are the spec's (or a built-in). */
        private fun checkReferences(helperIds: Set<String>, instructionIds: Set<String>, instructionRequired: Boolean) {
            steps.forEach { step ->
                val path = step.path + "config"
                HelperService.helperIdsOf(step.config.toString()).forEach { ref ->
                    if (ref !in helperIds && ref !in builtIns) {
                        issue(path + "helperIds", AgentSpecMessage.AGENT_SPEC_STEP_HELPER_UNKNOWN, "stepId" to step.specId, "helperId" to ref,
                            "builtIns" to builtIns.filter { !it.startsWith("HLP_") }.joinToString(", "), stepId = step.specId, field = "config")
                    }
                }
                step.config.string("instruction_id")?.let { ref ->
                    if (ref !in instructionIds) {
                        issue(path + "instruction_id", AgentSpecMessage.AGENT_SPEC_STEP_INSTRUCTION_UNKNOWN, "stepId" to step.specId, "instructionId" to ref,
                            stepId = step.specId, field = "config")
                    }
                }
                // A conversation agent's step may have no instruction; a request agent's resolves its action from one.
                if (step.type == GENERATION_NODE_TYPE && (instructionRequired || step.config["instruction_id"].let { it != null && it !is JsonNull })) {
                    runCatching { configJson.decodeFromString(GenerationNodeConfig.serializer(), step.config.toString()) }.onFailure {
                        issue(path, AgentSpecMessage.AGENT_SPEC_STEP_GENERATION_CONFIG_INVALID, "stepId" to step.specId,
                            stepId = step.specId, field = "config")
                    }
                }
            }
        }

        private inner class Edges(val plain: MutableList<JsonObject>, val conditional: MutableList<JsonObject>)

        /** [routeValue] is the value a route by value goes on; null for a plain route. */
        private fun target(value: String?, path: List<Any>, from: String?, routeValue: String?, fromStep: SpecStep?): String? {
            val route = listOfNotNull<Pair<String, Any?>>("from" to from, routeValue?.let { "value" to it }).toTypedArray()
            return when {
                value == null -> {
                    val missing = if (routeValue == null) AgentSpecMessage.AGENT_SPEC_ROUTE_TARGET_MISSING
                        else AgentSpecMessage.AGENT_SPEC_ROUTE_VALUE_TARGET_MISSING
                    issue(path, missing, *route, stepId = fromStep?.specId, field = "routes")
                    null
                }
                value == END -> END_NODE
                bySpecId.containsKey(value) -> bySpecId.getValue(value).nodeId
                else -> {
                    val unknown = if (routeValue == null) AgentSpecMessage.AGENT_SPEC_ROUTE_TARGET_UNKNOWN
                        else AgentSpecMessage.AGENT_SPEC_ROUTE_VALUE_TARGET_UNKNOWN
                    issue(path, unknown, *route, "target" to value, stepId = fromStep?.specId, field = "routes")
                    null
                }
            }
        }

        private fun readRoutes(el: JsonElement?): Pair<String, Edges>? {
            val arr = el as? JsonArray
            if (arr == null) {
                issue(listOf("routes"), AgentSpecMessage.AGENT_SPEC_ROUTES_MISSING)
                return null
            }
            var entry: String? = null
            val edges = Edges(mutableListOf(), mutableListOf())
            arr.forEachIndexed { i, item ->
                val path = listOf("routes", i)
                val obj = item as? JsonObject ?: run { issue(path, AgentSpecMessage.AGENT_SPEC_ROUTE_NOT_MAPPING); return@forEachIndexed }
                val from = obj.string("from")
                val fromStep = from?.let { bySpecId[it] }
                if (from != START && fromStep == null) {
                    if (from == null) issue(path, AgentSpecMessage.AGENT_SPEC_ROUTE_FROM_MISSING)
                    else issue(path, AgentSpecMessage.AGENT_SPEC_ROUTE_FROM_UNKNOWN, "from" to from)
                    return@forEachIndexed
                }
                fromStep?.let { routePaths += it.specId to path }
                val conditional = obj.containsKey("route") || obj.containsKey("type") || obj["routes"] is JsonObject
                if (!conditional) {
                    obj.keys.filter { it !in setOf("from", "to") }.forEach { issue(path + it, AgentSpecMessage.AGENT_SPEC_ROUTE_KEY_UNEXPECTED, "key" to it) }
                    val to = target(obj.string("to"), path, from, null, fromStep) ?: return@forEachIndexed
                    if (from == START) {
                        if (entry != null) issue(path, AgentSpecMessage.AGENT_SPEC_START_ROUTE_TWICE) else entry = to
                    } else {
                        edges.plain += JsonObject(mapOf("from" to JsonPrimitive(fromStep!!.nodeId), "to" to JsonPrimitive(to)))
                    }
                    return@forEachIndexed
                }
                if (fromStep == null) {
                    issue(path, AgentSpecMessage.AGENT_SPEC_START_ROUTE_BY_VALUE)
                    return@forEachIndexed
                }
                val type = obj.string("type") ?: "value"
                if (type !in CONDITION_TYPES) {
                    issue(path + "type", AgentSpecMessage.AGENT_SPEC_ROUTE_TYPE_INVALID, "allowed" to CONDITION_TYPES.joinToString(", "),
                        stepId = fromStep.specId, field = "routes")
                }
                // A tool loop routes on the step's tool calls and a Route step on its paths' keys;
                // neither names a key of its own.
                val key = obj.string("route").takeIf { type != "rules" && type != "approval" }
                if (key == null && type != "tool_route" && type != "rules" && type != "approval") {
                    issue(path, AgentSpecMessage.AGENT_SPEC_ROUTE_KEY_MISSING, stepId = fromStep.specId, field = "routes")
                }
                val values = (obj["routes"] as? JsonObject) ?: JsonObject(obj.filterKeys { it !in ROUTE_KEYS })
                val routes = linkedMapOf<String, JsonElement>()
                values.forEach { (value, t) ->
                    target((t as? JsonPrimitive)?.contentOrNull, path, from, value, fromStep)?.let { routes[value] = JsonPrimitive(it) }
                }
                edges.conditional += JsonObject(
                    linkedMapOf<String, JsonElement>("from" to JsonPrimitive(fromStep.nodeId)) +
                        (key?.let { mapOf("condition_key" to JsonPrimitive(it)) } ?: emptyMap()) +
                        mapOf("condition_type" to JsonPrimitive(type), "routes" to JsonObject(routes))
                )
            }
            if (entry == null) {
                issue(listOf("routes"), AgentSpecMessage.AGENT_SPEC_ENTRY_MISSING, field = "routes")
                return null
            }
            return entry!! to edges
        }

        /** A top-level LLM step that lists tools gets its tool loop back. */
        private fun wireToolLoops(edges: Edges) {
            val inFlow = steps.flatMap { flowMembers(it.type, it.config) }.toSet()
            steps.toList().forEach { step ->
                val tools = step.config["tools"] as? JsonArray ?: return@forEach
                if (tools.isEmpty() || step.nodeId in inFlow || GraphNodeTypes.kinds[step.type] != "llm") return@forEach
                val own = edges.conditional.filter { it.string("from") == step.nodeId }
                if (own.any { it.string("condition_type") == "tool_route" }) return@forEach
                if (own.isNotEmpty()) {
                    issue(routePaths.firstOrNull { it.first == step.specId }?.second ?: step.path,
                        AgentSpecMessage.AGENT_SPEC_TOOL_STEP_ROUTED_BY_VALUE, "stepId" to step.specId, stepId = step.specId, field = "routes")
                    return@forEach
                }
                val next = edges.plain.firstOrNull { it.string("from") == step.nodeId }?.string("to") ?: END_NODE
                val names = steps.map { it.name }.toSet()
                val name = generateSequence(1) { it + 1 }.map { if (it == 1) "Tools" else "Tools $it" }.first { it !in names }
                val loop = SpecStep(step.specId, "__t${steps.count { it.loopOf != null } + 1}", TOOL_EXECUTOR_NODE_TYPE, name,
                    JsonObject(mapOf("tools" to JsonArray(emptyList()))), step.path, loopOf = step.specId)
                steps += loop
                edges.plain.removeAll { it.string("from") == step.nodeId }
                edges.plain += JsonObject(mapOf("from" to JsonPrimitive(loop.nodeId), "to" to JsonPrimitive(step.nodeId)))
                val answering = GraphDataFlow.writesAnswer(step.type, step.config)
                edges.conditional += JsonObject(linkedMapOf(
                    "from" to JsonPrimitive(step.nodeId),
                    "condition_key" to JsonPrimitive("tool_calls"),
                    "condition_type" to JsonPrimitive("tool_route"),
                    "routes" to JsonObject(linkedMapOf(
                        "builtin" to JsonPrimitive(loop.nodeId),
                        "caller" to JsonPrimitive(if (answering) END_NODE else next),
                        "none" to JsonPrimitive(next),
                    )),
                ))
            }
        }
    }

    private fun helperFrom(req: UpsertHelperRequest) = Helper(
        id = "",
        name = req.name.trim(),
        description = req.description.trim(),
        prompt = req.prompt?.trim()?.takeIf { it.isNotEmpty() },
        instructionId = req.instructionId,
        instructionVersion = req.instructionVersion?.takeIf { req.instructionId != null },
        vendor = req.vendor?.trim()?.takeIf { it.isNotEmpty() },
        model = req.model?.trim()?.takeIf { it.isNotEmpty() },
        tools = req.tools.map { it.trim() }.filter { it.isNotEmpty() }.distinct(),
        maxRounds = req.maxRounds,
        maxTurnTokens = req.maxTurnTokens,
    )

    /** How a spec names each built-in helper: its name ("general", "reviewer"), or its id. */
    private fun builtInIdsByRef(): Map<String, String> =
        helperService.builtIns.flatMap { listOf(slug(it.name, '-') to it.id, it.id to it.id) }.toMap()

    private fun builtInRefs(): Set<String> = builtInIdsByRef().keys

    companion object {
        const val SPEC_VERSION = 1
        const val MAX_SPEC_BYTES = 256 * 1024
        const val MAX_STEPS = 200
        private const val TAKE_BACK_ATTEMPTS = 3
        private const val TAKE_BACK_WAIT_MS = 200L
        private const val DEFAULT_MAX_ROUNDS = 10
        private const val START = "START"
        private const val END = "END"
        private const val END_NODE = "__end__"
        /** How an editor's step ids name a step's tool loop. */
        private const val LOOP_SUFFIX = "#tools"
        private val STEP_ID = Regex("^[A-Za-z][A-Za-z0-9_-]{0,63}$")
        private val NODE_TOKEN = Regex("""__[st]\d+""")
        private val TOP_KEYS = listOf("specVersion", "name", "category", "maxRounds", "inputName", "steps", "routes", "helpers", "instructions")
        private val TOP_LEVEL_KEY = mapOf("routes" to "routes", "maxRounds" to "maxRounds", "name" to "name", "category" to "category")
        private val HELPER_KEYS = listOf("id", "name", "whenToUse", "vendor", "model", "tools", "maxRounds", "maxTurnTokens", "prompt", "instruction", "instructionVersion")
        private val ROUTE_KEYS = setOf("from", "to", "route", "type", "routes")
        private val APPROVAL_STEP_KEYS = setOf("show", "send_back")
        private val CONDITION_TYPES = listOf("value", "bool", "list_empty", "tool_route", "rules", "approval")
        /** Codes whose own words (placeholders aside) say nodeId or '__end__', which a spec calls a step id and END. */
        private val SPEC_REWORDED_CODES by lazy {
            val placeholder = Regex("""\{[A-Za-z][A-Za-z0-9]*\}""")
            ALL_SERVER_MESSAGES.filter { m -> placeholder.replace(m.english, "").let { "nodeId" in it || "'$END_NODE'" in it } }
                .map { it.name }.toSet()
        }
        /** A folded Tools step's settings, by the form a step with its own `tools` takes them in. */
        private val STEP_FORMS = mapOf(
            "max_web_searches" to "maxWebSearches",
            "similarity_threshold" to "similarityThreshold",
            "max_tool_result_chars" to "maxToolResultChars",
            "max_web_searches_hard" to "maxWebSearchesHard",
        )
        /**
         * What a Tools step without a `tools` list runs: the built-ins enabled by default. generate_pdf
         * is explicit-only in the engine (UA-686), so a spec must name it.
         */
        private val UNLISTED_TOOLS_STEP_RUNS = listOf("web_search", "search_knowledge_base")

        /** The steps a For each or Loop step runs, or a Parallel step's branches, in order. */
        fun flowMembers(nodeType: String, config: JsonObject): List<String> = when (nodeType) {
            FOR_EACH_NODE_TYPE, LOOP_NODE_TYPE -> arrayOf(config["steps"]).mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
            PARALLEL_NODE_TYPE -> arrayOf(config["branches"]).flatMap { b -> arrayOf(b).mapNotNull { (it as? JsonPrimitive)?.contentOrNull } }
            else -> emptyList()
        }

        /**
         * "Fact checker" → "fact_checker" ('_') or "fact-checker" ('-'), at most
         * [MAX_SLUG_LENGTH] long so freeId's suffix still fits an import's 64.
         */
        fun slug(name: String, separator: Char): String {
            val s = name.lowercase().replace(Regex("[^a-z0-9]+"), separator.toString()).trim(separator)
            val id = if (s.isNotEmpty() && !s.first().isLetter()) "s$separator$s" else s
            return id.take(MAX_SLUG_LENGTH).trimEnd(separator)
        }

        private const val MAX_SLUG_LENGTH = 56

        private fun humanize(id: String) = id.replace(Regex("[_-]+"), " ").trim().replaceFirstChar { it.uppercase() }

        private fun freeId(base: String, taken: Set<String>, separator: Char): String =
            if (base !in taken) base else generateSequence(2) { it + 1 }.map { "$base$separator$it" }.first { it !in taken }

        private fun route(vararg pairs: Pair<String, String>) = JsonObject(linkedMapOf(*pairs.map { (k, v) -> k to JsonPrimitive(v) }.toTypedArray()))

        private fun objectOf(text: String?): JsonObject =
            text?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() } ?: JsonObject(emptyMap())

        private fun arrayOf(el: JsonElement?): List<JsonElement> = (el as? JsonArray).orEmpty()

        private fun JsonObject.string(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

        private fun JsonObject.int(key: String) = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
    }
}
