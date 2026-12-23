package com.genflowly.providers

import java.net.URI

/**
 * Which platform vector DB endpoints the platform connects to, applied to
 * what an admin types before it is stored. The cluster calls themselves
 * (listing collections, counting rows, spotting a second row for one
 * cluster) run on the retrieval server, which reads the endpoint and token
 * by the row's id and applies this same rule again; the proxy never decrypts
 * either (UA-508).
 */
class VectorDbEndpoints(hostSuffixes: List<String>? = null) {
    private val allowedSuffixes = (hostSuffixes?.takeIf { it.isNotEmpty() } ?: DEFAULT_HOST_SUFFIXES)
        .map { it.trim().lowercase().removePrefix(".") }
        .filter { it.isNotEmpty() }

    /**
     * [endpoint] normalized ("https://host[:port]", lowercase host, no
     * trailing slash), or null when it is not one this platform connects to:
     * https only, no user info, path, query or fragment, a host name (never
     * an IP address or localhost) under one of the allowed suffixes
     * (PLATFORM_VECTOR_DB_HOST_SUFFIXES, else Zilliz Cloud's domains), port
     * 443 or 19530 when named.
     */
    fun normalize(endpoint: String): String? {
        val raw = endpoint.trim()
        if (raw.isEmpty() || raw.length > MAX_ENDPOINT_LENGTH || raw.any { it.isWhitespace() || it.isISOControl() }) return null
        val uri = runCatching { URI(raw) }.getOrNull() ?: return null
        if (!uri.scheme.equals("https", ignoreCase = true)) return null
        if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
        if (!uri.rawPath.isNullOrEmpty() && uri.rawPath != "/") return null
        val host = uri.host?.lowercase()?.trimEnd('.') ?: return null
        if (host.isEmpty() || host == "localhost" || IP_LITERAL.matches(host) || host.contains(':')) return null
        if (allowedSuffixes.none { host == it || host.endsWith(".$it") }) return null
        val port = uri.port
        if (port != -1 && port !in ALLOWED_PORTS) return null
        return if (port == -1) "https://$host" else "https://$host:$port"
    }

    companion object {
        /** Zilliz Cloud's cluster domains. */
        val DEFAULT_HOST_SUFFIXES = listOf("zillizcloud.com", "zilliz.com")
        private val ALLOWED_PORTS = setOf(443, 19530)
        private const val MAX_ENDPOINT_LENGTH = 512
        private val IP_LITERAL = Regex("^[0-9.]+$")
    }
}
