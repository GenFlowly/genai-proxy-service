package com.genflowly.utils

/**
 * The address a stored connector key may be sent to: `https://` + host, and the port unless it is
 * 443. The engine sends a key only to an address on its list (graph_tools/providers/keys.py) and
 * must read a URL as this does: genai-engine/tests/fixtures/key_addresses.json has the cases.
 */
object KeyAddress {
    /** The most addresses one key's list holds. */
    const val MAX_PER_KEY = 20

    private const val SCHEME = "https://"
    private val HOST_NAME = Regex("[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)+")

    /**
     * The address a request to [url] goes to. Null for one no key goes to: not https, with a user
     * name in it, without a full host name, or that doesn't read as one address.
     */
    fun of(url: String): String? {
        if (!url.startsWith(SCHEME, ignoreCase = true) || '\\' in url) return null
        val authority = url.substring(SCHEME.length).takeWhile { it != '/' && it != '?' && it != '#' }
        val host = authority.substringBefore(':').lowercase().trimEnd('.')
        val port = authority.substringAfter(':', "")
        if ('@' in authority || !HOST_NAME.matches(host) || port.any { it !in '0'..'9' }) return null
        val number = if (port.isEmpty()) 443 else port.toIntOrNull()?.takeIf { it <= 65535 } ?: return null
        return if (number == 443) "$SCHEME$host" else "$SCHEME$host:$number"
    }

    /** Whether [address] can go on a key's list: written exactly as [of] writes it, and public. */
    fun isListable(address: String, resolver: HostResolver = HostResolver.SYSTEM): Boolean =
        of(address) == address && PublicUrls.check(address, allowedPorts = null, resolver = resolver) == null
}
