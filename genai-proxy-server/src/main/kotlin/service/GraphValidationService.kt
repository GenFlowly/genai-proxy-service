package com.genflowly.service

import com.genflowly.messages.AgentMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.invalidInput
import com.genflowly.messages.params
import com.genflowly.messages.requireInput
import com.genflowly.models.GraphNodeTypes
import com.genflowly.models.api.ValidationIssue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * Stateless validator for LangGraph agent (graph + node) structural invariants.
 *
 * All checks run in-process against the *merged* (post-patch) state and throw
 * [IllegalArgumentException] with a descriptive message on the first violation.
 * The activity layer maps these to HTTP 400 Bad Request.
 *
 * Rules enforced (numbered to match the implementation plan):
 *  1. entryPoint must be in nodeIds.
 *  2. Every edge `from` must be in nodeIds.
 *  3. Every edge `to` must be in nodeIds or "__end__".
 *  4. Every conditional edge `from` must be in nodeIds; every route target must
 *     be in nodeIds or "__end__".
 *  5. condition_key must be non-blank (any state field or custom node
 *     output_key is legal — custom keys land in the runtime's scratch
 *     channel). condition_type bool/list_empty needs exactly true+false
 *     routes; "value" needs at least one route.
 *  6. Cycle safety: directed cycles (over plain and conditional edges) are
 *     rejected — the reflection node that provided a cycle-exit signal was
 *     removed with the pipeline-era nodes. Cycles closed only through
 *     tool_route conditional edges are exempt: the tool loop terminates by
 *     construction (no tool calls → "none"/"caller" route), with the graph's
 *     maxIterations recursion limit as backstop.
 *  7. Every nodeId is reachable from the entryPoint.
 *  8. maxIterations in [1, 100].
 *  9. Node config must be valid JSON when provided.
 * 10. name must be non-blank when provided.
 * 11. isDefault=false guard when there is only one graph.
 * 12. A new node's type is in the shared allowed list ([GraphNodeTypes]). Only
 *     new nodes are checked (GraphService.validateTempIds and the node
 *     endpoints): a stored node of a removed type still runs as an LLM step, so
 *     an agent holding one can still be edited.
 * 13. A node config's temperature, when set, is a number from 0 to 2.
 * 14. A node config's output contract, when set, is a list of fields with a
 *     key, a label and a type (text, number, list, choice); a choice lists its
 *     choices; a list may hold fields of its own; keys are unique per level.
 * 15. A Parallel step has two or more branches of existing LLM or Memory
 *     steps and names the keys its join waits for. A step sits in one branch
 *     at most, isn't the entry point, has no edges of its own (the Parallel
 *     step orders it), doesn't write the answer and calls no tools. Its
 *     implied edges count for reachability (rule 7).
 * 16. A For each step lists the LLM or Memory steps each branch runs (the
 *     same step rules as 15, except its LLM steps may call tools other than
 *     helpers), takes either a fixed list of items or itemsFrom a key, and
 *     names the key it saves its results to. maxParallel is 1 to 10
 *     (default 5), maxItems 1 to 100 (default 20), and a fixed list fits it.
 *     A step sits inside one Parallel or For each step at most.
 * 18–20. Every path to End writes the answer, Parallel branches write
 *     different keys, and a step reads only keys written before it on every
 *     path: see GraphDataFlow.
 * 21. The tools a step lists exist (built-in, or the owner's own), when the
 *     caller passes the names it knows.
 *
 * Every issue is collected and reported at once, each on its step and field.
 *
 * 17. A Loop step lists the LLM or Memory steps one pass runs (the step
 *     rules of 16), an exit route {key, type: value | bool | list_empty,
 *     value for "value"} and maxPasses, 1 to 10. Its passes repeat without
 *     edges, so rule 6 still rejects every cycle in the edges but the tool
 *     loop. A step sits inside one Parallel, For each or Loop step at most.
 */
object GraphValidationService {

    private val BOOLEAN_CONDITION_TYPES = setOf("bool", "list_empty")

    private val jsonParser = Json { ignoreUnknownKeys = true }

    // ── Public API ────────────────────────────────────────────────────────────

    /**
     * Validate a proposed agent update.
     *
     * @param nodeIds          The current (unchanged) nodeIds of the graph.
     * @param nodeTypeById     Map of nodeId → nodeType for all nodes in the graph.
     * @param entryPoint       The merged entryPoint (after applying the patch).
     * @param edgesJson        The merged edges JSON string (after applying the patch).
     * @param maxIterations    The merged maxIterations value.
     * @param name             The merged name (null if unchanged, validated only if non-null).
     * @param isDefault        Whether the agent is being set as default.
     * @param isOnlyGraph      True when the customer has exactly one graph.
     * @param nodePatchConfigs Map of nodeId → proposed config JSON (only patched nodes).
     */
    fun validateAgentUpdate(
        nodeIds: List<String>,
        nodeTypeById: Map<String, String>,
        entryPoint: String,
        edgesJson: String,
        maxIterations: Int,
        name: String?,
        isDefault: Boolean?,
        isOnlyGraph: Boolean,
        nodePatchConfigs: Map<String, String>,
        /** Every node's config (patches applied), for rules that read other nodes. */
        nodeConfigs: Map<String, String> = emptyMap(),
        /** True for an agent that runs for a request type: it also reads that request's variables. */
        requestVariables: Boolean = false,
        /** Tool names that exist for the owner; null skips rule 21. */
        toolNames: Set<String>? = null,
    ) {
        val result = check(nodeIds, nodeTypeById, entryPoint, edgesJson, maxIterations, name, isDefault, isOnlyGraph,
            nodePatchConfigs, nodeConfigs, requestVariables, toolNames)
        if (result.issues.isNotEmpty()) throw GraphValidationException(result.issues)
    }

    /** Every issue with the agent (none when it is valid), and what each step can read. */
    fun check(
        nodeIds: List<String>,
        nodeTypeById: Map<String, String>,
        entryPoint: String,
        edgesJson: String,
        maxIterations: Int,
        name: String?,
        isDefault: Boolean?,
        isOnlyGraph: Boolean,
        nodePatchConfigs: Map<String, String>,
        nodeConfigs: Map<String, String> = emptyMap(),
        requestVariables: Boolean = false,
        toolNames: Set<String>? = null,
    ): GraphDataFlow.Result {
        val issues = mutableListOf<ValidationIssue>()
        val warnings = mutableListOf<ValidationIssue>()
        fun collect(stepId: String? = null, field: String? = null, rule: () -> Unit) {
            try {
                rule()
            } catch (e: IllegalArgumentException) {
                issues += ValidationIssue.of(stepId ?: stepIdIn(e.message.orEmpty()), field, e)
            }
        }
        val nodeIdSet = nodeIds.toSet()

        collect(field = "name") { validateName(name) }
        collect(field = "maxIterations") { validateMaxIterations(maxIterations) }
        collect(field = "isDefault") { validateIsDefault(isDefault, isOnlyGraph) }
        // Rule 12 rejects a new node's type before this runs. A stored node of a
        // removed type runs as an LLM step, so it is a warning and the other rules read it as one.
        val types = nodeTypeById.mapValues { (id, type) ->
            if (GraphNodeTypes.kinds[type] != null) return@mapValues type
            warnings += ValidationIssue.of(id, "nodeType", AgentMessage.AGENT_NODE_TYPE_RETIRED,
                params("nodeId" to id, "nodeType" to type))
            "GENERATION"
        }
        nodePatchConfigs.forEach { (id, config) -> collect(id, "config") { validateNodeConfigs(mapOf(id to config)) } }

        // Parse the edges blob once — all structural checks use it.
        val edgesObj = try {
            parseEdgesJson(edgesJson)
        } catch (e: IllegalArgumentException) {
            issues += ValidationIssue.of(null, "edges", e)
            return GraphDataFlow.Result(issues, emptyMap(), warnings)
        }

        collect(field = "entryPoint") { validateEntryPoint(entryPoint, nodeIdSet) }
        collect(field = "edges") { validateEdges(edgesObj, nodeIdSet) }
        collect(field = "edges") { validateConditionalEdges(edgesObj, nodeIdSet) }
        collect(field = "edges") { validateCycleSafety(edgesObj) }
        val configs = nodeConfigs + nodePatchConfigs
        val branchEdges = validateFlowSteps(nodeIds, types, entryPoint, edgesObj, configs, issues)
        collect(field = "edges") { validateReachability(entryPoint, nodeIdSet, edgesObj, branchEdges) }
        toolNames?.let { known -> validateTools(nodeIds, types, configs, known, warnings) }

        // What each step reads needs a sound structure and every step's config to follow.
        if (issues.any { it.field in setOf("edges", "entryPoint", "nodeType") } || !configs.keys.containsAll(nodeIds)) {
            return GraphDataFlow.Result(issues, emptyMap(), warnings)
        }
        val parsed = configs.mapNotNull { (id, raw) ->
            runCatching { jsonParser.parseToJsonElement(raw) as? JsonObject }.getOrNull()?.let { id to it }
        }.toMap()
        val flow = GraphDataFlow.analyze(nodeIds, types, entryPoint, edgesObj, parsed, requestVariables)
        return GraphDataFlow.Result(issues + flow.issues, flow.readableKeys, warnings + judgeWarnings(nodeIds, types, parsed))
    }

    private val VENDOR_LABELS = mapOf(
        "openai" to "OpenAI", "anthropic" to "Anthropic", "gemini" to "Google Gemini", "xai" to "xAI",
        "mistral" to "Mistral", "moonshot" to "Moonshot", "deepseek" to "DeepSeek",
    )
    private val LEGACY_VENDORS = mapOf("OPENAI" to "openai", "CLAUDE" to "anthropic", "GEMINI" to "gemini")

    private fun vendorOf(raw: String?): String? =
        raw?.trim()?.takeIf { it.isNotEmpty() && !it.contains('{') }?.let { LEGACY_VENDORS[it.uppercase()] ?: it.lowercase() }

    private fun vendorLabel(vendor: String): String = VENDOR_LABELS[vendor] ?: vendor.replaceFirstChar { it.uppercase() }

    /**
     * A step that reads the results of a For each over vendors, on one of
     * those vendors: it judges answers its own vendor wrote.
     */
    private fun judgeWarnings(
        nodeIds: List<String>,
        nodeTypeById: Map<String, String>,
        configs: Map<String, JsonObject>,
    ): List<ValidationIssue> {
        val warnings = mutableListOf<ValidationIssue>()
        nodeIds.filter { nodeTypeById[it] == "FOR_EACH" }.forEach { fid ->
            val config = configs[fid] ?: return@forEach
            val vendors = (config["items"] as? JsonArray).orEmpty()
                .mapNotNull { vendorOf(((it as? JsonObject)?.get("vendor") as? JsonPrimitive)?.contentOrNull) }
                .distinct()
            if (vendors.size < 2) return@forEach
            val inner = (config["steps"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.toSet()
            val keys = listOfNotNull(
                (config["saves"] as? JsonPrimitive)?.contentOrNull,
                (config["blind"] as? JsonPrimitive)?.contentOrNull,
            )
            nodeIds.filter { it != fid && it !in inner && GraphNodeTypes.kinds[nodeTypeById[it]] == "llm" }.forEach { id ->
                val step = configs[id] ?: return@forEach
                val template = (step["input_template"] as? JsonPrimitive)?.contentOrNull ?: ""
                val reads = keys.any { k -> Regex("\\{" + Regex.escape(k) + "[.}]").containsMatchIn(template) }
                val vendor = vendorOf((step["vendor"] as? JsonPrimitive)?.contentOrNull)
                if (reads && vendor != null && vendor in vendors) {
                    warnings += ValidationIssue.of(id, "vendor", AgentMessage.AGENT_STEP_JUDGES_OWN_VENDOR, params(
                        "stepId" to id,
                        "vendors" to vendors.joinToString(" and ") { vendorLabel(it) },
                        "vendor" to vendorLabel(vendor),
                    ))
                }
            }
        }
        return warnings
    }

    private val stepIdPattern = Regex("""^(?:Node|Step) '([^']+)'""")

    private fun stepIdIn(message: String): String? = stepIdPattern.find(message)?.groupValues?.get(1)

    /** Rule 21. */
    private fun validateTools(
        nodeIds: List<String>,
        nodeTypeById: Map<String, String>,
        configs: Map<String, String>,
        known: Set<String>,
        warnings: MutableList<ValidationIssue>,
    ) {
        nodeIds.forEach { id ->
            val kind = GraphNodeTypes.kinds[nodeTypeById[id]]
            if (kind != "llm" && kind != "tools") return@forEach
            val config = configs[id]?.let { runCatching { jsonParser.parseToJsonElement(it) as? JsonObject }.getOrNull() }
            (config?.get("tools") as? JsonArray)?.forEach { el ->
                val tool = (el as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return@forEach
                // A warning, not an issue: the runtime skips a tool the owner has since deleted,
                // and an agent listing one must stay editable.
                if (tool !in known) {
                    warnings += ValidationIssue.of(id, "tools", AgentMessage.AGENT_STEP_TOOL_UNKNOWN, params("stepId" to id, "tool" to tool))
                }
            }
        }
    }

    // ── Individual rule implementations ──────────────────────────────────────

    /** Rule 10: name must be non-blank when provided. */
    private fun validateName(name: String?) {
        if (name != null) {
            requireInput(name.isNotBlank(), AgentMessage.AGENT_RENAME_BLANK)
        }
    }

    /** Rule 8: maxIterations must be in [1, 100]. */
    private fun validateMaxIterations(maxIterations: Int) {
        requireInput(maxIterations in 1..100, AgentMessage.AGENT_MAX_ITERATIONS_OUT_OF_RANGE, "maxIterations" to maxIterations)
    }

    /** Rule 11: cannot unset isDefault when this is the customer's only graph. */
    private fun validateIsDefault(isDefault: Boolean?, isOnlyGraph: Boolean) {
        if (isDefault == false && isOnlyGraph) {
            invalidInput(AgentMessage.AGENT_ONLY_GRAPH_MUST_STAY_DEFAULT)
        }
    }

    /** Rule 9: every patched node config must be valid JSON; rule 13: its temperature, when set, is 0–2. */
    private fun validateNodeConfigs(nodePatchConfigs: Map<String, String>) {
        nodePatchConfigs.forEach { (nodeId, config) ->
            val parsed = try {
                jsonParser.parseToJsonElement(config)
            } catch (e: Exception) {
                throw InvalidInputException(AgentMessage.AGENT_NODE_CONFIG_INVALID_JSON, mapOf("nodeId" to nodeId), e)
            }
            (parsed as? JsonObject)?.get("temperature")?.let { validateTemperature(nodeId, it) }
            (parsed as? JsonObject)?.get("output")?.let { if (it !is JsonNull) validateOutputFields(nodeId, it, "output") }
        }
    }

    private val outputKeyPattern = Regex("^[A-Za-z_][A-Za-z0-9_]*$")
    private val outputTypes = setOf("text", "number", "list", "choice")

    private fun validateOutputFields(nodeId: String, value: JsonElement, at: String) {
        val fields = (value as? JsonArray)?.takeIf { it.isNotEmpty() }
            ?: invalidInput(AgentMessage.AGENT_OUTPUT_FIELDS_EMPTY, "nodeId" to nodeId, "path" to at)
        val keys = mutableSetOf<String>()
        fields.forEachIndexed { i, element ->
            val where = "$at[$i]"
            val field = element as? JsonObject
                ?: invalidInput(AgentMessage.AGENT_OUTPUT_FIELD_NOT_OBJECT, "nodeId" to nodeId, "path" to where)
            fun text(name: String): String? = (field[name] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
            val key = text("key")?.takeIf { outputKeyPattern.matches(it) }
                ?: invalidInput(AgentMessage.AGENT_OUTPUT_FIELD_KEY_INVALID, "nodeId" to nodeId, "path" to where)
            requireInput(keys.add(key), AgentMessage.AGENT_OUTPUT_FIELD_KEY_DUPLICATE, "nodeId" to nodeId, "path" to at, "key" to key)
            requireInput(!text("label").isNullOrEmpty(), AgentMessage.AGENT_OUTPUT_FIELD_LABEL_MISSING, "nodeId" to nodeId, "path" to "$at.$key")
            val type = text("type")
            requireInput(
                type in outputTypes, AgentMessage.AGENT_OUTPUT_FIELD_TYPE_INVALID,
                "nodeId" to nodeId, "path" to "$at.$key", "type" to type, "allowed" to outputTypes.joinToString(", ")
            )
            if (type == "choice") {
                val choices = field["choices"] as? JsonArray
                requireInput(
                    choices != null && choices.isNotEmpty() && choices.all { (it as? JsonPrimitive)?.isString == true },
                    AgentMessage.AGENT_OUTPUT_FIELD_CHOICES_MISSING, "nodeId" to nodeId, "path" to "$at.$key"
                )
            }
            if (type == "list") {
                field["fields"]?.takeIf { it !is JsonNull }?.let { validateOutputFields(nodeId, it, "$at.$key.fields") }
            }
        }
    }

    private fun validateTemperature(nodeId: String, value: JsonElement) {
        if (value is JsonNull) return
        val number = (value as? JsonPrimitive)?.takeUnless { it.isString }?.doubleOrNull
        requireInput(number != null && number in 0.0..2.0, AgentMessage.AGENT_NODE_TEMPERATURE_INVALID, "nodeId" to nodeId, "value" to value)
    }

    /** Rule 1: entryPoint must be a known nodeId. */
    private fun validateEntryPoint(entryPoint: String, nodeIdSet: Set<String>) {
        requireInput(entryPoint in nodeIdSet, AgentMessage.AGENT_ENTRY_POINT_UNKNOWN, "entryPoint" to entryPoint)
    }

    /** Rules 2–3: standard (non-conditional) edges. */
    private fun validateEdges(edgesObj: JsonObject, nodeIdSet: Set<String>) {
        edgesObj["edges"]?.jsonArray?.forEach { el ->
            val edge = el.jsonObject
            val from = edge["from"]?.jsonPrimitive?.content
                ?: invalidInput(AgentMessage.AGENT_EDGE_FROM_MISSING)
            val to = edge["to"]?.jsonPrimitive?.content
                ?: invalidInput(AgentMessage.AGENT_EDGE_TO_MISSING)

            requireInput(from in nodeIdSet, AgentMessage.AGENT_EDGE_SOURCE_UNKNOWN, "from" to from)
            requireInput(to in nodeIdSet || to == "__end__", AgentMessage.AGENT_EDGE_TARGET_UNKNOWN, "to" to to)
        }
    }

    /** Rules 4–5: conditional edges — structure, targets, and condition_key validity. */
    private fun validateConditionalEdges(edgesObj: JsonObject, nodeIdSet: Set<String>) {
        edgesObj["conditional_edges"]?.jsonArray?.forEach { el ->
            val cond = el.jsonObject

            val from = cond["from"]?.jsonPrimitive?.content
                ?: invalidInput(AgentMessage.AGENT_CONDITIONAL_EDGE_FROM_MISSING)
            requireInput(from in nodeIdSet, AgentMessage.AGENT_CONDITIONAL_EDGE_SOURCE_UNKNOWN, "from" to from)

            val conditionType = cond["condition_type"]?.jsonPrimitive?.content ?: "bool"
            // tool_route inspects state["tool_calls"], never a condition key —
            // the retrieval-server's router ignores the field entirely, so
            // demanding one here would reject an otherwise valid edge (its
            // runtime learned the same lesson; see _make_condition_router).
            if (conditionType != "tool_route") {
                val conditionKey = cond["condition_key"]?.jsonPrimitive?.content
                    ?: invalidInput(AgentMessage.AGENT_CONDITIONAL_EDGE_KEY_MISSING)
                requireInput(conditionKey.isNotBlank(), AgentMessage.AGENT_CONDITIONAL_EDGE_KEY_BLANK, "from" to from)
            }

            val routes = cond["routes"]?.jsonObject
                ?: invalidInput(AgentMessage.AGENT_CONDITIONAL_EDGE_ROUTES_MISSING, "from" to from)
            if (conditionType in BOOLEAN_CONDITION_TYPES) {
                requireInput(
                    routes.keys == setOf("true", "false"),
                    AgentMessage.AGENT_CONDITIONAL_EDGE_ROUTES_NOT_BOOLEAN,
                    "from" to from, "conditionType" to conditionType
                )
            } else {
                requireInput(routes.isNotEmpty(), AgentMessage.AGENT_CONDITIONAL_EDGE_ROUTES_EMPTY, "from" to from)
            }
            routes.values.forEach { routeVal ->
                val target = routeVal.jsonPrimitive.content
                requireInput(
                    target in nodeIdSet || target == "__end__",
                    AgentMessage.AGENT_CONDITIONAL_EDGE_TARGET_UNKNOWN,
                    "target" to target
                )
            }
        }
    }

    /**
     * Rule 6: Cycle safety.
     * Directed cycles over plain and conditional edges are rejected: the
     * RESPONSE_GENERATOR_WITH_REFLECTION node that wrote the cycle-exit signal
     * (`needs_more_context`) was removed along with the pipeline-era nodes, so
     * no node type can terminate such a loop any more. Acyclic branching,
     * multi-way or not, is fine.
     *
     * tool_route conditional edges are excluded from cycle detection: the
     * agent↔TOOL_EXECUTOR loop they close exits by construction once the model
     * stops emitting built-in tool calls (the "none"/"caller" routes), and the
     * runtime's recursion limit (maxIterations) bounds it regardless.
     */
    private fun validateCycleSafety(edgesObj: JsonObject) {
        requireInput(
            !hasDirectedCycle(buildAdjacency(edgesObj, includeToolRoutes = false)),
            AgentMessage.AGENT_GRAPH_HAS_CYCLE
        )
    }

    /**
     * Adjacency over plain + conditional edges, "__end__" targets excluded.
     * With [includeToolRoutes] false, tool_route conditional edges are skipped
     * (cycle detection only — reachability must still traverse them).
     */
    private fun buildAdjacency(
        edgesObj: JsonObject,
        includeToolRoutes: Boolean = true,
    ): Map<String, Set<String>> {
        val adjacency = mutableMapOf<String, MutableSet<String>>()
        edgesObj["edges"]?.jsonArray?.forEach { el ->
            val edge = el.jsonObject
            val from = edge["from"]?.jsonPrimitive?.content ?: return@forEach
            val to = edge["to"]?.jsonPrimitive?.content ?: return@forEach
            if (to != "__end__") adjacency.getOrPut(from) { mutableSetOf() }.add(to)
        }
        edgesObj["conditional_edges"]?.jsonArray?.forEach { el ->
            val cond = el.jsonObject
            val conditionType = cond["condition_type"]?.jsonPrimitive?.content ?: "bool"
            if (!includeToolRoutes && conditionType == "tool_route") return@forEach
            val from = cond["from"]?.jsonPrimitive?.content ?: return@forEach
            cond["routes"]?.jsonObject?.values?.forEach { routeVal ->
                val target = routeVal.jsonPrimitive.content
                if (target != "__end__") adjacency.getOrPut(from) { mutableSetOf() }.add(target)
            }
        }
        return adjacency
    }

    /** Iterative three-color DFS cycle detection. */
    private fun hasDirectedCycle(adjacency: Map<String, Set<String>>): Boolean {
        val visited = mutableSetOf<String>()
        val inStack = mutableSetOf<String>()

        fun dfs(start: String): Boolean {
            val stack = ArrayDeque<Pair<String, Iterator<String>>>()
            stack.addLast(start to (adjacency[start] ?: emptySet()).iterator())
            visited.add(start)
            inStack.add(start)
            while (stack.isNotEmpty()) {
                val (node, neighbours) = stack.last()
                if (neighbours.hasNext()) {
                    val next = neighbours.next()
                    if (next in inStack) return true
                    if (next !in visited) {
                        visited.add(next)
                        inStack.add(next)
                        stack.addLast(next to (adjacency[next] ?: emptySet()).iterator())
                    }
                } else {
                    stack.removeLast()
                    inStack.remove(node)
                }
            }
            return false
        }

        return adjacency.keys.any { it !in visited && dfs(it) }
    }

    /**
     * Rule 7: Every nodeId must be reachable from the entryPoint.
     * Uses a simple BFS over the combined edge set (regular + all conditional routes).
     */
    private fun validateReachability(
        entryPoint: String,
        nodeIdSet: Set<String>,
        edgesObj: JsonObject,
        impliedEdges: Map<String, List<String>> = emptyMap(),
    ) {
        val adjacency = buildAdjacency(edgesObj).mapValues { it.value.toMutableSet() }.toMutableMap()
        impliedEdges.forEach { (from, to) -> adjacency.getOrPut(from) { mutableSetOf() }.addAll(to) }

        // BFS from entryPoint
        val visited = mutableSetOf<String>()
        val queue = ArrayDeque<String>()
        queue.add(entryPoint)
        while (queue.isNotEmpty()) {
            val current = queue.removeFirst()
            if (visited.add(current)) {
                adjacency[current]?.forEach { neighbour ->
                    if (neighbour !in visited) queue.add(neighbour)
                }
            }
        }

        val unreachable = nodeIdSet - visited
        if (unreachable.isNotEmpty()) {
            invalidInput(
                AgentMessage.AGENT_NODES_UNREACHABLE,
                "entryPoint" to entryPoint, "nodeIds" to unreachable.joinToString()
            )
        }
    }

    /** Rules 15 and 16; returns each flow step's implied edges (to each branch's first step, then along it). */
    private fun validateFlowSteps(
        nodeIds: List<String>,
        nodeTypeById: Map<String, String>,
        entryPoint: String,
        edgesObj: JsonObject,
        configs: Map<String, String>,
        issues: MutableList<ValidationIssue>,
    ): Map<String, List<String>> {
        fun guard(flowId: String, block: () -> Unit) {
            try {
                block()
            } catch (e: IllegalArgumentException) {
                issues += ValidationIssue.of(stepIdIn(e.message.orEmpty()) ?: flowId, "config", e)
            }
        }
        fun configOf(id: String): JsonObject? = configs[id]?.let { runCatching { jsonParser.parseToJsonElement(it) as? JsonObject }.getOrNull() }
        fun strings(el: JsonElement?): List<String?>? = (el as? JsonArray)?.map { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
        val withEdges = buildSet {
            edgesObj["edges"]?.jsonArray?.forEach { el -> el.jsonObject["from"]?.jsonPrimitive?.content?.let(::add) }
            edgesObj["conditional_edges"]?.jsonArray?.forEach { el -> el.jsonObject["from"]?.jsonPrimitive?.content?.let(::add) }
        }
        val targeted = buildAdjacency(edgesObj).values.flatten().toSet()
        val implied = mutableMapOf<String, MutableList<String>>()
        val owner = mutableMapOf<String, String>()

        /** [branch] is the Parallel branch (from 1) the step is in; null inside a For each or Loop step. */
        fun checkStep(id: String, flowId: String, branch: Int?) {
            val at = listOfNotNull<Pair<String, Any?>>("nodeId" to flowId, "stepId" to id, branch?.let { "branch" to it }).toTypedArray()
            fun pick(inside: AgentMessage, inBranch: AgentMessage) = if (branch == null) inside else inBranch
            requireInput(id in nodeIds, pick(AgentMessage.AGENT_INNER_STEP_UNKNOWN, AgentMessage.AGENT_BRANCH_STEP_UNKNOWN), *at)
            requireInput(
                id != flowId && id != entryPoint,
                pick(AgentMessage.AGENT_INNER_STEP_NOT_ALLOWED, AgentMessage.AGENT_BRANCH_STEP_NOT_ALLOWED), *at
            )
            val previous = owner.put(id, flowId)
            if (previous != null) {
                if (previous == flowId || nodeTypeById[previous] == nodeTypeById[flowId] && nodeTypeById[flowId] == "PARALLEL")
                    invalidInput(AgentMessage.AGENT_STEP_IN_TWO_BRANCHES, "stepId" to id)
                else invalidInput(AgentMessage.AGENT_STEP_IN_TWO_FLOWS, "stepId" to id, "first" to previous, "second" to flowId)
            }
            val kind = GraphNodeTypes.kinds[nodeTypeById[id]]
            requireInput(
                kind == "llm" || kind == "memory",
                pick(AgentMessage.AGENT_INNER_STEP_TYPE_INVALID, AgentMessage.AGENT_BRANCH_STEP_TYPE_INVALID),
                *at, "nodeType" to nodeTypeById[id]
            )
            requireInput(id !in withEdges && id !in targeted, when (nodeTypeById[flowId]) {
                "FOR_EACH" -> AgentMessage.AGENT_FOR_EACH_STEP_HAS_EDGES
                "LOOP" -> AgentMessage.AGENT_LOOP_STEP_HAS_EDGES
                else -> AgentMessage.AGENT_BRANCH_STEP_HAS_EDGES
            }, *at)
            val stepConfig = configOf(id)
            requireInput(
                (stepConfig?.get("output_key") as? JsonPrimitive)?.content != "generated_response",
                pick(AgentMessage.AGENT_INNER_STEP_WRITES_ANSWER, AgentMessage.AGENT_BRANCH_STEP_WRITES_ANSWER), *at
            )
            val tools = strings(stepConfig?.get("tools")).orEmpty()
            requireInput(branch == null || tools.isEmpty(), AgentMessage.AGENT_BRANCH_STEP_CALLS_TOOLS, *at)
            requireInput("spawn_agent" !in tools, AgentMessage.AGENT_INNER_STEP_USES_HELPERS, *at)
            // Its pause would run every branch again when the person replies.
            requireInput("ask_user" !in tools, AgentMessage.AGENT_INNER_STEP_ASKS_PERSON, *at)
        }

        fun chain(flowId: String, steps: List<String>) {
            implied.getOrPut(flowId) { mutableListOf() }.add(steps.first())
            steps.zipWithNext { a, b -> implied.getOrPut(a) { mutableListOf() }.add(b) }
        }

        fun intIn(el: JsonElement?, range: IntRange, default: Int, nodeId: String, setting: String): Int {
            if (el == null || el is JsonNull) return default
            val value = (el as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
            if (value == null || value !in range) {
                invalidInput(AgentMessage.AGENT_FLOW_SETTING_OUT_OF_RANGE,
                    "nodeId" to nodeId, "setting" to setting, "min" to range.first, "max" to range.last)
            }
            return value
        }

        nodeIds.filter { nodeTypeById[it] == "FOR_EACH" }.forEach { fid -> guard(fid) {
            val config = configOf(fid)
            val steps = strings(config?.get("steps"))
            if (config == null || steps.isNullOrEmpty() || steps.any { it.isNullOrBlank() }) {
                invalidInput(AgentMessage.AGENT_FOR_EACH_STEPS_MISSING, "nodeId" to fid)
            }
            val items = config["items"]?.takeIf { it !is JsonNull }
            val itemsFrom = config["itemsFrom"]?.takeIf { it !is JsonNull }
            requireInput((items == null) != (itemsFrom == null), AgentMessage.AGENT_FOR_EACH_ITEMS_SOURCE, "nodeId" to fid)
            requireInput(items == null || items is JsonArray, AgentMessage.AGENT_FOR_EACH_ITEMS_NOT_LIST, "nodeId" to fid)
            requireInput(
                itemsFrom == null || (itemsFrom as? JsonPrimitive)?.takeIf { it.isString }?.content?.isNotBlank() == true,
                AgentMessage.AGENT_FOR_EACH_ITEMS_FROM_INVALID, "nodeId" to fid
            )
            val saves = (config["saves"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            requireInput(
                saves != null && outputKeyPattern.matches(saves) && saves != "generated_response",
                AgentMessage.AGENT_FOR_EACH_SAVES_INVALID, "nodeId" to fid
            )
            intIn(config["maxParallel"], 1..10, 5, fid, "maxParallel")
            val maxItems = intIn(config["maxItems"], 1..100, 20, fid, "maxItems")
            val itemCount = (items as? JsonArray)?.size ?: 0
            requireInput(itemCount <= maxItems, AgentMessage.AGENT_FOR_EACH_TOO_MANY_ITEMS, "nodeId" to fid, "count" to itemCount, "max" to maxItems)
            config["blind"]?.takeIf { it !is JsonNull }?.let { blind ->
                val key = (blind as? JsonPrimitive)?.takeIf { it.isString }?.content
                requireInput(
                    key != null && outputKeyPattern.matches(key) && key != "generated_response" && key != saves,
                    AgentMessage.AGENT_FOR_EACH_BLIND_INVALID, "nodeId" to fid
                )
            }
            config["minKeyedVendors"]?.takeIf { it !is JsonNull }?.let {
                val vendors = (items as? JsonArray)?.count { item -> (item as? JsonObject)?.get("vendor") != null } ?: 0
                requireInput(vendors > 0, AgentMessage.AGENT_FOR_EACH_KEYED_VENDORS_NEED_ITEMS, "nodeId" to fid)
                intIn(it, 1..10, 1, fid, "minKeyedVendors")
            }
            val ids = steps.map { it!! }
            ids.forEach { checkStep(it, fid, branch = null) }
            chain(fid, ids)
        } }

        nodeIds.filter { nodeTypeById[it] == "LOOP" }.forEach { lid -> guard(lid) {
            val config = configOf(lid)
            val steps = strings(config?.get("steps"))
            if (config == null || steps.isNullOrEmpty() || steps.any { it.isNullOrBlank() }) {
                invalidInput(AgentMessage.AGENT_LOOP_STEPS_MISSING, "nodeId" to lid)
            }
            val exit = config["exit"] as? JsonObject ?: invalidInput(AgentMessage.AGENT_LOOP_EXIT_MISSING, "nodeId" to lid)
            val key = (exit["key"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            requireInput(!key.isNullOrBlank(), AgentMessage.AGENT_LOOP_EXIT_KEY_MISSING, "nodeId" to lid)
            val type = (exit["type"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: "value"
            requireInput(
                type in setOf("value", "bool", "list_empty"),
                AgentMessage.AGENT_LOOP_EXIT_TYPE_INVALID, "nodeId" to lid, "type" to type
            )
            val value = exit["value"]
            requireInput(
                type != "value" || value is JsonPrimitive && value.isString ||
                    value is JsonArray && value.isNotEmpty() && value.all { it is JsonPrimitive && it.isString },
                AgentMessage.AGENT_LOOP_EXIT_VALUE_MISSING, "nodeId" to lid
            )
            requireInput(
                config["maxPasses"] != null && config["maxPasses"] !is JsonNull,
                AgentMessage.AGENT_LOOP_MAX_PASSES_MISSING, "nodeId" to lid
            )
            intIn(config["maxPasses"], 1..10, 1, lid, "maxPasses")
            val ids = steps.map { it!! }
            ids.forEach { checkStep(it, lid, branch = null) }
            chain(lid, ids)
        } }

        nodeIds.filter { nodeTypeById[it] == "PARALLEL" }.forEach { pid -> guard(pid) {
            val config = configOf(pid)
            val branches = (config?.get("branches") as? JsonArray)?.map { strings(it) }
            if (config == null || branches == null || branches.size < 2 ||
                branches.any { b -> b.isNullOrEmpty() || b.any { it == null } }) {
                invalidInput(AgentMessage.AGENT_PARALLEL_BRANCHES_INVALID, "nodeId" to pid)
            }
            val join = strings(config["join"])
            if (join.isNullOrEmpty() || join.any { it.isNullOrBlank() }) {
                invalidInput(AgentMessage.AGENT_PARALLEL_JOIN_MISSING, "nodeId" to pid)
            }
            branches.forEachIndexed { i, branch ->
                val steps = branch!!.map { it!! }
                steps.forEach { checkStep(it, pid, branch = i + 1) }
                chain(pid, steps)
            }
        } }
        return implied
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    private fun parseEdgesJson(edgesJson: String): JsonObject {
        return try {
            jsonParser.parseToJsonElement(edgesJson).jsonObject
        } catch (e: Exception) {
            throw InvalidInputException(AgentMessage.AGENT_EDGES_INVALID_JSON, cause = e)
        }
    }
}
