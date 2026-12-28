package com.genflowly.service

import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ToolMessage
import com.genflowly.models.api.CustomerTool
import com.genflowly.models.api.UpsertCustomerToolRequest
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** The proxy refuses on save what the engine refuses when it opens the key: both read the shared cases alike (UA-810). */
class KeyPlacesTest {

    private val fixture = Json.parseToJsonElement(File("../genai-engine/tests/fixtures/key_places.json").readText()).jsonObject
    private val cases = fixture.getValue("requests").jsonArray.map { it.jsonObject }
        .map { it.getValue("request").toString() to it.getValue("misplaced").jsonPrimitive.contentOrNull }

    private val inBody = """{"method":"POST","url":"https://crm.example.com/v1/notes","body":{"text":"{{credential.token}}"}}"""

    private fun tool(request: String, ref: String = "CRM") =
        UpsertCustomerToolRequest(name = "crm_note", description = "Writes a note.", request = request, credentialRef = ref)

    private fun stored(request: String, ref: String = "CRM") = CustomerTool(
        name = "crm_note", description = "Wrote a note.", parameters = "", request = request, credentialRef = ref, responseTransform = "",
    )

    @Test
    fun `reads the cases the engine reads`() {
        assertTrue(cases.size >= 60)
        for ((request, misplaced) in cases) assertEquals(misplaced, KeyPlaces.misplaced(request), request)
    }

    @Test
    fun `reads the header names the engine reads, and finds a stored value under any other`() {
        fun names(of: String) = fixture.getValue(of).jsonArray.map { it.jsonPrimitive.content }
        fun request(name: String, value: String) = """{"url":"https://crm.example.com/mcp","headers":{"X-Team":"a","$name":"$value"}}"""
        for (name in names("keyHeaders")) {
            assertTrue(KeyPlaces.isKeyHeader(name), name)
            assertFalse(KeyPlaces.inOtherHeader(request(name, "Bearer {{credential.token}}")), name)
        }
        for (name in names("otherHeaders")) {
            assertFalse(KeyPlaces.isKeyHeader(name), name)
            assertTrue(KeyPlaces.inOtherHeader(request(name, "x-{{ credential.token }}")), name)
            assertFalse(KeyPlaces.inOtherHeader(request(name, "{{args.token}}")), name)
        }
        for (none in listOf("", "{", "[]", "{}", """{"headers":null}""", """{"headers":["{{credential.token}}"]}""")) assertFalse(KeyPlaces.inOtherHeader(none), none)
    }

    @Test
    fun `what is no request places no key`() {
        for (request in listOf("", "{", "[]", "null", "{}", """{"url":null,"headers":null,"query":null,"body":null}""", """{"url":5,"headers":[],"body":7}""")) {
            assertNull(KeyPlaces.misplaced(request), request)
        }
        assertEquals("{{credential.token}}", KeyPlaces.misplaced("""{"query":["{{credential.token}}"]}"""))
    }

    @Test
    fun `a refusal has its code and names the placeholder`() {
        val refused = assertFailsWith<InvalidInputException> { KeyPlaces.require(tool(inBody), null) }
        assertEquals(ToolMessage.TOOL_KEY_PLACE_NOT_ALLOWED, refused.serverMessage)
        assertTrue("{{credential.token}} stands where a key can't go." in refused.message.orEmpty(), refused.message)
    }

    @Test
    fun `a tool that is saved already may be saved again as it is, and no other`() {
        KeyPlaces.require(tool(inBody), stored(inBody))
        KeyPlaces.require(tool(inBody), stored("""{ "url":"https://crm.example.com/v1/notes", "method":"POST", "body":{"text":"{{credential.token}}"} }"""))
        for (other in listOf(
            stored(inBody, ref = "WIKI"), stored(inBody.replace("notes", "drafts")), stored(inBody.replace("token", "other")), stored("{"), stored(""),
        )) {
            assertFailsWith<InvalidInputException>(other.toString()) { KeyPlaces.require(tool(inBody), other) }
        }
    }
}
