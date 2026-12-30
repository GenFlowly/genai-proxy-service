package com.genflowly.models

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** One version of a part: a named piece of prompt text, placed in instructions by id. */
data class Part(
    val id: String,
    val creator: String,
    val name: String,
    val text: String,
    val version: Int,
    val createdAt: String? = null,
    val updatedAt: String? = null,
    /** This version's text is in the vector DB (stamped by the encoding-server store step). */
    val syncedWithVectorDb: Boolean = false,
    /** The Mac app's own id of a part it made offline; kept on v1 only. */
    val syncClientId: String? = null,
    /** The time the Build sync shows this version with, when an edit pushed by a Mac made it; else [createdAt]. */
    val syncUpdatedAt: String? = null,
)

/** Who can see a part besides its creator. */
@Serializable
enum class PartVisibility {
    @SerialName("private") PRIVATE,
    /** Shared with named people. */
    @SerialName("shared") SHARED,
    /** In the Library: shared with everyone. */
    @SerialName("public") PUBLIC,
}

/** What `GET /parts` lists. */
enum class PartScope {
    MINE, SHARED, LIBRARY, ALL;

    companion object {
        fun fromQuery(value: String?): PartScope? =
            if (value.isNullOrBlank()) MINE else entries.firstOrNull { it.name.equals(value, ignoreCase = true) }
    }
}
