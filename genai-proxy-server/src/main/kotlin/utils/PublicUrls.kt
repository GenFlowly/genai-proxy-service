package com.genflowly.utils

import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.UnknownHostException

/** A host name's addresses; [SYSTEM] asks the JVM's resolver. */
fun interface HostResolver {
    /** Throws [UnknownHostException] when the name has no address. */
    fun resolve(host: String): List<InetAddress>

    companion object {
        val SYSTEM = HostResolver { host -> InetAddress.getAllByName(host).toList() }
    }
}

/**
 * The rule for a URL a customer hands us for the engine to reach later (a vector DB endpoint, a
 * custom tool's or MCP server's URL, a voice webhook): https, a public DNS name, nothing that
 * names or resolves to this platform's own network. It is checked when the URL is stored; the
 * engine checks again when it connects, since DNS can change in between.
 */
object PublicUrls {
    /** Why a URL was refused; [code] is the `reason` param of the refusal message. */
    enum class Refusal(val code: String) {
        TOO_LONG("too_long"),
        MALFORMED("malformed"),
        NOT_HTTPS("not_https"),
        USER_INFO("user_info"),
        IP_LITERAL("ip_address"),
        INTERNAL_HOST("internal_host"),
        PORT("port"),
        UNRESOLVED("unresolved"),
        PRIVATE_ADDRESS("private_address"),
    }

    const val MAX_URL_LENGTH = 2048

    /**
     * Host names that only mean something inside a network: single labels, localhost, mDNS,
     * Fly's private network (.internal, .flycast) and the private-use and home-network suffixes.
     */
    private val INTERNAL_SUFFIXES = listOf(
        "localhost", "local", "internal", "flycast", "lan", "home", "home.arpa", "corp",
        "intranet", "private", "localdomain", "arpa",
    )

    private val HOST_NAME = Regex("^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$")

    /**
     * Null when [url] passes the rule, else why it doesn't. [allowedPorts] are the ports it may
     * name (none named means 443; null allows any). A name that doesn't resolve is refused only
     * when [requireResolvable]; one that resolves is refused unless every address is public.
     */
    fun check(
        url: String,
        allowedPorts: Set<Int>? = setOf(443),
        resolver: HostResolver = HostResolver.SYSTEM,
        requireResolvable: Boolean = false,
    ): Refusal? {
        if (url.length > MAX_URL_LENGTH) return Refusal.TOO_LONG
        if (url.any { it.isWhitespace() || it.isISOControl() || it == '\\' }) return Refusal.MALFORMED
        val schemeEnd = url.indexOf("://")
        if (schemeEnd <= 0) return Refusal.MALFORMED
        if (!url.substring(0, schemeEnd).equals("https", ignoreCase = true)) return Refusal.NOT_HTTPS
        val rest = url.substring(schemeEnd + 3)
        val authority = rest.substring(0, rest.indexOfFirst { it == '/' || it == '?' || it == '#' }.let { if (it < 0) rest.length else it })
        if ('@' in authority) return Refusal.USER_INFO
        if (authority.startsWith("[")) return Refusal.IP_LITERAL
        val host = authority.substringBefore(':').lowercase().trimEnd('.')
        val port = if (':' in authority) authority.substringAfter(':').toIntOrNull() ?: return Refusal.MALFORMED else 443
        if (port !in 1..65535 || (allowedPorts != null && port !in allowedPorts)) return Refusal.PORT
        if (host.isEmpty()) return Refusal.MALFORMED
        val lastLabel = host.substringAfterLast('.')
        if (host.all { it.isDigit() || it == '.' } || lastLabel.all { it.isDigit() } || lastLabel.startsWith("0x")) return Refusal.IP_LITERAL
        if ('.' !in host || INTERNAL_SUFFIXES.any { host == it || host.endsWith(".$it") }) return Refusal.INTERNAL_HOST
        if (!HOST_NAME.matches(host)) return Refusal.MALFORMED
        val addresses = try {
            resolver.resolve(host)
        } catch (_: UnknownHostException) {
            return if (requireResolvable) Refusal.UNRESOLVED else null
        } catch (_: SecurityException) {
            return Refusal.UNRESOLVED
        }
        if (addresses.isEmpty()) return if (requireResolvable) Refusal.UNRESOLVED else null
        return if (addresses.all(::isPublic)) null else Refusal.PRIVATE_ADDRESS
    }

    /**
     * Whether [address] is on the public internet: not loopback, unspecified, link-local
     * (169.254/16 and the cloud metadata address in it, fe80::/10), private (10/8, 172.16/12,
     * 192.168/16, fc00::/7, which holds Fly's 6PN fdaa::/16), shared (100.64/10), multicast,
     * reserved or documentation space, nor an IPv4 address of those embedded in IPv6.
     */
    fun isPublic(address: InetAddress): Boolean {
        if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
            address.isSiteLocalAddress || address.isMulticastAddress
        ) return false
        val b = address.address.map { it.toInt() and 0xff }
        return when (address) {
            is Inet4Address -> isPublicV4(b)
            is Inet6Address -> isPublicV6(b)
            else -> false
        }
    }

    private fun isPublicV4(b: List<Int>): Boolean = when {
        b[0] == 0 || b[0] == 10 || b[0] == 127 || b[0] >= 224 -> false
        b[0] == 100 && b[1] in 64..127 -> false
        b[0] == 169 && b[1] == 254 -> false
        b[0] == 172 && b[1] in 16..31 -> false
        b[0] == 192 && b[1] == 168 -> false
        b[0] == 192 && b[1] == 0 && (b[2] == 0 || b[2] == 2) -> false
        b[0] == 198 && (b[1] == 18 || b[1] == 19) -> false
        b[0] == 198 && b[1] == 51 && b[2] == 100 -> false
        b[0] == 203 && b[1] == 0 && b[2] == 113 -> false
        else -> true
    }

    private fun isPublicV6(b: List<Int>): Boolean {
        val embeddedV4 = when {
            b.subList(0, 10).all { it == 0 } && b[10] == 0xff && b[11] == 0xff -> b.subList(12, 16)
            b.subList(0, 12).all { it == 0 } -> b.subList(12, 16)
            b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b -> b.subList(12, 16)
            else -> null
        }
        if (embeddedV4 != null) return isPublicV4(embeddedV4)
        return when {
            (b[0] and 0xfe) == 0xfc -> false
            b[0] == 0xfe && (b[1] and 0xc0) == 0x80 -> false
            b[0] == 0xfe && (b[1] and 0xc0) == 0xc0 -> false
            b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8 -> false
            b[0] == 0x20 && b[1] == 0x02 -> false
            b[0] == 0xff -> false
            else -> true
        }
    }
}
