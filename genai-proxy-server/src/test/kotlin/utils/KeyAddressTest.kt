package com.genflowly.utils

import java.io.File
import java.net.InetAddress
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** The proxy writes the addresses a key goes to and the engine compares them: both read the shared cases alike (UA-810). */
class KeyAddressTest {

    private val cases = Json.parseToJsonElement(File("../genai-engine/tests/fixtures/key_addresses.json").readText())
        .jsonObject.getValue("addresses").jsonArray.map { it.jsonObject }
        .map { it.getValue("url").jsonPrimitive.content to it.getValue("address").jsonPrimitive.contentOrNull }

    private val public = HostResolver { listOf(InetAddress.getByAddress(byteArrayOf(93, 184.toByte(), 216.toByte(), 34))) }
    private val private = HostResolver { listOf(InetAddress.getByAddress(byteArrayOf(10, 0, 0, 5))) }

    @Test
    fun `reads the cases the engine reads`() {
        assertTrue(cases.size > 30)
        for ((url, address) in cases) assertEquals(address, KeyAddress.of(url), url)
    }

    @Test
    fun `only an address in its exact form, of a public name, goes on a list`() {
        for (address in listOf("https://crm.example.com", "https://crm.example.com:8443")) assertTrue(KeyAddress.isListable(address, public), address)
        for (address in listOf(
            "https://crm.example.com/", "https://CRM.example.com", "https://crm.example.com:443", "https://crm.example.com/mcp", "http://crm.example.com",
            "crm.example.com", "https://93.184.216.34", "https://nas.local", "https://engine.internal", "https://crm.example.com:0", "https://localhost", "*", "",
        )) assertFalse(KeyAddress.isListable(address, public), address)
        assertFalse(KeyAddress.isListable("https://crm.example.com", private))
    }
}
