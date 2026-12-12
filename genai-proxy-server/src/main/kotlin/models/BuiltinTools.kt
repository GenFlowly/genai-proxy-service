package com.genflowly.models

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** The built-in tools an agent step may list (resources/config/builtin-tools.json). */
object BuiltinTools {
    val names: Set<String> by lazy {
        val text = BuiltinTools::class.java.getResource("/config/builtin-tools.json")!!.readText()
        Json.parseToJsonElement(text).jsonObject.getValue("tools").jsonArray.map { it.jsonPrimitive.content }.toSet()
    }
}
