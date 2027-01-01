package com.genflowly.models.api

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** How a person connects a catalog entry: with a key they type, or with nothing at all. */
@Serializable
enum class ConnectorConnects {
    @SerialName("key")
    KEY,

    @SerialName("none")
    NONE,
}

/**
 * One popular connector the apps offer as a tile. Nothing here is a secret: the key, when one
 * is needed, is typed by the person into the usual connect flow.
 */
@Serializable
data class ConnectorCatalogEntry(
    val id: String,
    /** The brand's own name, shown as is in every language. */
    val name: String,
    /** The i18n key of the one-line description; the apps hold the text. */
    val descriptionKey: String,
    /** A Simple Icons slug; an app without that logo shows the name's first letter. */
    val logo: String,
    /** The MCP server's https address the connect flow is filled in with. */
    val address: String,
    val connects: ConnectorConnects,
)

/** `GET /api/v1/connectors/catalog`. */
@Serializable
data class ConnectorCatalogResponse(
    val entries: List<ConnectorCatalogEntry>,
)
