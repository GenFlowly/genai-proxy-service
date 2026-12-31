package com.genflowly.models

import com.genflowly.models.api.ConnectorCatalogEntry
import com.genflowly.models.api.ConnectorCatalogResponse
import kotlinx.serialization.json.Json
import java.net.URI

/**
 * The popular connectors, from the reviewed file `connectors/catalog.json`: the one list the
 * web app, the Mac app and the iPhone app show. The file is served as it is once [parse]
 * accepts it; the route registration reads it, so a bad entry stops the server from starting
 * and fails the test suite.
 */
object ConnectorCatalog {
    const val RESOURCE = "connectors/catalog.json"

    private val ID = Regex("^[a-z0-9]+(-[a-z0-9]+)*$")
    private val LOGO = Regex("^[a-z0-9]+$")
    private val DESCRIPTION_KEY = Regex("^connectorCatalog\\.[a-zA-Z0-9]+$")

    private val json = Json { ignoreUnknownKeys = false }

    val response: ConnectorCatalogResponse by lazy {
        val text = checkNotNull(ConnectorCatalog::class.java.classLoader.getResourceAsStream(RESOURCE)) {
            "Bundled resource '$RESOURCE' not found on the classpath"
        }.bufferedReader(Charsets.UTF_8).use { it.readText() }
        parse(text)
    }

    /** @throws IllegalStateException naming the entry and the field that is wrong. */
    fun parse(text: String): ConnectorCatalogResponse {
        val catalog = try {
            json.decodeFromString<ConnectorCatalogResponse>(text)
        } catch (e: kotlinx.serialization.SerializationException) {
            throw IllegalStateException("Connector catalog is not well formed: ${e.message}", e)
        }
        check(catalog.entries.isNotEmpty()) { "Connector catalog has no entries" }
        catalog.entries.forEach(::checkEntry)
        catalog.entries.groupBy { it.id }.filterValues { it.size > 1 }.keys.let { repeated ->
            check(repeated.isEmpty()) { "Connector catalog lists these ids more than once: $repeated" }
        }
        catalog.entries.groupBy { it.address }.filterValues { it.size > 1 }.keys.let { repeated ->
            check(repeated.isEmpty()) { "Connector catalog lists these addresses more than once: $repeated" }
        }
        return catalog
    }

    private fun checkEntry(entry: ConnectorCatalogEntry) {
        val at = "Connector catalog entry '${entry.id}'"
        check(ID.matches(entry.id)) { "$at: id must be lowercase letters, digits and single hyphens" }
        check(entry.name.isNotBlank() && entry.name == entry.name.trim()) { "$at: name is blank or padded" }
        check(DESCRIPTION_KEY.matches(entry.descriptionKey)) { "$at: descriptionKey must look like connectorCatalog.someName" }
        check(LOGO.matches(entry.logo)) { "$at: logo must be a Simple Icons slug" }
        checkAddress(at, entry.address)
    }

    private fun checkAddress(at: String, address: String) {
        val uri = try {
            URI(address)
        } catch (e: java.net.URISyntaxException) {
            throw IllegalStateException("$at: address is not a URL", e)
        }
        check(uri.scheme == "https") { "$at: address must be https" }
        check(!uri.host.isNullOrBlank()) { "$at: address has no host" }
        check(uri.userInfo == null) { "$at: address must not carry a user or password" }
        check(uri.port == -1) { "$at: address must use the default https port" }
        check(uri.rawQuery == null && uri.rawFragment == null) { "$at: address must have no query or fragment" }
    }
}
