package com.genflowly.utils

import com.genflowly.utils.PublicUrls.Refusal
import java.net.InetAddress
import java.net.UnknownHostException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PublicUrlsTest {
    private fun ip(text: String): InetAddress = InetAddress.getByName(text)
    private val dns = mapOf(
        "api.vendor.com" to listOf(ip("93.184.215.14")),
        "rebind.vendor.com" to listOf(ip("93.184.215.14"), ip("10.0.0.5")),
        "meta.vendor.com" to listOf(ip("169.254.169.254")),
        "six.vendor.com" to listOf(ip("fdaa:0:1::2")),
        "mapped.vendor.com" to listOf(ip("::ffff:127.0.0.1")),
    )
    private val resolver = HostResolver { host -> dns[host] ?: throw UnknownHostException(host) }

    private fun check(url: String, requireResolvable: Boolean = false, ports: Set<Int> = setOf(443)) =
        PublicUrls.check(url, ports, resolver, requireResolvable)

    @Test
    fun `a public https host passes`() {
        assertNull(check("https://api.vendor.com/v1/tools?x=1"))
        assertNull(check("https://API.Vendor.com./hook"))
    }

    @Test
    fun `plain http, user info and odd characters are refused`() {
        assertEquals(Refusal.NOT_HTTPS, check("http://api.vendor.com/hook"))
        assertEquals(Refusal.USER_INFO, check("https://user:pw@api.vendor.com/"))
        assertEquals(Refusal.MALFORMED, check("https://api.vendor.com/a b"))
        assertEquals(Refusal.MALFORMED, check("https://api.vendor.com\r\nHost: x/"))
        assertEquals(Refusal.MALFORMED, check("api.vendor.com/hook"))
        assertEquals(Refusal.TOO_LONG, check("https://api.vendor.com/" + "a".repeat(PublicUrls.MAX_URL_LENGTH)))
    }

    @Test
    fun `IP literals in any spelling are refused`() {
        listOf(
            "https://10.0.0.5/", "https://169.254.169.254/latest/meta-data", "https://[::1]/",
            "https://[fdaa::2]:5001/", "https://2130706433/", "https://0x7f.0.0.1/", "https://127.1/",
        ).forEach { assertEquals(Refusal.IP_LITERAL, check(it), it) }
    }

    @Test
    fun `internal names are refused`() {
        listOf(
            "https://localhost/", "https://engine/", "https://genai-retrieval-server-production.flycast/runs",
            "https://proxy.internal/", "https://printer.local/", "https://nas.home.arpa/", "https://x.localhost/",
        ).forEach { assertEquals(Refusal.INTERNAL_HOST, check(it), it) }
    }

    @Test
    fun `a name resolving to any private address is refused`() {
        assertEquals(Refusal.PRIVATE_ADDRESS, check("https://rebind.vendor.com/"))
        assertEquals(Refusal.PRIVATE_ADDRESS, check("https://meta.vendor.com/"))
        assertEquals(Refusal.PRIVATE_ADDRESS, check("https://six.vendor.com/"))
        assertEquals(Refusal.PRIVATE_ADDRESS, check("https://mapped.vendor.com/"))
    }

    @Test
    fun `ports other than the allowed ones are refused`() {
        assertEquals(Refusal.PORT, check("https://api.vendor.com:8443/"))
        assertNull(check("https://api.vendor.com:8443/", ports = setOf(443, 8443)))
        assertEquals(Refusal.MALFORMED, check("https://api.vendor.com:x/", ports = setOf(443)))
    }

    @Test
    fun `an unresolvable name is refused only when it must resolve`() {
        assertNull(check("https://not-yet.vendor.com/"))
        assertEquals(Refusal.UNRESOLVED, check("https://not-yet.vendor.com/", requireResolvable = true))
    }

    @Test
    fun `public and private address ranges`() {
        listOf("8.8.8.8", "93.184.215.14", "2606:4700::1111").forEach { assertTrue(PublicUrls.isPublic(ip(it)), it) }
        listOf(
            "127.0.0.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1",
            "169.254.169.254", "224.0.0.1", "255.255.255.255", "192.0.2.1", "198.18.0.1", "::1", "::",
            "fe80::1", "fc00::1", "fdaa::3", "fd00:ec2::254", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2001:db8::1",
        ).forEach { assertFalse(PublicUrls.isPublic(ip(it)), it) }
    }
}
