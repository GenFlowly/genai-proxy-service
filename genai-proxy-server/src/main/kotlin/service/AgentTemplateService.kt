package com.genflowly.service

import com.genflowly.DynamoDBConstants.GRAPH_TEMPLATE_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.models.api.NewAgentNode
import com.genflowly.models.api.UpdateAgentNodePatch
import com.genflowly.models.api.UpdateAgentRequest
import com.genflowly.repository.GraphRepository
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * Agent templates: specs bundled with the proxy (config/agent-templates),
 * published as System agents every account sees and can fork. Each template
 * has one graphId, derived from its file name, so a pick, usage and stats
 * outlive a change to the file. At startup a missing template is created at
 * that id (a racing instance can't add a second); one that no longer matches
 * its file has its steps replaced in place (forks are copies, so they keep
 * theirs). Each is marked with its file, which makes it a template in agent
 * lists.
 */
class AgentTemplateService(
    private val agentSpecService: AgentSpecService,
    private val graphRepository: GraphRepository,
    private val graphService: GraphService,
) {
    /** The bundled templates: file name to spec text. */
    fun templates(): List<Pair<String, String>> {
        val index = read("$DIR/index.json") ?: return emptyList()
        return Json.parseToJsonElement(index).jsonObject.getValue("templates").jsonArray
            .mapNotNull { (it as? JsonPrimitive)?.content }
            .mapNotNull { file -> read("$DIR/$file")?.let { file to it } }
    }

    suspend fun seed() {
        templates().forEach { (file, text) ->
            val spec = AgentSpecFormat.parse(text, "yaml").root as? JsonObject ?: return@forEach
            val name = (spec["name"] as? JsonPrimitive)?.content ?: return@forEach
            val graphId = graphIdOf(file)
            val current = graphRepository.getCustomerGraph(graphId)
            when {
                current == null -> {
                    val req = agentSpecService.templateRequest(text)
                    graphService.publishSeededSystemAgent(req, graphId, req.nodes.associate { it.tempId to nodeIdOf(file, it.tempId) })
                    logger.info { "Seeded agent template '$name' from $file as $graphId" }
                }
                AgentSpecFormat.sameJson(canonical(agentSpecService.export(SYSTEM_GRAPH_OWNER, graphId)), canonical(spec)) -> Unit
                else -> {
                    updateInPlace(graphId, text, current[GRAPH_NODE_IDS_KEY]?.l()?.map { it.s() }.orEmpty())
                    logger.info { "Updated agent template '$name' from $file in place ($graphId)" }
                }
            }
            // A template from before the mark has none yet; an update keeps it.
            if (graphRepository.getCustomerGraph(graphId)?.get(GRAPH_TEMPLATE_KEY) == null) graphService.markTemplate(graphId, file)
        }
    }

    /**
     * Brings a template's agent to its file, keeping the node of every step
     * that is still there with the same type, so a run paused in that step
     * across a deploy can still reload it. Steps the file added or retyped are
     * new nodes; steps it dropped are removed.
     */
    private suspend fun updateInPlace(graphId: String, text: String, currentIds: List<String>) {
        val stored = agentSpecService.exportWithIds(SYSTEM_GRAPH_OWNER, graphId)
        val file = AgentSpecFormat.parse(text, "yaml").root as JsonObject
        val check = agentSpecService.validate(SYSTEM_GRAPH_OWNER, text, "yaml", fileStepIds(file, stored))
        val graph = check.graph ?: error("Agent template $graphId doesn't match the System account: ${check.issues}")
        val (kept, added) = graph.nodes.partition { it.nodeId in currentIds }
        graphService.updateAgent(SYSTEM_GRAPH_OWNER, graphId, UpdateAgentRequest(
            name = graph.name,
            maxIterations = graph.maxIterations,
            inputName = graph.inputName ?: "",
            entryPoint = graph.entryPoint,
            edges = graph.edges,
            nodes = kept.map { UpdateAgentNodePatch(it.nodeId, it.name, it.config) },
            addNodes = added.map { NewAgentNode(it.nodeId, it.nodeType, it.name, it.config) },
            removeNodeIds = currentIds - graph.nodes.map { it.nodeId }.toSet(),
            category = graph.category,
        ), isAdmin = true)
    }

    /**
     * The node each of the file's step ids stands for. An export names its step
     * ids after the steps, the file names its own, so steps are matched by name
     * (a step's tool loop with it).
     */
    private fun fileStepIds(file: JsonObject, stored: AgentSpecService.ExportedSpec): Map<String, String> {
        fun namesOf(spec: JsonObject): List<Pair<String, String>> {
            val out = mutableListOf<Pair<String, String>>()
            fun collect(steps: JsonElement?) {
                (steps as? JsonArray)?.forEach { el ->
                    val step = el as? JsonObject ?: return@forEach
                    val id = (step["id"] as? JsonPrimitive)?.content
                    val name = (step["name"] as? JsonPrimitive)?.content
                    if (id != null && name != null) out += id to name
                    collect(step["steps"])
                    (step["branches"] as? JsonArray)?.forEach { b -> collect((b as? JsonObject)?.get("steps")) }
                }
            }
            collect(spec["steps"])
            return out
        }
        val exported = namesOf(stored.spec)
        val nodeOf = exported.mapNotNull { (id, name) -> stored.stepIds[id]?.let { name to it } }.toMap()
        val loopOf = exported.mapNotNull { (id, name) -> stored.stepIds["$id$TOOLS_SUFFIX"]?.let { name to it } }.toMap()
        return buildMap {
            namesOf(file).forEach { (id, name) ->
                nodeOf[name]?.let { put(id, it) }
                loopOf[name]?.let { put("$id$TOOLS_SUFFIX", it) }
            }
        }
    }

    /** The spec with each step id replaced by its place, so a file and an export of it compare equal. */
    private fun canonical(spec: JsonObject): JsonObject {
        val ids = mutableMapOf<String, String>()
        fun collect(steps: JsonElement?) {
            (steps as? JsonArray)?.forEach { el ->
                val step = el as? JsonObject ?: return@forEach
                (step["id"] as? JsonPrimitive)?.content?.let { ids[it] = "#${ids.size + 1}" }
                collect(step["steps"])
                (step["branches"] as? JsonArray)?.forEach { b -> collect((b as? JsonObject)?.get("steps")) }
            }
        }
        collect(spec["steps"])
        fun id(el: JsonElement?) = (el as? JsonPrimitive)?.takeIf { it.isString }?.content?.let { JsonPrimitive(ids[it] ?: it) } ?: el
        fun steps(el: JsonElement?): JsonElement? = (el as? JsonArray)?.let { arr ->
            JsonArray(arr.map { s ->
                val step = s as? JsonObject ?: return@map s
                JsonObject(step.mapValues { (k, v) ->
                    when (k) {
                        "id" -> id(v)!!
                        "steps" -> steps(v)!!
                        "branches" -> (v as? JsonArray)?.let { bs ->
                            JsonArray(bs.map { b -> (b as? JsonObject)?.let { JsonObject(it.mapValues { (bk, bv) -> if (bk == "steps") steps(bv)!! else bv }) } ?: b })
                        } ?: v
                        else -> v
                    }
                })
            })
        }
        val routes = (spec["routes"] as? JsonArray)?.let { arr ->
            JsonArray(arr.map { r ->
                val route = r as? JsonObject ?: return@map r
                JsonObject(route.mapValues { (k, v) -> if (k == "route" || k == "type") v else id(v)!! })
            })
        }
        return JsonObject(spec + listOfNotNull(
            steps(spec["steps"])?.let { "steps" to it },
            routes?.let { "routes" to it },
        ))
    }

    private fun read(path: String): String? =
        javaClass.classLoader.getResourceAsStream(path)?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }

    companion object {
        private const val DIR = "config/agent-templates"
        /** How a spec's step ids name a step's tool loop (AgentSpecService). */
        private const val TOOLS_SUFFIX = "#tools"

        /** A template's graphId: the same on every machine and every start. */
        fun graphIdOf(file: String) = RequestAgentSeeder.seededId("GRP", "agent-template", file)

        private fun nodeIdOf(file: String, stepId: String) = RequestAgentSeeder.seededId("NOD", "agent-template", "$file#$stepId")
    }
}
