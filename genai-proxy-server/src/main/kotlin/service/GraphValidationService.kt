package com.genflowly.service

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
                val message = e.message ?: "Invalid agent."
                issues += ValidationIssue(stepId ?: stepIdIn(message), field, message)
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
            warnings += ValidationIssue(id, "nodeType",
                "Node '$id' has node type '$type', which is no longer offered; it runs as an LLM step.")
            "GENERATION"
        }
        nodePatchConfigs.forEach { (id, config) -> collect(id, "config") { validateNodeConfigs(mapOf(id to config)) } }

        // Parse the edges blob once — all structural checks use it.
        val edgesObj = try {
            parseEdgesJson(edgesJson)
        } catch (e: IllegalArgumentException) {
            issues += ValidationIssue(null, "edges", e.message ?: "edges is not valid JSON.")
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
                    warnings += ValidationIssue(id, "vendor",
                        "Step '$id' judges answers from ${vendors.joinToString(" and ") { vendorLabel(it) }} on " +
                            "${vendorLabel(vendor)}, one of them. A vendor none of the answers used judges more fairly.")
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
                if (tool !in known) warnings += ValidationIssue(id, "tools", "Step '$id' lists tool '$tool', which doesn't exist.")
            }
        }
    }

    // ── Individual rule implementations ──────────────────────────────────────

    /** Rule 10: name must be non-blank when provided. */
    private fun validateName(name: String?) {
        if (name != null) {
            require(name.isNotBlank()) { "Agent name must not be blank." }
        }
    }

    /** Rule 8: maxIterations must be in [1, 100]. */
    private fun validateMaxIterations(maxIterations: Int) {
        require(maxIterations in 1..100) {
            "maxIterations must be between 1 and 100 (got $maxIterations)."
        }
    }

    /** Rule 11: cannot unset isDefault when this is the customer's only graph. */
    private fun validateIsDefault(isDefault: Boolean?, isOnlyGraph: Boolean) {
        if (isDefault == false && isOnlyGraph) {
            throw IllegalArgumentException(
                "Cannot set isDefault to false — this is the customer's only graph. " +
                "At least one graph must remain the default."
            )
        }
    }

    /** Rule 9: every patched node config must be valid JSON; rule 13: its temperature, when set, is 0–2. */
    private fun validateNodeConfigs(nodePatchConfigs: Map<String, String>) {
        nodePatchConfigs.forEach { (nodeId, config) ->
            val parsed = try {
                jsonParser.parseToJsonElement(config)
            } catch (e: Exception) {
                throw IllegalArgumentException(
                    "Node '$nodeId' has an invalid config (not valid JSON): ${e.message}"
                )
            }
            (parsed as? JsonObject)?.get("temperature")?.let { validateTemperature(nodeId, it) }
            (parsed as? JsonObject)?.get("output")?.let { if (it !is JsonNull) validateOutputFields(nodeId, it, "output") }
        }
    }

    private val outputKeyPattern = Regex("^[A-Za-z_][A-Za-z0-9_]*$")
    private val outputTypes = setOf("text", "number", "list", "choice")

    private fun validateOutputFields(nodeId: String, value: JsonElement, at: String) {
        val fields = value as? JsonArray
        require(fields != null && fields.isNotEmpty()) { "Node '$nodeId': $at must be a non-empty list of fields." }
        val keys = mutableSetOf<String>()
        fields.forEachIndexed { i, element ->
            val where = "$at[$i]"
            val field = element as? JsonObject ?: throw IllegalArgumentException("Node '$nodeId': $where must be a field object.")
            fun text(name: String): String? = (field[name] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
            val key = text("key")
            require(key != null && outputKeyPattern.matches(key)) {
                "Node '$nodeId': $where needs a key of letters, digits and '_' (not starting with a digit)."
            }
            require(keys.add(key)) { "Node '$nodeId': $at has the key '$key' twice." }
            require(!text("label").isNullOrEmpty()) { "Node '$nodeId': $at.$key needs a label." }
            val type = text("type")
            require(type in outputTypes) {
                "Node '$nodeId': $at.$key has type '$type'; use one of ${outputTypes.joinToString(", ")}."
            }
            if (type == "choice") {
                val choices = field["choices"] as? JsonArray
                require(choices != null && choices.isNotEmpty() && choices.all { (it as? JsonPrimitive)?.isString == true }) {
                    "Node '$nodeId': $at.$key is a choice and needs a list of choices."
                }
            }
            if (type == "list") {
                field["fields"]?.takeIf { it !is JsonNull }?.let { validateOutputFields(nodeId, it, "$at.$key.fields") }
            }
        }
    }

    private fun validateTemperature(nodeId: String, value: JsonElement) {
        if (value is JsonNull) return
        val number = (value as? JsonPrimitive)?.takeUnless { it.isString }?.doubleOrNull
        require(number != null && number in 0.0..2.0) {
            "Node '$nodeId': temperature must be a number from 0 to 2 (got $value)."
        }
    }

    /** Rule 1: entryPoint must be a known nodeId. */
    private fun validateEntryPoint(entryPoint: String, nodeIdSet: Set<String>) {
        require(entryPoint in nodeIdSet) {
            "entryPoint '$entryPoint' is not in the graph's nodeIds."
        }
    }

    /** Rules 2–3: standard (non-conditional) edges. */
    private fun validateEdges(edgesObj: JsonObject, nodeIdSet: Set<String>) {
        edgesObj["edges"]?.jsonArray?.forEach { el ->
            val edge = el.jsonObject
            val from = edge["from"]?.jsonPrimitive?.content
                ?: throw IllegalArgumentException("Edge is missing 'from' field.")
            val to = edge["to"]?.jsonPrimitive?.content
                ?: throw IllegalArgumentException("Edge is missing 'to' field.")

            require(from in nodeIdSet) { "Edge 'from' references unknown nodeId '$from'." }
            require(to in nodeIdSet || to == "__end__") {
                "Edge 'to' references unknown nodeId '$to' (use '__end__' to terminate)."
            }
        }
    }

    /** Rules 4–5: conditional edges — structure, targets, and condition_key validity. */
    private fun validateConditionalEdges(edgesObj: JsonObject, nodeIdSet: Set<String>) {
        edgesObj["conditional_edges"]?.jsonArray?.forEach { el ->
            val cond = el.jsonObject

            val from = cond["from"]?.jsonPrimitive?.content
                ?: throw IllegalArgumentException("Conditional edge is missing 'from' field.")
            require(from in nodeIdSet) {
                "Conditional edge 'from' references unknown nodeId '$from'."
            }

            val conditionType = cond["condition_type"]?.jsonPrimitive?.content ?: "bool"
            // tool_route inspects state["tool_calls"], never a condition key —
            // the retrieval-server's router ignores the field entirely, so
            // demanding one here would reject an otherwise valid edge (its
            // runtime learned the same lesson; see _make_condition_router).
            if (conditionType != "tool_route") {
                val conditionKey = cond["condition_key"]?.jsonPrimitive?.content
                    ?: throw IllegalArgumentException("Conditional edge is missing 'condition_key'.")
                require(conditionKey.isNotBlank()) {
                    "Conditional edge from '$from' has a blank condition_key."
                }
            }

            val routes = cond["routes"]?.jsonObject
                ?: throw IllegalArgumentException(
                    "Conditional edge from '$from' is missing 'routes' map."
                )
            if (conditionType in BOOLEAN_CONDITION_TYPES) {
                require(routes.keys == setOf("true", "false")) {
                    "Conditional edge from '$from' ($conditionType) must have exactly " +
                    "'true' and 'false' routes."
                }
            } else {
                require(routes.isNotEmpty()) {
                    "Conditional edge from '$from' needs at least one route."
                }
            }
            routes.values.forEach { routeVal ->
                val target = routeVal.jsonPrimitive.content
                require(target in nodeIdSet || target == "__end__") {
                    "Conditional edge route target '$target' is unknown (use a nodeId or '__end__')."
                }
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
        require(!hasDirectedCycle(buildAdjacency(edgesObj, includeToolRoutes = false))) {
            "This graph contains a cycle. Loops are only supported through a " +
            "TOOL_EXECUTOR node's tool_route edges, which terminate when the " +
            "model stops calling tools."
        }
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
            throw IllegalArgumentException(
                "The following nodes are unreachable from entryPoint '$entryPoint': " +
                unreachable.joinToString() + ". " +
                "Connect them to the graph or remove them via the graph-node API."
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
                val message = e.message ?: "Invalid step."
                issues += ValidationIssue(stepIdIn(message) ?: flowId, "config", message)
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

        fun flowName(flowId: String): String = when (nodeTypeById[flowId]) {
            "FOR_EACH" -> "For each"
            "LOOP" -> "Loop"
            else -> "Parallel"
        }

        fun checkStep(id: String, flowId: String, where: String, toolsAllowed: Boolean) {
            require(id in nodeIds) { "$where names unknown step '$id'." }
            require(id != flowId && id != entryPoint) { "$where can't hold '$id'." }
            val previous = owner.put(id, flowId)
            require(previous == null) {
                if (previous == flowId || nodeTypeById[previous] == nodeTypeById[flowId] && nodeTypeById[flowId] == "PARALLEL")
                    "Step '$id' is in more than one Parallel branch."
                else "Step '$id' is inside both '$previous' and '$flowId'."
            }
            val kind = GraphNodeTypes.kinds[nodeTypeById[id]]
            require(kind == "llm" || kind == "memory") {
                "$where holds LLM and Memory steps only ('$id' is ${nodeTypeById[id]})."
            }
            require(id !in withEdges && id !in targeted) {
                "$where: '$id' has edges of its own; the ${flowName(flowId)} step sets " +
                    if (nodeTypeById[flowId] == "LOOP") "the order of its steps." else "a branch's order."
            }
            val stepConfig = configOf(id)
            require((stepConfig?.get("output_key") as? JsonPrimitive)?.content != "generated_response") {
                "$where: '$id' writes the answer; steps inside a branch write their own keys."
            }
            val tools = strings(stepConfig?.get("tools")).orEmpty()
            require(toolsAllowed || tools.isEmpty()) {
                "$where: '$id' calls tools; steps inside a branch can't call tools yet."
            }
            require("spawn_agent" !in tools) {
                "$where: '$id' uses helpers; steps inside a For each or Loop step can't yet."
            }
            // Its pause would run every branch again when the person replies.
            require("ask_user" !in tools) {
                "$where: '$id' asks the person; only steps outside a For each, Parallel or Loop step can."
            }
        }

        fun chain(flowId: String, steps: List<String>) {
            implied.getOrPut(flowId) { mutableListOf() }.add(steps.first())
            steps.zipWithNext { a, b -> implied.getOrPut(a) { mutableListOf() }.add(b) }
        }

        fun intIn(el: JsonElement?, range: IntRange, default: Int, what: String): Int {
            if (el == null || el is JsonNull) return default
            val value = (el as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
            require(value != null && value in range) { "$what must be a whole number from ${range.first} to ${range.last}." }
            return value
        }

        nodeIds.filter { nodeTypeById[it] == "FOR_EACH" }.forEach { fid -> guard(fid) {
            val where = "Node '$fid'"
            val config = configOf(fid)
            val steps = strings(config?.get("steps"))
            require(config != null && !steps.isNullOrEmpty() && steps.all { !it.isNullOrBlank() }) {
                "$where: a For each step lists the steps each branch runs."
            }
            val items = config["items"]?.takeIf { it !is JsonNull }
            val itemsFrom = config["itemsFrom"]?.takeIf { it !is JsonNull }
            require((items == null) != (itemsFrom == null)) {
                "$where: a For each step runs over a fixed list of items or itemsFrom a key, one of the two."
            }
            require(items == null || items is JsonArray) { "$where: items is a list." }
            require(itemsFrom == null || (itemsFrom as? JsonPrimitive)?.takeIf { it.isString }?.content?.isNotBlank() == true) {
                "$where: itemsFrom names the key that holds the list."
            }
            val saves = (config["saves"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            require(saves != null && outputKeyPattern.matches(saves) && saves != "generated_response") {
                "$where: saves names the key its results go to (letters, digits and _), never the answer."
            }
            intIn(config["maxParallel"], 1..10, 5, "$where: maxParallel")
            val maxItems = intIn(config["maxItems"], 1..100, 20, "$where: maxItems")
            require(items == null || (items as JsonArray).size <= maxItems) {
                "$where has ${(items as JsonArray).size} items; it runs at most $maxItems."
            }
            config["blind"]?.takeIf { it !is JsonNull }?.let { blind ->
                val key = (blind as? JsonPrimitive)?.takeIf { it.isString }?.content
                require(key != null && outputKeyPattern.matches(key) && key != "generated_response" && key != saves) {
                    "$where: blind names the key its shuffled results without their items go to (letters, digits and _), not saves."
                }
            }
            config["minKeyedVendors"]?.takeIf { it !is JsonNull }?.let {
                val vendors = (items as? JsonArray)?.count { item -> (item as? JsonObject)?.get("vendor") != null } ?: 0
                require(vendors > 0) { "$where: minKeyedVendors needs a fixed list of items that name their vendor." }
                intIn(it, 1..10, 1, "$where: minKeyedVendors")
            }
            val ids = steps.map { it!! }
            ids.forEach { checkStep(it, fid, where, toolsAllowed = true) }
            chain(fid, ids)
        } }

        nodeIds.filter { nodeTypeById[it] == "LOOP" }.forEach { lid -> guard(lid) {
            val where = "Node '$lid'"
            val config = configOf(lid)
            val steps = strings(config?.get("steps"))
            require(config != null && !steps.isNullOrEmpty() && steps.all { !it.isNullOrBlank() }) {
                "$where: a Loop step lists the steps each pass runs."
            }
            val exit = config["exit"] as? JsonObject
            require(exit != null) { "$where: a Loop step needs an exit route." }
            val key = (exit["key"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            require(!key.isNullOrBlank()) { "$where: the exit route names the key it checks." }
            val type = (exit["type"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: "value"
            require(type in setOf("value", "bool", "list_empty")) {
                "$where: the exit route's type is value, bool or list_empty (got $type)."
            }
            val value = exit["value"]
            require(type != "value" || value is JsonPrimitive && value.isString ||
                value is JsonArray && value.isNotEmpty() && value.all { it is JsonPrimitive && it.isString }) {
                "$where: an exit route by value names the value (or values) that end the loop."
            }
            require(config["maxPasses"] != null && config["maxPasses"] !is JsonNull) { "$where: a Loop step needs a pass cap (maxPasses)." }
            intIn(config["maxPasses"], 1..10, 1, "$where: maxPasses")
            val ids = steps.map { it!! }
            ids.forEach { checkStep(it, lid, where, toolsAllowed = true) }
            chain(lid, ids)
        } }

        nodeIds.filter { nodeTypeById[it] == "PARALLEL" }.forEach { pid -> guard(pid) {
            val config = configOf(pid)
            val branches = (config?.get("branches") as? JsonArray)?.map { strings(it) }
            require(branches != null && branches.size >= 2 && branches.all { b -> !b.isNullOrEmpty() && b.all { it != null } }) {
                "Node '$pid': a Parallel step needs two or more branches, each a list of step ids."
            }
            val join = strings(config["join"])
            require(!join.isNullOrEmpty() && join.all { !it.isNullOrBlank() }) {
                "Node '$pid': a Parallel step names the keys its join waits for."
            }
            branches.forEachIndexed { i, branch ->
                val steps = branch!!.map { it!! }
                steps.forEach { checkStep(it, pid, "Node '$pid' branch ${i + 1}", toolsAllowed = false) }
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
            throw IllegalArgumentException(
                "edges is not valid JSON: ${e.message}"
            )
        }
    }
}
