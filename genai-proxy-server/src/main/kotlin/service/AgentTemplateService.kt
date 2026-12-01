package com.genflowly.service

import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NAME_KEY
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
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
 * imported as System agents every account sees and can fork. At startup a
 * template with no System agent of its name is imported; one whose System
 * agent no longer matches the file is imported again and the old agent
 * removed (forks are copies, so they keep theirs).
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
        val existing = graphRepository.listCustomerGraphs(SYSTEM_GRAPH_OWNER)
            .mapNotNull { g -> g[GRAPH_NAME_KEY]?.s()?.let { it to g[GRAPH_ID_KEY]?.s() } }
        templates().forEach { (file, text) ->
            val spec = AgentSpecFormat.parse(text, "yaml").root as? JsonObject ?: return@forEach
            val name = (spec["name"] as? JsonPrimitive)?.content ?: return@forEach
            val current = existing.firstOrNull { it.first == name }?.second
            if (current != null && AgentSpecFormat.sameJson(
                    canonical(agentSpecService.export(SYSTEM_GRAPH_OWNER, current)), canonical(spec))) {
                return@forEach
            }
            val imported = agentSpecService.import(SYSTEM_GRAPH_OWNER, text, "yaml", null)
            if (current != null) graphService.deleteAgent(SYSTEM_GRAPH_OWNER, current)
            logger.info { "Seeded agent template '$name' from $file as ${imported.agent.graphId}" + (current?.let { ", replacing $it" } ?: "") }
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
    }
}
