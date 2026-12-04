package com.genflowly.service

import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NAME_KEY
import com.genflowly.DynamoDBConstants.GRAPH_TEMPLATE_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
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
        val systemAgents = graphRepository.listCustomerGraphs(SYSTEM_GRAPH_OWNER)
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
                    val req = agentSpecService.templateRequest(text)
                    graphService.updateAgent(SYSTEM_GRAPH_OWNER, graphId, UpdateAgentRequest(
                        name = req.name,
                        maxIterations = req.maxIterations,
                        entryPoint = req.entryPoint,
                        edges = req.edges,
                        addNodes = req.nodes,
                        removeNodeIds = current[GRAPH_NODE_IDS_KEY]?.l()?.map { it.s() }.orEmpty(),
                        category = req.category,
                    ), isAdmin = true)
                    logger.info { "Updated agent template '$name' from $file in place ($graphId)" }
                }
            }
            // An update rewrites the record without its mark.
            if (graphRepository.getCustomerGraph(graphId)?.get(GRAPH_TEMPLATE_KEY) == null) graphService.markTemplate(graphId, file)
            // A copy an earlier seeder imported under a random id.
            systemAgents.filter { it[GRAPH_NAME_KEY]?.s() == name && it[GRAPH_ID_KEY]?.s() != graphId }.forEach { old ->
                val oldId = old[GRAPH_ID_KEY]!!.s()
                graphService.deleteAgent(SYSTEM_GRAPH_OWNER, oldId)
                logger.info { "Removed the earlier copy $oldId of agent template '$name'" }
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

        /** A template's graphId: the same on every machine and every start. */
        fun graphIdOf(file: String) = RequestAgentSeeder.seededId("GRP", "agent-template", file)

        private fun nodeIdOf(file: String, stepId: String) = RequestAgentSeeder.seededId("NOD", "agent-template", "$file#$stepId")
    }
}
