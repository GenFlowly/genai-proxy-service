package com.genflowly.utils

import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonObject

/** The recorded turns the apps' activity panels are tested on, as a stored reply holds their logs. */
object ActivityFixtures {
    class Fixture(val name: String, val activityJson: String, val webSourcesJson: String?)

    val all: List<Fixture> = File("../IOS App/AI WrapperTests/ActivityFixtures").listFiles { file -> file.extension == "json" }!!.sorted().map { file ->
        val recorded = Json.parseToJsonElement(file.readText()).jsonObject
        Fixture(file.nameWithoutExtension, recorded.getValue("events").toString(), recorded["web_sources"]?.takeIf { it !is JsonNull }?.let(JsonElement::toString))
    }

    operator fun get(name: String): Fixture = all.single { it.name == name }

    /** [name]'s log as one turn that did it [times] times over. */
    fun activity(name: String, times: Int): String = List(times) { this[name].activityJson.removeSurrounding("[", "]") }.joinToString(",", "[", "]")
}
