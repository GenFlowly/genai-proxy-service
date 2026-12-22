package com.genflowly.service

import com.genflowly.APPROVAL_NODE_TYPE
import com.genflowly.FOR_EACH_NODE_TYPE
import com.genflowly.LOOP_NODE_TYPE
import com.genflowly.PARALLEL_NODE_TYPE
import com.genflowly.ROUTE_NODE_TYPE
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.CodingMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.invalidInput
import com.genflowly.messages.params
import com.genflowly.messages.requireInput
import com.genflowly.models.GraphNodeTypes
import com.genflowly.models.api.CodingLevel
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
 *  5. condition_type is bool, list_empty, value, tool_route or rules.
 *     condition_key must be non-blank (any state field or custom node
 *     output_key is legal — custom keys land in the runtime's scratch
 *     channel), except for tool_route and rules. condition_type
 *     bool/list_empty needs exactly true+false routes; "value" needs at
 *     least one route; "rules" starts only at a Route step (rule 22).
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
 *     (default 5), maxItems 1 to 100 (default 20), and a fixed list fits it;
 *     label, when set, is text.
 *     A step sits inside one Parallel or For each step at most.
 * 18–20. Every path to End writes the answer, Parallel branches write
 *     different keys, and a step reads only keys written before it on every
 *     path: see GraphDataFlow.
 * 21. The tools a step lists exist (built-in, or the owner's own active
 *     tools: an HTTP tool's name, an MCP connector's `<connector>_<tool>`),
 *     when the caller passes the names it knows. A name a changed step lists
 *     anew is an issue when the caller passes the steps' stored configs; a
 *     name the step already listed (a tool deleted or turned off since) is a
 *     warning, so the agent stays editable.
 *
 * Every issue is collected and reported at once, each on its step and field.
 *
 * 17. A Loop step lists the LLM or Memory steps one pass runs (the step
 *     rules of 16, except that a step may write the answer: passes run one
 *     after another, so the last pass's answer is the run's), an exit route
 *     {key, type: value | bool | list_empty,
 *     value for "value"} and maxPasses, 1 to 10. Its passes repeat without
 *     edges, so rule 6 still rejects every cycle in the edges but the tool
 *     loop. A step sits inside one Parallel, For each or Loop step at most.
 *
 * 22. A Route step lists its paths, each an id, a key, an op and (but for
 *     is_empty and is_not_empty) a value, a number for greater_than and
 *     less_than; ids are unique. It leads on through one rules edge whose
 *     routes are its path ids and __default__ (Otherwise), and nothing else.
 *
 * 23. A Coding agent step names a known coding agent (claude-code, codex or
 *     opencode) and a workspace; max_level, when set, is read, edit or
 *     edit_and_run, and time_limit_minutes 1 to 60 (default 30). It runs on
 *     the main path only: steps inside a Parallel, For each or Loop step
 *     can't pause for the Mac app (rules 15–17).
 * 24. An Approval step shows an LLM or Coding agent step that runs before
 *     it (`show`), optionally sends back to an LLM step at or before that one
 *     (`send_back`), and allows 1 to 5 rounds (`max_rounds`). It leads on only
 *     through one approval edge: "approved" and "not_approved", plus "changes"
 *     to its Send back step when it has one. That "changes" route is the only
 *     backward link a graph may hold (rule 6). Like a Coding agent step it
 *     pauses the run, so it can't go inside a flow step.
 * 25. "Ask before using" (`ask_before`, on a Tools step or an LLM step with its
 *     own tool list) names tools the step can call, other than ask_user (which
 *     already asks the person). A step inside a flow step can't pause, so it
 *     can't flag any.
 * 26. The run settings a changed step sets are in range: an LLM step's
 *     max_tokens 16 (OpenAI's gpt-5 family refuses fewer) to 200000,
 *     max_rounds 1 to 100, max_turn_tokens 0 to 2000000,
 *     compaction_threshold_tokens 1000 to 1000000, maxToolResultChars 500 to
 *     200000 and maxWebSearchesHard 1 to 20, its compaction_model and
 *     helper text; a Tools step's max_tool_result_chars 500 to 200000 and
 *     max_web_searches_hard 1 to 20; a Memory step's recall_recency_weight 0
 *     to 5 and recall_half_life_days 0.1 to 3650.
 */
object GraphValidationService {

    private val BOOLEAN_CONDITION_TYPES = setOf("bool", "list_empty")
    private val CONDITION_TYPES = listOf("bool", "list_empty", "value", "tool_route", "rules", "approval")
    private const val OTHERWISE = "__default__"
    private val ROUTE_OPS = listOf("is", "is_not", "contains", "not_contains", "is_empty", "is_not_empty", "greater_than", "less_than")
    private val ROUTE_OPS_WITHOUT_VALUE = setOf("is_empty", "is_not_empty")
    private val ROUTE_NUMBER_OPS = setOf("greater_than", "less_than")
    private const val CODING_KIND = GraphNodeTypes.CODING_KIND
    private val CODING_AGENTS = setOf("claude-code", "codex", "opencode")
    private val CODING_TIME_LIMIT_MINUTES = 1..60
    private const val APPROVED = "approved"
    private const val NOT_APPROVED = "not_approved"
    private const val CHANGES = "changes"
    private val APPROVAL_ROUNDS = 1..5

    private val jsonParser = Json { ignoreUnknownKeys = true }

    /** Rule 26, by step kind: the whole-number settings, the number settings and the text settings. */
    private val STEP_WHOLE_NUMBERS = mapOf(
        "llm" to mapOf(
            "max_tokens" to 16..200_000,
            "max_rounds" to 1..100,
            "max_turn_tokens" to 0..2_000_000,
            "compaction_threshold_tokens" to 1_000..1_000_000,
            "maxToolResultChars" to 500..200_000,
            "maxWebSearchesHard" to 1..20,
        ),
        "tools" to mapOf(
            "max_tool_result_chars" to 500..200_000,
            "max_web_searches_hard" to 1..20,
        ),
    )
    private val STEP_NUMBERS = mapOf(
        "memory" to mapOf(
            "recall_recency_weight" to 0.0..5.0,
            "recall_half_life_days" to 0.1..3650.0,
        ),
    )
    private val STEP_TEXTS = mapOf("llm" to listOf("compaction_model", "helper"))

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
        /** Each node's name, for the issues that name a step by it (its id when it has none). */
        nodeNames: Map<String, String> = emptyMap(),
        /** Each step's config before this change (none for a new agent); null keeps rule 21 to warnings. */
        storedConfigs: Map<String, String>? = null,
    ) {
        val result = check(nodeIds, nodeTypeById, entryPoint, edgesJson, maxIterations, name, isDefault, isOnlyGraph,
            nodePatchConfigs, nodeConfigs, requestVariables, toolNames, nodeNames, storedConfigs)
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
        nodeNames: Map<String, String> = emptyMap(),
        storedConfigs: Map<String, String>? = null,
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
        val nameOf = { id: String -> nodeNames[id]?.trim()?.takeIf { it.isNotEmpty() } ?: id }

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
        nodePatchConfigs.forEach { (id, config) -> validateStepSettings(id, GraphNodeTypes.kinds[types[id]], config, issues) }

        // Parse the edges blob once — all structural checks use it.
        val edgesObj = try {
            parseEdgesJson(edgesJson)
        } catch (e: IllegalArgumentException) {
            issues += ValidationIssue.of(null, "edges", e)
            return GraphDataFlow.Result(issues, emptyMap(), warnings)
        }

        collect(field = "entryPoint") { validateEntryPoint(entryPoint, nodeIdSet) }
        collect(field = "edges") { validateEdges(edgesObj, nodeIdSet) }
        collect(field = "edges") {
            edgesObj["conditional_edges"]?.jsonArray?.forEach { el ->
                val from = ((el as? JsonObject)?.get("from") as? JsonPrimitive)?.contentOrNull?.takeIf { it in nodeIdSet }
                collect(from, "edges") { validateConditionalEdge(el.jsonObject, nodeIdSet, types, nameOf) }
            }
        }
        collect(field = "edges") { validateCycleSafety(edgesObj) }
        val configs = nodeConfigs + nodePatchConfigs
        val branchEdges = validateFlowSteps(nodeIds, types, entryPoint, edgesObj, configs, issues)
        validateRouteSteps(nodeIds, types, edgesObj, configs, nameOf, issues)
        validateCodingSteps(nodeIds, types, configs, issues)
        validateApprovalSteps(nodeIds, types, edgesObj, configs, nameOf, issues)
        validateAskBefore(nodeIds, types, configs, nameOf, issues)
        collect(field = "edges") { validateReachability(entryPoint, nodeIdSet, edgesObj, branchEdges) }
        toolNames?.let { known ->
            validateTools(nodeIds, types, configs, known, nodePatchConfigs.keys, storedConfigs, issues, warnings)
        }

        // What each step reads needs a sound structure and every step's config to follow.
        if (issues.any { it.field in setOf("edges", "entryPoint", "nodeType") } || !configs.keys.containsAll(nodeIds)) {
            return GraphDataFlow.Result(issues, emptyMap(), warnings)
        }
        val parsed = configs.mapNotNull { (id, raw) ->
            runCatching { jsonParser.parseToJsonElement(raw) as? JsonObject }.getOrNull()?.let { id to it }
        }.toMap()
        val flow = GraphDataFlow.analyze(nodeIds, types, entryPoint, edgesObj, parsed, requestVariables, nameOf)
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
        changed: Set<String>,
        storedConfigs: Map<String, String>?,
        issues: MutableList<ValidationIssue>,
        warnings: MutableList<ValidationIssue>,
    ) {
        fun toolsOf(config: String?): List<String> =
            ((config?.let { runCatching { jsonParser.parseToJsonElement(it) as? JsonObject }.getOrNull() })?.get("tools") as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }.orEmpty()
        nodeIds.forEach { id ->
            val kind = GraphNodeTypes.kinds[nodeTypeById[id]]
            if (kind != "llm" && kind != "tools") return@forEach
            val listedBefore = storedConfigs?.let { toolsOf(it[id]).toSet() }
            toolsOf(configs[id]).filter { it !in known }.forEach { tool ->
                val issue = ValidationIssue.of(id, "tools", AgentMessage.AGENT_STEP_TOOL_UNKNOWN, params("stepId" to id, "tool" to tool))
                // The runtime skips a tool the owner has since deleted or turned off, and an
                // agent listing one must stay editable: only a name listed anew is refused.
                if (listedBefore != null && id in changed && tool !in listedBefore) issues += issue else warnings += issue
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

    /** Rule 26: each setting out of range is its own issue, on that setting. */
    private fun validateStepSettings(nodeId: String, kind: String?, config: String, issues: MutableList<ValidationIssue>) {
        val settings = runCatching { jsonParser.parseToJsonElement(config) as? JsonObject }.getOrNull() ?: return
        fun guard(setting: String, rule: () -> Unit) {
            try {
                rule()
            } catch (e: IllegalArgumentException) {
                issues += ValidationIssue.of(nodeId, setting, e)
            }
        }
        fun set(setting: String) = settings[setting]?.takeIf { it !is JsonNull }
        STEP_WHOLE_NUMBERS[kind].orEmpty().forEach { (setting, range) ->
            val value = set(setting) ?: return@forEach
            guard(setting) {
                val n = (value as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
                requireInput(
                    n != null && n in range, AgentMessage.AGENT_FLOW_SETTING_OUT_OF_RANGE,
                    "nodeId" to nodeId, "setting" to setting, "min" to range.first, "max" to range.last,
                )
            }
        }
        STEP_NUMBERS[kind].orEmpty().forEach { (setting, range) ->
            val value = set(setting) ?: return@forEach
            guard(setting) {
                val n = (value as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull
                requireInput(
                    n != null && n in range, AgentMessage.AGENT_STEP_SETTING_NUMBER_OUT_OF_RANGE,
                    "nodeId" to nodeId, "setting" to setting, "min" to plain(range.start), "max" to plain(range.endInclusive),
                )
            }
        }
        STEP_TEXTS[kind].orEmpty().forEach { setting ->
            val value = set(setting) ?: return@forEach
            guard(setting) {
                requireInput(
                    (value as? JsonPrimitive)?.isString == true,
                    AgentMessage.AGENT_STEP_SETTING_TEXT_INVALID, "nodeId" to nodeId, "setting" to setting,
                )
            }
        }
    }

    /** 0.1 as "0.1", 5.0 as "5". */
    private fun plain(n: Double): String = if (n % 1.0 == 0.0) n.toLong().toString() else n.toString()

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

    /** Rules 4–5: a conditional edge — structure, type, targets, and condition_key validity. */
    private fun validateConditionalEdge(
        cond: JsonObject,
        nodeIdSet: Set<String>,
        nodeTypeById: Map<String, String>,
        nameOf: (String) -> String,
    ) {
        val from = cond["from"]?.jsonPrimitive?.content
            ?: invalidInput(AgentMessage.AGENT_CONDITIONAL_EDGE_FROM_MISSING)
        requireInput(from in nodeIdSet, AgentMessage.AGENT_CONDITIONAL_EDGE_SOURCE_UNKNOWN, "from" to from)

        val conditionType = cond["condition_type"]?.jsonPrimitive?.contentOrNull ?: "bool"
        requireInput(
            conditionType in CONDITION_TYPES, AgentMessage.AGENT_CONDITIONAL_EDGE_TYPE_INVALID,
            "name" to nameOf(from), "conditionType" to conditionType, "allowed" to CONDITION_TYPES.joinToString(", ")
        )
        requireInput(
            conditionType != "rules" || nodeTypeById[from] == ROUTE_NODE_TYPE,
            AgentMessage.AGENT_RULES_EDGE_NOT_FROM_ROUTE, "name" to nameOf(from)
        )
        requireInput(
            conditionType != "approval" || nodeTypeById[from] == APPROVAL_NODE_TYPE,
            AgentMessage.AGENT_APPROVAL_EDGE_NOT_FROM_APPROVAL, "name" to nameOf(from)
        )
        // tool_route inspects state["tool_calls"], never a condition key —
        // the retrieval-server's router ignores the field entirely, so
        // demanding one here would reject an otherwise valid edge (its
        // runtime learned the same lesson; see _make_condition_router).
        // rules checks the keys its Route step's paths name, and approval
        // routes on the person's decision (rule 24).
        if (conditionType != "tool_route" && conditionType != "rules" && conditionType != "approval") {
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
        } else if (conditionType != "rules") {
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

    /** Rule 25. */
    private fun validateAskBefore(
        nodeIds: List<String>,
        nodeTypeById: Map<String, String>,
        configs: Map<String, String>,
        nameOf: (String) -> String,
        issues: MutableList<ValidationIssue>,
    ) {
        fun configOf(id: String) = configs[id]?.let { runCatching { jsonParser.parseToJsonElement(it) as? JsonObject }.getOrNull() }
        fun strings(el: JsonElement?) = (el as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
        val inFlow = nodeIds.filter { nodeTypeById[it] in setOf(FOR_EACH_NODE_TYPE, LOOP_NODE_TYPE, PARALLEL_NODE_TYPE) }
            .flatMap { flow ->
                val c = configOf(flow)
                strings(c?.get("steps")).orEmpty() + (c?.get("branches") as? JsonArray).orEmpty().flatMap { strings(it).orEmpty() }
            }.toSet()
        nodeIds.forEach { id ->
            val kind = GraphNodeTypes.kinds[nodeTypeById[id]]
            if (kind != "llm" && kind != "tools") return@forEach
            val config = configOf(id) ?: return@forEach
            val raw = config["ask_before"] ?: return@forEach
            val name = nameOf(id)
            fun guard(rule: () -> Unit) {
                try {
                    rule()
                } catch (e: IllegalArgumentException) {
                    issues += ValidationIssue.of(id, "config", e)
                }
            }
            val flagged = strings(raw)
            if (flagged == null || flagged.size != (raw as JsonArray).size) {
                guard { invalidInput(AgentMessage.AGENT_ASK_BEFORE_INVALID, "name" to name) }
                return@forEach
            }
            if (flagged.isEmpty()) return@forEach
            guard { requireInput(id !in inFlow, AgentMessage.AGENT_ASK_BEFORE_IN_FLOW_STEP, "name" to name) }
            val listed = strings(config["tools"])
            flagged.forEach { tool ->
                guard {
                    requireInput(tool != "ask_user", AgentMessage.AGENT_ASK_BEFORE_NOT_ALLOWED, "name" to name, "tool" to tool)
                    requireInput(listed == null || tool in listed, AgentMessage.AGENT_ASK_BEFORE_NOT_LISTED, "name" to name, "tool" to tool)
                }
            }
        }
    }

    /** Rule 24. */
    private fun validateApprovalSteps(
        nodeIds: List<String>,
        nodeTypeById: Map<String, String>,
        edgesObj: JsonObject,
        configs: Map<String, String>,
        nameOf: (String) -> String,
        issues: MutableList<ValidationIssue>,
    ) {
        val approvals = nodeIds.filter { nodeTypeById[it] == APPROVAL_NODE_TYPE }
        if (approvals.isEmpty()) return
        val plain = (edgesObj["edges"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
        val conditional = (edgesObj["conditional_edges"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
        fun from(edge: JsonObject) = (edge["from"] as? JsonPrimitive)?.contentOrNull
        // Which steps run before a step: every step it can be reached from, the
        // Send back routes left out (they're the way back, not the way there).
        val into = mutableMapOf<String, MutableSet<String>>()
        buildAdjacency(edgesObj, includeToolRoutes = true).forEach { (src, targets) ->
            targets.forEach { into.getOrPut(it) { mutableSetOf() } += src }
        }
        conditional.filter { (it["condition_type"] as? JsonPrimitive)?.contentOrNull == "approval" }.forEach { edge ->
            val src = from(edge) ?: return@forEach
            ((edge["routes"] as? JsonObject)?.get(CHANGES) as? JsonPrimitive)?.contentOrNull?.let { into[it]?.remove(src) }
        }
        fun before(id: String): Set<String> {
            val seen = mutableSetOf<String>()
            val stack = ArrayDeque(into[id].orEmpty())
            while (stack.isNotEmpty()) {
                val next = stack.removeLast()
                if (next != id && seen.add(next)) stack.addAll(into[next].orEmpty())
            }
            return seen
        }
        fun kind(id: String?) = GraphNodeTypes.kinds[nodeTypeById[id]]

        approvals.forEach { aid ->
            val name = nameOf(aid)
            fun guard(field: String, rule: () -> Unit) {
                try {
                    rule()
                } catch (e: IllegalArgumentException) {
                    issues += ValidationIssue.of(aid, field, e)
                }
            }
            val config = configs[aid]?.let { runCatching { jsonParser.parseToJsonElement(it) as? JsonObject }.getOrNull() }
            fun text(key: String) = (config?.get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
            val earlier = before(aid)
            val show = text("show")
            val sendBack = text("send_back")
            guard("config") {
                requireInput(show != null, AgentMessage.AGENT_APPROVAL_SHOW_MISSING, "name" to name)
                requireInput(show in earlier, AgentMessage.AGENT_APPROVAL_SHOW_NOT_EARLIER, "name" to name)
                requireInput(kind(show) == "llm" || kind(show) == CODING_KIND, AgentMessage.AGENT_APPROVAL_SHOW_NO_RESPONSE, "name" to name)
            }
            if (sendBack != null && show != null) guard("config") {
                requireInput(
                    sendBack in earlier && kind(sendBack) == "llm" && (sendBack == show || sendBack in (show?.let(::before) ?: emptySet())),
                    AgentMessage.AGENT_APPROVAL_SEND_BACK_INVALID, "name" to name
                )
            }
            config?.get("max_rounds")?.let { rounds -> guard("config") {
                val n = (rounds as? JsonPrimitive)?.takeUnless { it.isString }?.intOrNull
                requireInput(n != null && n in APPROVAL_ROUNDS, AgentMessage.AGENT_APPROVAL_ROUNDS_INVALID, "name" to name)
            } }

            val own = conditional.filter { from(it) == aid }
            val routes = own.singleOrNull()?.takeIf { (it["condition_type"] as? JsonPrimitive)?.contentOrNull == "approval" }
                ?.get("routes") as? JsonObject
            if (plain.any { from(it) == aid } || routes == null ||
                !routes.keys.containsAll(setOf(APPROVED, NOT_APPROVED)) || !setOf(APPROVED, NOT_APPROVED, CHANGES).containsAll(routes.keys)) {
                issues += ValidationIssue.of(aid, "edges", AgentMessage.AGENT_APPROVAL_EDGES_INVALID, params("name" to name))
                return@forEach
            }
            val changesTo = (routes[CHANGES] as? JsonPrimitive)?.contentOrNull
            if (changesTo != sendBack) {
                issues += ValidationIssue.of(aid, "edges", AgentMessage.AGENT_APPROVAL_CHANGES_ROUTE_MISMATCH, params("name" to name))
            }
        }
    }

    /** Rule 23. */
    private fun validateCodingSteps(
        nodeIds: List<String>,
        nodeTypeById: Map<String, String>,
        configs: Map<String, String>,
        issues: MutableList<ValidationIssue>,
    ) {
        nodeIds.filter { GraphNodeTypes.kinds[nodeTypeById[it]] == CODING_KIND }.forEach { id ->
            fun guard(field: String, rule: () -> Unit) {
                try {
                    rule()
                } catch (e: IllegalArgumentException) {
                    issues += ValidationIssue.of(id, field, e)
                }
            }
            val config = configs[id]?.let { runCatching { jsonParser.parseToJsonElement(it) as? JsonObject }.getOrNull() }
                ?: JsonObject(emptyMap())
            fun text(key: String) = (config[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
            guard("agent") {
                val agent = text("agent")
                requireInput(agent in CODING_AGENTS, CodingMessage.CODING_AGENT_UNKNOWN_AGENT, "nodeId" to id, "agent" to agent.orEmpty())
            }
            guard("workspace") { requireInput(!text("workspace").isNullOrBlank(), CodingMessage.CODING_AGENT_NO_WORKSPACE, "nodeId" to id) }
            config["max_level"]?.takeIf { it !is JsonNull }?.let { level ->
                guard("max_level") {
                    val code = (level as? JsonPrimitive)?.takeIf { it.isString }?.content
                    requireInput(CodingLevel.fromCode(code) != null, CodingMessage.CODING_AGENT_MAX_LEVEL_INVALID,
                        "nodeId" to id, "level" to (code ?: level.toString()))
                }
            }
            config["time_limit_minutes"]?.takeIf { it !is JsonNull }?.let { limit ->
                guard("time_limit_minutes") {
                    val minutes = (limit as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
                    requireInput(
                        minutes != null && minutes in CODING_TIME_LIMIT_MINUTES, AgentMessage.AGENT_FLOW_SETTING_OUT_OF_RANGE,
                        "nodeId" to id, "setting" to "time_limit_minutes",
                        "min" to CODING_TIME_LIMIT_MINUTES.first, "max" to CODING_TIME_LIMIT_MINUTES.last,
                    )
                }
            }
        }
    }

    /** Rule 22. */
    private fun validateRouteSteps(
        nodeIds: List<String>,
        nodeTypeById: Map<String, String>,
        edgesObj: JsonObject,
        configs: Map<String, String>,
        nameOf: (String) -> String,
        issues: MutableList<ValidationIssue>,
    ) {
        val plain = (edgesObj["edges"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
        val conditional = (edgesObj["conditional_edges"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
        fun text(o: JsonObject, key: String) = (o[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
        fun from(edge: JsonObject) = (edge["from"] as? JsonPrimitive)?.contentOrNull
        fun type(edge: JsonObject) = (edge["condition_type"] as? JsonPrimitive)?.contentOrNull ?: "bool"

        nodeIds.filter { nodeTypeById[it] == ROUTE_NODE_TYPE }.forEach { rid ->
            val name = nameOf(rid)
            fun guard(field: String, rule: () -> Unit) {
                try {
                    rule()
                } catch (e: IllegalArgumentException) {
                    issues += ValidationIssue.of(rid, field, e)
                }
            }
            val config = configs[rid]?.let { runCatching { jsonParser.parseToJsonElement(it) as? JsonObject }.getOrNull() }
            val paths = config?.get("paths") as? JsonArray
            guard("config") { requireInput(!paths.isNullOrEmpty(), AgentMessage.AGENT_ROUTE_PATHS_MISSING, "name" to name) }
            val ids = mutableSetOf<String>()
            paths.orEmpty().forEachIndexed { i, el -> guard("config") {
                val path = el as? JsonObject
                    ?: invalidInput(AgentMessage.AGENT_ROUTE_PATH_ID_MISSING, "name" to name, "index" to i + 1)
                val id = text(path, "id")?.takeIf { it.isNotBlank() }
                    ?: invalidInput(AgentMessage.AGENT_ROUTE_PATH_ID_MISSING, "name" to name, "index" to i + 1)
                requireInput(id != OTHERWISE, AgentMessage.AGENT_ROUTE_PATH_ID_RESERVED, "name" to name, "index" to i + 1)
                requireInput(ids.add(id), AgentMessage.AGENT_ROUTE_PATH_ID_DUPLICATE, "name" to name, "path" to id)
                val at = arrayOf<Pair<String, Any?>>("name" to name, "path" to id)
                requireInput(!text(path, "key").isNullOrBlank(), AgentMessage.AGENT_ROUTE_PATH_KEY_MISSING, *at)
                val op = text(path, "op").orEmpty()
                requireInput(op in ROUTE_OPS, AgentMessage.AGENT_ROUTE_PATH_OP_INVALID, *at,
                    "op" to op, "allowed" to ROUTE_OPS.joinToString(", "))
                if (op in ROUTE_OPS_WITHOUT_VALUE) return@guard
                val value = (path["value"] as? JsonPrimitive)?.takeUnless { it is JsonNull }?.content?.takeIf { it.isNotBlank() }
                    ?: invalidInput(AgentMessage.AGENT_ROUTE_PATH_VALUE_MISSING, *at)
                requireInput(
                    op !in ROUTE_NUMBER_OPS || value.trim().toDoubleOrNull()?.isFinite() == true,
                    AgentMessage.AGENT_ROUTE_PATH_VALUE_NOT_NUMBER, *at, "value" to value
                )
            } }

            val own = conditional.filter { from(it) == rid }
            if (plain.any { from(it) == rid } || own.size > 1 || own.any { type(it) != "rules" }) {
                issues += ValidationIssue.of(rid, "edges", AgentMessage.AGENT_ROUTE_EDGES_INVALID, params("name" to name))
                return@forEach
            }
            val routes = own.singleOrNull()?.get("routes") as? JsonObject
            if (routes?.containsKey(OTHERWISE) != true) {
                issues += ValidationIssue.of(rid, "edges", AgentMessage.AGENT_ROUTE_OTHERWISE_MISSING, params("name" to name))
            }
            if (paths.isNullOrEmpty()) return@forEach
            val labels = routes?.keys.orEmpty() - OTHERWISE
            labels.filter { it !in ids }.forEach {
                issues += ValidationIssue.of(rid, "edges", AgentMessage.AGENT_ROUTE_PATH_UNKNOWN, params("name" to name, "path" to it))
            }
            ids.filter { it !in labels }.forEach {
                issues += ValidationIssue.of(rid, "edges", AgentMessage.AGENT_ROUTE_PATH_UNCONNECTED, params("name" to name, "path" to it))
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
     * runtime's recursion limit (maxIterations) bounds it regardless. So is an
     * Approval step's "changes" route back to its Send back step: the person
     * ends that loop, within the step's rounds (rule 24).
     */
    private fun validateCycleSafety(edgesObj: JsonObject) {
        requireInput(
            !hasDirectedCycle(buildAdjacency(edgesObj, includeToolRoutes = false)),
            AgentMessage.AGENT_GRAPH_HAS_CYCLE
        )
    }

    /**
     * Adjacency over plain + conditional edges, "__end__" targets excluded.
     * With [includeToolRoutes] false, tool_route conditional edges and Approval
     * steps' "changes" routes are skipped (cycle detection only — reachability
     * must still traverse them).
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
            cond["routes"]?.jsonObject?.forEach { (label, routeVal) ->
                if (!includeToolRoutes && conditionType == "approval" && label == CHANGES) return@forEach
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
            requireInput(kind != CODING_KIND, CodingMessage.CODING_AGENT_IN_FLOW_STEP, *at)
            requireInput(nodeTypeById[id] != APPROVAL_NODE_TYPE, AgentMessage.AGENT_APPROVAL_IN_FLOW_STEP, *at)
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
            // Branches run side by side and can't share one answer, whether a step names it or a
            // GENERATION step writes it by default; a Loop's passes run one after another.
            requireInput(
                nodeTypeById[flowId] == "LOOP" || !GraphDataFlow.writesAnswer(nodeTypeById[id], stepConfig),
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
            config["label"]?.takeIf { it !is JsonNull }?.let { label ->
                requireInput(
                    (label as? JsonPrimitive)?.isString == true, AgentMessage.AGENT_STEP_SETTING_TEXT_INVALID,
                    "nodeId" to fid, "setting" to "label",
                )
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
