package com.genflowly.service

import com.genflowly.APPROVAL_NODE_TYPE
import com.genflowly.FOR_EACH_NODE_TYPE
import com.genflowly.LOOP_NODE_TYPE
import com.genflowly.PARALLEL_NODE_TYPE
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Swaps step ids for others (a client's temp ids for the ids a commit assigns,
 * a spec's internal ids for the editor's) only where an agent names a step.
 * Route labels, condition keys and every other value a step reads or writes
 * stay as written, even when one is spelled like an id being swapped. A blob
 * that isn't a JSON object comes back unchanged for validation to report.
 */
internal object AgentNodeIdRemap {

    private val json = Json { ignoreUnknownKeys = true }

    /**
     * [edges] with each id [idMap] names swapped in an edge's `from` and `to`,
     * and a conditional edge's `from` and its routes' targets.
     */
    fun edges(edges: String, idMap: Map<String, String>): String {
        if (idMap.isEmpty()) return edges
        val obj = parse(edges) ?: return edges
        fun id(el: JsonElement): JsonElement =
            (el as? JsonPrimitive)?.takeIf { it.isString }?.let { idMap[it.content] }?.let(::JsonPrimitive) ?: el
        fun JsonObject.swap(key: String, f: (JsonElement) -> JsonElement) = this[key]?.let { JsonObject(this + (key to f(it))) } ?: this
        fun JsonElement.eachEdge(f: (JsonObject) -> JsonObject) = (this as? JsonArray)?.let { a -> JsonArray(a.map { (it as? JsonObject)?.let(f) ?: it }) } ?: this
        val remapped = obj
            .swap("edges") { list -> list.eachEdge { it.swap("from", ::id).swap("to", ::id) } }
            .swap("conditional_edges") { list ->
                list.eachEdge { edge ->
                    edge.swap("from", ::id).swap("routes") { routes ->
                        (routes as? JsonObject)?.let { JsonObject(it.mapValues { (_, target) -> id(target) }) } ?: routes
                    }
                }
            }
        return if (remapped == obj) edges else remapped.toString()
    }

    /** [layout] with each id [idMap] names swapped among its `positions` keys, the only place it names steps. */
    fun layout(layout: String, idMap: Map<String, String>): String {
        if (idMap.isEmpty()) return layout
        val obj = parse(layout) ?: return layout
        val positions = obj["positions"] as? JsonObject ?: return layout
        if (positions.keys.none { it in idMap }) return layout
        return JsonObject(obj + ("positions" to JsonObject(positions.mapKeys { (id, _) -> idMap[id] ?: id }))).toString()
    }

    /**
     * A step's [config] with each id [idMap] names swapped where it lists
     * steps: a Parallel step's branches, a For each or Loop step's `steps`,
     * an Approval step's `show` and `send_back`.
     */
    fun config(nodeType: String, config: String, idMap: Map<String, String>): String {
        if (nodeType != PARALLEL_NODE_TYPE && nodeType != FOR_EACH_NODE_TYPE && nodeType != LOOP_NODE_TYPE &&
            nodeType != APPROVAL_NODE_TYPE || idMap.isEmpty()) return config
        val obj = parse(config) ?: return config
        if (nodeType == APPROVAL_NODE_TYPE) {
            return JsonObject(obj.mapValues { (key, value) ->
                if (key != "show" && key != "send_back") value
                else (value as? JsonPrimitive)?.contentOrNull?.let { JsonPrimitive(idMap[it] ?: it) } ?: value
            }).toString()
        }
        fun swap(steps: JsonArray) = JsonArray(steps.map { step ->
            (step as? JsonPrimitive)?.contentOrNull?.let { JsonPrimitive(idMap[it] ?: it) } ?: step
        })
        return if (nodeType == FOR_EACH_NODE_TYPE || nodeType == LOOP_NODE_TYPE) {
            val steps = obj["steps"] as? JsonArray ?: return config
            JsonObject(obj + ("steps" to swap(steps))).toString()
        } else {
            val branches = obj["branches"] as? JsonArray ?: return config
            JsonObject(obj + ("branches" to JsonArray(branches.map { (it as? JsonArray)?.let(::swap) ?: it }))).toString()
        }
    }

    private fun parse(text: String): JsonObject? = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull()
}
