package com.genflowly.service

import com.genflowly.messages.AgentMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.invalidInput
import com.genflowly.messages.requireInput
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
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
    ) {
        val nodeIdSet = nodeIds.toSet()

        validateName(name)
        validateMaxIterations(maxIterations)
        validateIsDefault(isDefault, isOnlyGraph)
        validateNodeConfigs(nodePatchConfigs)

        // Parse the edges blob once — all structural checks use it.
        val edgesObj = parseEdgesJson(edgesJson)

        validateEntryPoint(entryPoint, nodeIdSet)
        validateEdges(edgesObj, nodeIdSet)
        validateConditionalEdges(edgesObj, nodeIdSet)
        validateCycleSafety(edgesObj)
        validateReachability(entryPoint, nodeIdSet, edgesObj)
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

    /** Rule 9: every patched node config must be valid JSON. */
    private fun validateNodeConfigs(nodePatchConfigs: Map<String, String>) {
        nodePatchConfigs.forEach { (nodeId, config) ->
            try {
                jsonParser.parseToJsonElement(config)
            } catch (e: Exception) {
                throw InvalidInputException(AgentMessage.AGENT_NODE_CONFIG_INVALID_JSON, mapOf("nodeId" to nodeId), e)
            }
        }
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
    ) {
        val adjacency = buildAdjacency(edgesObj)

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

    // ── Helpers ───────────────────────────────────────────────────────────────

    private fun parseEdgesJson(edgesJson: String): JsonObject {
        return try {
            jsonParser.parseToJsonElement(edgesJson).jsonObject
        } catch (e: Exception) {
            throw InvalidInputException(AgentMessage.AGENT_EDGES_INVALID_JSON, cause = e)
        }
    }
}
