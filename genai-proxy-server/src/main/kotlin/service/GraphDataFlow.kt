package com.genflowly.service

import com.genflowly.ROUTE_NODE_TYPE
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.params
import com.genflowly.models.GraphNodeTypes
import com.genflowly.models.api.ReadableKey
import com.genflowly.models.api.ValidationIssue
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * What each step of an agent may read: the keys written before it on every
 * path (a must-analysis over the edges, through Parallel, For each and Loop
 * steps), and the rules that depend on it.
 *
 * 18. Every path to End passes a step that writes the answer.
 * 19. Parallel branches write different keys.
 * 20. A step reads ({key} in its input template, an exit route or a
 *     route's key, a Route step's paths, itemsFrom) only keys written
 *     before it on every path, or
 *     the run's own values. Inside an optional section ({?key}…{/key}) a key
 *     only needs some step to write it. {item…} is for steps inside a For
 *     each step. An agent that runs for a request type (not a conversation)
 *     also reads that request's variables, which no step writes, so a key no
 *     step writes passes there; {{name}} is always such a variable.
 */
object GraphDataFlow {

    const val ANSWER = "generated_response"

    /** Values every run has; these labelled ones are offered to authors. */
    private val builtinLabels = linkedMapOf("original_query" to "Prompt", "current_date" to "Today's date")

    /** Run values a template may read without a step writing them (the run state and computed values). */
    private val builtins = builtinLabels.keys + setOf(
        "query", "context", "chunks_text", "web_context", "rewritten_query", "customer_id", "client",
        "data_type", "request_source", "query_intent", "needs_rewrite", "llm_provider", "llm_model",
        "request_system_prompt", "memories_block", "web_search_answer", "turn_id", "agent_depth", "error",
        "loop_pass", "item_index",
    )
    private val writtenLabels = mapOf("memories" to "Memories", "human_response" to "Person's reply",
        "loop_capped" to "Loop hit its cap", "coding_result" to "Coding agent's answer",
        "approved" to "Approved text", "approval" to "Approval")

    private val placeholder = Regex("""\{(\w+(?:\.\w+)*)\}""")
    private val section = Regex("""\{\?(\w+)\}(.*?)\{/\1\}""", RegexOption.DOT_MATCHES_ALL)
    private val requestVariable = Regex("""\{\{\s*\w+\s*\}\}""")

    class Result(
        val issues: List<ValidationIssue>,
        val readableKeys: Map<String, List<ReadableKey>>,
        /** Worth a look but no reason to refuse the agent, e.g. a tool the owner has since deleted. */
        val warnings: List<ValidationIssue> = emptyList(),
    )

    private class Written(val key: String, val label: String, val sourceStepId: String?, val sourceType: String,
                          val fields: List<String> = emptyList())

