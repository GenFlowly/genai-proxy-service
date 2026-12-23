package com.genflowly.models.api

import kotlinx.serialization.Serializable

/** A tool a local MCP server offers, as the Mac app found it when it first started the server. */
@Serializable
data class LocalMcpTool(val name: String, val description: String? = null)

/**
 * An MCP server that runs on the person's Mac, started with [command] and [args]. [secretNames] are
 * the environment variables it needs; their values stay in the Mac's Keychain and never reach us.
 */
@Serializable
data class LocalMcpServer(
    val id: String,
    val name: String,
    val command: String,
    val args: List<String> = emptyList(),
    val secretNames: List<String> = emptyList(),
    val tools: List<LocalMcpTool> = emptyList(),
    val toolsReportedAt: String? = null,
    val createdAt: String = "",
    val updatedAt: String = "",
    /** The Macs that hold all its secrets, as each one last said in a Build sync (macKeys), by name. */
    val macs: List<MacRef> = emptyList(),
)

/** A Mac by its runner id and the name it goes by (its host name). */
@Serializable
data class MacRef(val id: String, val name: String)

@Serializable
data class SaveLocalMcpServerRequest(
    val name: String,
    val command: String,
    val args: List<String> = emptyList(),
    val secretNames: List<String> = emptyList(),
)

@Serializable
data class GetLocalMcpServersResponse(val servers: List<LocalMcpServer>)

@Serializable
data class ReportLocalMcpToolsRequest(val tools: List<LocalMcpTool>)
