package com.genflowly.service

import com.genflowly.messages.CodingMessage
import com.genflowly.messages.conflict
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.messages.requireInput
import com.genflowly.models.api.LocalMcpServer
import com.genflowly.models.api.LocalMcpTool
import com.genflowly.models.api.McpServerRef
import com.genflowly.models.api.SaveLocalMcpServerRequest
import com.genflowly.repository.CodingPreferenceRepository
import com.genflowly.repository.LocalMcpServerRepository
import com.genflowly.utils.CredentialHeaders
import java.time.Instant
import java.util.UUID

/**
 * Local MCP servers: programs that run on the person's Mac, like a browser automation server.
 * We keep how to start one and the names of the secrets it needs; the values stay in the Mac's
 * Keychain. A coding preference may allow a coding agent to use them. Names are unique per account.
 */
class LocalMcpServerService(
    private val servers: LocalMcpServerRepository,
    private val preferences: CodingPreferenceRepository,
    private val clock: () -> Instant = Instant::now,
) {

    suspend fun list(customerId: String): List<LocalMcpServer> =
        servers.list(customerId).sortedWith(compareBy({ it.name.lowercase() }, { it.id }))

    suspend fun get(customerId: String, serverId: String): LocalMcpServer =
        find(customerId, serverId) ?: notFound(CodingMessage.LOCAL_MCP_SERVER_NOT_FOUND, "id" to serverId)

    suspend fun find(customerId: String, serverId: String): LocalMcpServer? = servers.get(customerId, serverId)

    suspend fun add(customerId: String, request: SaveLocalMcpServerRequest): LocalMcpServer {
        val valid = validated(request)
        requireFreeName(customerId, valid.name, except = null)
        val now = clock().toString()
        val server = LocalMcpServer(
            id = "lms_${UUID.randomUUID().toString().replace("-", "")}",
            name = valid.name, command = valid.command, args = valid.args, secretNames = valid.secretNames,
            createdAt = now, updatedAt = now,
        )
        servers.put(customerId, server)
        return server
    }

    /** A changed command or arguments may start a different program, so its tools are found again. */
    suspend fun change(customerId: String, serverId: String, request: SaveLocalMcpServerRequest): LocalMcpServer {
        val old = get(customerId, serverId)
        val valid = validated(request)
        requireFreeName(customerId, valid.name, except = serverId)
        val sameProgram = old.command == valid.command && old.args == valid.args
        val server = old.copy(
            name = valid.name, command = valid.command, args = valid.args, secretNames = valid.secretNames,
            tools = if (sameProgram) old.tools else emptyList(),
            toolsReportedAt = if (sameProgram) old.toolsReportedAt else null,
            updatedAt = clock().toString(),
        )
        servers.put(customerId, server)
        return server
    }

    /** Takes the server out of every coding preference that allows it, then removes it: one that stops between is asked for again. */
    suspend fun remove(customerId: String, serverId: String) {
        get(customerId, serverId)
        preferences.removeServer(customerId, McpServerRef(LOCAL, serverId))
        if (!servers.delete(customerId, serverId)) notFound(CodingMessage.LOCAL_MCP_SERVER_NOT_FOUND, "id" to serverId)
    }

    /**
     * A server the Mac app pushed in a Build sync, under the [ID] it made: created, or changed when
     * [updatedAt] is later than the server's (the last writer wins), with the same checks as [add].
     * Answers whether it was written.
     */
    suspend fun sync(
        customerId: String,
        serverId: String,
        request: SaveLocalMcpServerRequest,
        tools: List<LocalMcpTool>,
        toolsReportedAt: String?,
        updatedAt: String,
    ): Boolean {
        val valid = validated(request)
        val clean = validTools(tools)
        val old = servers.get(customerId, serverId)
        if (old != null && !Instant.parse(updatedAt).isAfter(runCatching { Instant.parse(old.updatedAt) }.getOrDefault(Instant.EPOCH))) return false
        requireFreeName(customerId, valid.name, except = serverId)
        servers.put(customerId, LocalMcpServer(
            id = serverId, name = valid.name, command = valid.command, args = valid.args, secretNames = valid.secretNames,
            tools = clean, toolsReportedAt = toolsReportedAt,
            createdAt = old?.createdAt?.takeIf { it.isNotBlank() } ?: updatedAt, updatedAt = updatedAt,
        ))
        return true
    }

    /**
     * What one Mac said in a Build sync's macKeys: it holds all the secrets of [serverIds] and of
     * no other server of the account. A server's Macs change only where this one's entry does,
     * so a sync that says the same again writes nothing.
     */
    suspend fun setMacKeys(customerId: String, deviceId: String, deviceName: String, serverIds: Set<String>, at: String) {
        for (server in servers.list(customerId)) {
            val known = server.macs.firstOrNull { it.id == deviceId }
            when {
                server.id in serverIds && known?.name != deviceName -> servers.setDevice(customerId, server.id, deviceId, deviceName, at)
                server.id !in serverIds && known != null -> servers.removeDevice(customerId, server.id, deviceId)
            }
        }
    }

    /** The tools the Mac app found when it first started the server, for Settings → Connectors to show. */
    suspend fun reportTools(customerId: String, serverId: String, tools: List<LocalMcpTool>): LocalMcpServer {
        val clean = validTools(tools)
        if (!servers.setTools(customerId, serverId, clean, clock().toString())) {
            notFound(CodingMessage.LOCAL_MCP_SERVER_NOT_FOUND, "id" to serverId)
        }
        return get(customerId, serverId)
    }

    private fun validTools(tools: List<LocalMcpTool>): List<LocalMcpTool> {
        requireInput(tools.size <= MAX_TOOLS && tools.all { it.name.isNotBlank() && it.name.length <= 200 },
            CodingMessage.LOCAL_MCP_SERVER_TOOLS_INVALID)
        return tools.map { LocalMcpTool(it.name.trim(), it.description?.take(2_000)) }
    }

    private fun validated(request: SaveLocalMcpServerRequest): SaveLocalMcpServerRequest {
        val name = request.name.trim()
        requireInput(name.length in 1..64, CodingMessage.LOCAL_MCP_SERVER_NAME_INVALID)
        val command = request.command.trim()
        requireInput(command.length in 1..MAX_TEXT, CodingMessage.LOCAL_MCP_SERVER_COMMAND_INVALID)
        requireInput(request.args.size <= 64 && request.args.all { it.length <= MAX_TEXT }, CodingMessage.LOCAL_MCP_SERVER_ARGS_INVALID)
        // A key goes in the Mac's Keychain under a secret name: an argument is stored here and
        // shown wherever the server is, and a command run beside the server can read it.
        requireInput(request.args.none { CredentialHeaders.holdsPlainSecret(it) }, CodingMessage.LOCAL_MCP_SERVER_ARG_SECRET)
        val secretNames = request.secretNames.map { it.trim() }.distinct()
        // The message never repeats what was sent: a value typed where a name goes must not come back.
        requireInput(secretNames.size <= 32 && secretNames.all { SECRET_NAME.matches(it) }, CodingMessage.LOCAL_MCP_SERVER_SECRET_NAME_INVALID)
        return SaveLocalMcpServerRequest(name, command, request.args, secretNames)
    }

    private suspend fun requireFreeName(customerId: String, name: String, except: String?) {
        if (servers.list(customerId).any { it.id != except && it.name.equals(name, ignoreCase = true) }) {
            conflict(CodingMessage.LOCAL_MCP_SERVER_NAME_TAKEN, "name" to name)
        }
    }

    companion object {
        const val LOCAL = "local"
        const val CONNECTOR = "connector"
        /** A local server's id, as [add] makes one and the Mac app does offline. */
        val ID = Regex("lms_[0-9a-f]{32}")
        private const val MAX_TEXT = 1_000
        private const val MAX_TOOLS = 500
        private val SECRET_NAME = Regex("^[A-Z_][A-Z0-9_]{0,127}$")
    }
}