    fun analyze(
        nodeIds: List<String>,
        nodeTypeById: Map<String, String>,
        entryPoint: String,
        edgesObj: JsonObject,
        configs: Map<String, JsonObject>,
        requestVariables: Boolean,
        /** A step's name, for the issues that name a step by it. */
        nameOf: (String) -> String = { it },
    ): Result {
        val issues = mutableListOf<ValidationIssue>()
        fun issue(stepId: String, field: String?, message: ServerMessage, vararg values: Pair<String, Any?>) {
            issues += ValidationIssue.of(stepId, field, message, params("stepId" to stepId, *values))
        }
        fun cfg(id: String) = configs[id] ?: JsonObject(emptyMap())
        fun str(o: JsonObject, k: String) = (o[k] as? JsonPrimitive)?.takeIf { it.isString }?.content
        fun strings(el: JsonElement?) = (el as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
        fun kind(id: String) = GraphNodeTypes.kinds[nodeTypeById[id]]

        // ── Flow steps and what sits inside them ────────────────────────────
        val branchesOf = nodeIds.filter { nodeTypeById[it] == "PARALLEL" }
            .associateWith { pid -> (cfg(pid)["branches"] as? JsonArray)?.map { strings(it) }.orEmpty() }
        val innerOf = nodeIds.filter { nodeTypeById[it] == "FOR_EACH" || nodeTypeById[it] == "LOOP" }
            .associateWith { strings(cfg(it)["steps"]) }
        val ownerOf = buildMap {
            branchesOf.forEach { (pid, branches) -> branches.flatten().forEach { put(it, pid) } }
            innerOf.forEach { (fid, steps) -> steps.forEach { put(it, fid) } }
        }
        val topLevel = nodeIds.filter { it !in ownerOf }

        // ── What each step writes ───────────────────────────────────────────
        fun stepWrites(id: String): List<Written> {
            val c = cfg(id)
            val type = nodeTypeById[id] ?: ""
            return when (kind(id)) {
                "llm" -> {
                    val fields = (c["output"] as? JsonArray)?.mapNotNull { it as? JsonObject }
                    if (!fields.isNullOrEmpty()) fields.mapNotNull { f ->
                        val key = str(f, "key") ?: return@mapNotNull null
                        Written(key, str(f, "label") ?: key, id, type,
                            (f["fields"] as? JsonArray)?.mapNotNull { (it as? JsonObject)?.let { n -> str(n, "key") } }.orEmpty())
                    } else {
                        listOfNotNull(outputKeyOf(type, c)?.let { Written(it, writtenLabels[it] ?: humanize(it), id, type) })
                    }
                }
                "memory" -> listOf(Written("memories", "Memories", id, type), Written("memories_block", "Memories", id, type))
                "human_input" -> (str(c, "output_key") ?: "human_response").let { listOf(Written(it, writtenLabels[it] ?: humanize(it), id, type)) }
                "coding" -> listOfNotNull(outputKeyOf(type, c)?.let { Written(it, writtenLabels[it] ?: humanize(it), id, type) })
                // The shown text, unchanged, once approved; and the decision itself.
                "approval" -> listOf(
                    Written("approved", writtenLabels.getValue("approved"), id, type),
                    Written("approval", writtenLabels.getValue("approval"), id, type, listOf("decision", "note", "round")),
                )
                else -> emptyList()
            }
        }

        fun nodeWrites(id: String): List<Written> = when (nodeTypeById[id]) {
            "PARALLEL" -> branchesOf[id].orEmpty().flatten().flatMap(::stepWrites)
            "FOR_EACH" -> {
                val saves = str(cfg(id), "saves") ?: id
                val last = innerOf[id].orEmpty().lastOrNull()
                val resultFields = last?.let { stepWrites(it).map(Written::key) }.orEmpty()
                // "blind": the results shuffled, labelled "Answer A"… without their items, and the key back to them.
                val blind = str(cfg(id), "blind")?.let { b ->
                    listOf(
                        Written(b, humanize(b), id, "FOR_EACH", listOf("label", "result") + resultFields.map { "result.$it" }),
                        Written("${b}_key", humanize("${b}_key"), id, "FOR_EACH"),
                    )
                }.orEmpty()
                listOf(Written(saves, humanize(saves), id, "FOR_EACH", listOf("item", "result", "error") + resultFields.map { "result.$it" })) + blind
            }
            "LOOP" -> innerOf[id].orEmpty().flatMap(::stepWrites) + Written("loop_capped", writtenLabels.getValue("loop_capped"), id, "LOOP")
            else -> stepWrites(id)
        }

        val writesOf = topLevel.associateWith { nodeWrites(it) }
        val writtenAnywhere = nodeIds.flatMap(::stepWrites).map(Written::key).toSet() +
            writesOf.values.flatten().map(Written::key)

        // ── Keys written on every path into each top-level step ─────────────
        val preds = mutableMapOf<String, MutableSet<String>>()
        val toEnd = mutableSetOf<String>()
        edgesObj["edges"]?.jsonArray?.forEach { el ->
            val e = el.jsonObject
            val from = e["from"]?.jsonPrimitive?.content ?: return@forEach
            val to = e["to"]?.jsonPrimitive?.content ?: return@forEach
            if (to == "__end__") toEnd += from else preds.getOrPut(to) { mutableSetOf() } += from
        }
        edgesObj["conditional_edges"]?.jsonArray?.forEach { el ->
            val c = el.jsonObject
            val from = c["from"]?.jsonPrimitive?.content ?: return@forEach
            c["routes"]?.jsonObject?.values?.forEach { route ->
                val to = route.jsonPrimitive.content
                if (to == "__end__") toEnd += from else preds.getOrPut(to) { mutableSetOf() } += from
            }
        }
        val universe = writtenAnywhere + builtins
        val inKeys = topLevel.associateWith { if (it == entryPoint) builtins.toSet() else universe }.toMutableMap()
        val outKeys = topLevel.associateWith { universe }.toMutableMap()
        var changed = true
        while (changed) {
            changed = false
            for (id in topLevel) {
                val incoming = if (id == entryPoint) builtins.toSet()
                else preds[id].orEmpty().filter { it in outKeys }.map { outKeys.getValue(it) }
                    .reduceOrNull { a, b -> a intersect b } ?: emptySet()
                val out = incoming + writesOf.getValue(id).map(Written::key)
                if (incoming != inKeys[id] || out != outKeys[id]) {
                    inKeys[id] = incoming; outKeys[id] = out; changed = true
                }
            }
        }

        // ── What every step can read, with where it came from ──────────────
        val sourceOf = mutableMapOf<String, Written>()
        writesOf.values.flatten().forEach { sourceOf.putIfAbsent(it.key, it) }
        nodeIds.flatMap(::stepWrites).forEach { sourceOf.putIfAbsent(it.key, it) }

        val readable = mutableMapOf<String, Set<String>>()
        val itemFields = mutableMapOf<String, List<String>>()
        topLevel.forEach { readable[it] = inKeys.getValue(it) }
        branchesOf.forEach { (pid, branches) ->
            branches.forEach { branch ->
                var seen = inKeys[pid].orEmpty()
                branch.forEach { step -> readable[step] = seen; seen = seen + stepWrites(step).map(Written::key) }
            }
        }
        innerOf.forEach { (fid, steps) ->
            var seen = inKeys[fid].orEmpty()
            if (nodeTypeById[fid] == "FOR_EACH") {
                seen = seen + "item"
                val c = cfg(fid)
                val fixed = (c["items"] as? JsonArray)?.flatMap { (it as? JsonObject)?.keys.orEmpty() }?.distinct()
                val from = str(c, "itemsFrom")?.let { sourceOf[it]?.fields }
                itemFields[fid] = fixed ?: from.orEmpty()
            }
            steps.forEach { step -> readable[step] = seen; seen = seen + stepWrites(step).map(Written::key) }
        }

        // ── Rule 20: reads ──────────────────────────────────────────────────
        fun checkRead(stepId: String, field: String, key: String, optional: Boolean, inForEach: Boolean) {
            val head = key.substringBefore('.')
            if (head == "item") {
                if (!inForEach) issue(stepId, field, AgentMessage.AGENT_STEP_READS_ITEM_OUTSIDE_FOR_EACH, "placeholder" to "{$key}")
                return
            }
            if (head in builtins) return
            val canRead = readable[stepId].orEmpty()
            when {
                head in canRead -> {}
                head in writtenAnywhere && optional -> {}
                head in writtenAnywhere -> issue(stepId, field, AgentMessage.AGENT_STEP_READS_BEFORE_WRITTEN, "key" to head)
                requestVariables -> {}
                else -> issue(stepId, field, AgentMessage.AGENT_STEP_READS_UNWRITTEN, "key" to head)
            }
        }

        fun checkTemplate(stepId: String, field: String, template: String, inForEach: Boolean) {
            val plain = requestVariable.replace(template, "")
            val optional = mutableSetOf<String>()
            val required = section.replace(plain) { m ->
                optional += m.groupValues[1]
                placeholder.findAll(m.groupValues[2]).forEach { optional += it.groupValues[1] }
                ""
            }
            placeholder.findAll(required).forEach { checkRead(stepId, field, it.groupValues[1], false, inForEach) }
            optional.forEach { checkRead(stepId, field, it, true, inForEach) }
        }

        fun itemOutside(stepId: String, inForEach: Boolean) {
            if (inForEach) return
            // A For each step's label names each branch from its item.
            val ownItem = if (nodeTypeById[stepId] == "FOR_EACH") setOf("label") else emptySet()
            cfg(stepId).forEach { (field, value) ->
                if (field != "input_template" && field !in ownItem && value is JsonPrimitive && value.isString &&
                    placeholder.findAll(value.content).any { it.groupValues[1].substringBefore('.') == "item" }) {
                    issue(stepId, field, AgentMessage.AGENT_STEP_USES_ITEM_OUTSIDE_FOR_EACH, "field" to field)
                }
            }
        }

        for (id in nodeIds) {
            if (id !in readable) continue
            val inForEach = ownerOf[id]?.let { nodeTypeById[it] == "FOR_EACH" } == true
            val c = cfg(id)
            str(c, "input_template")?.let { checkTemplate(id, "input_template", it, inForEach) }
            if (kind(id) == "human_input") str(c, "prompt_template")?.let { checkTemplate(id, "prompt_template", it, inForEach) }
            if (kind(id) == "approval") str(c, "question")?.let { checkTemplate(id, "question", it, inForEach) }
            itemOutside(id, inForEach)
        }
        innerOf.filterKeys { nodeTypeById[it] == "FOR_EACH" }.forEach { (fid, _) ->
            str(cfg(fid), "itemsFrom")?.let { checkRead(fid, "itemsFrom", it, false, false) }
        }
        innerOf.filterKeys { nodeTypeById[it] == "LOOP" }.forEach { (lid, steps) ->
            val key = (cfg(lid)["exit"] as? JsonObject)?.let { str(it, "key") } ?: return@forEach
            val afterPass = inKeys[lid].orEmpty() + steps.flatMap(::stepWrites).map(Written::key)
            if (key !in afterPass && key !in builtins && (key in writtenAnywhere || !requestVariables)) {
                issue(lid, "exit", AgentMessage.AGENT_LOOP_EXIT_KEY_UNWRITTEN, "key" to key)
            }
        }
        edgesObj["conditional_edges"]?.jsonArray?.forEach { el ->
            val c = el.jsonObject
            val from = c["from"]?.jsonPrimitive?.content ?: return@forEach
            val key = c["condition_key"]?.jsonPrimitive?.contentOrNull ?: return@forEach
            val type = c["condition_type"]?.jsonPrimitive?.contentOrNull
            if (type == "tool_route" || type == "rules" || type == "approval" || from !in outKeys) return@forEach
            if (key !in outKeys.getValue(from) && key !in builtins) {
                issue(from, "routes",
                    if (key in writtenAnywhere) AgentMessage.AGENT_STEP_ROUTES_BEFORE_WRITTEN else AgentMessage.AGENT_STEP_ROUTES_ON_UNWRITTEN,
                    "key" to key)
            }
        }
        topLevel.filter { nodeTypeById[it] == ROUTE_NODE_TYPE }.forEach { rid ->
            val canRead = inKeys.getValue(rid)
            (cfg(rid)["paths"] as? JsonArray).orEmpty()
                .mapNotNull { (it as? JsonObject)?.let { p -> str(p, "key") }?.trim()?.substringBefore('.')?.takeIf(String::isNotEmpty) }
                .distinct()
                .forEach { head ->
                    if (head in canRead || head in builtins) return@forEach
                    val message = when {
                        head in writtenAnywhere -> AgentMessage.AGENT_ROUTE_READS_BEFORE_WRITTEN
                        requestVariables -> return@forEach
                        else -> AgentMessage.AGENT_ROUTE_READS_UNWRITTEN
                    }
                    issues += ValidationIssue.of(rid, "config", message, params("name" to nameOf(rid), "key" to head))
                }
        }

        // ── Rule 18: an answer on every path to End ─────────────────────────
        toEnd.filter { it in outKeys }.sorted().forEach { id ->
            if (ANSWER !in outKeys.getValue(id)) {
                issue(id, null, AgentMessage.AGENT_STEP_ENDS_WITHOUT_ANSWER)
            }
        }

        // ── Rule 19: Parallel branches write different keys ─────────────────
        branchesOf.forEach { (pid, branches) ->
            val firstWriter = mutableMapOf<String, Int>()
            branches.forEachIndexed { i, branch ->
                branch.flatMap(::stepWrites).map(Written::key).distinct().forEach { key ->
                    val earlier = firstWriter.putIfAbsent(key, i + 1)
                    if (earlier != null) {
                        issue(pid, "branches", AgentMessage.AGENT_BRANCHES_WRITE_SAME_KEY, "first" to earlier, "second" to i + 1, "key" to key)
                    }
                }
            }
        }

        // ── readableKeys ─────────────────────────────────────────────────────
        val readableKeys = readable.mapValues { (id, keys) ->
            buildList {
                builtinLabels.forEach { (key, label) -> add(ReadableKey(key, label, null, "BUILTIN")) }
                ownerOf[id]?.takeIf { nodeTypeById[it] == "FOR_EACH" }?.let { fid ->
                    add(ReadableKey("item", "Item", fid, "FOR_EACH", itemFields[fid].orEmpty()))
                }
                keys.filter { it !in builtins && it != "memories_block" && it != "item" }.sorted().forEach { key ->
                    val w = sourceOf[key] ?: return@forEach
                    add(ReadableKey(key, w.label, w.sourceStepId, w.sourceType, w.fields))
                }
            }
        }
        return Result(issues, readableKeys)
    }

    /**
     * The key an LLM step without output fields writes: its output_key, or its
     * type's default from the shared step-types file (a GENERATION step gives
     * the answer), which the retrieval server reads too. Null when the step has
     * output fields, which name their own keys.
     */
    fun outputKeyOf(nodeType: String?, config: JsonObject?): String? {
        if ((config?.get("output") as? JsonArray)?.any { it is JsonObject } == true) return null
        val key = (config?.get("output_key") as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
        return key ?: GraphNodeTypes.defaultOutputKeys[nodeType]
    }

    /** The step writes the run's answer, by name or by its type's default. */
    fun writesAnswer(nodeType: String?, config: JsonObject?): Boolean = outputKeyOf(nodeType, config) == ANSWER

    private fun humanize(key: String) =
        key.replace('_', ' ').trim().replaceFirstChar { it.uppercase() }
}
