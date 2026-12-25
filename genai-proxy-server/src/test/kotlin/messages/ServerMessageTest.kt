package com.genflowly.messages

import java.io.File
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ServerMessageTest {
    private val placeholder = Regex("""\{([A-Za-z][A-Za-z0-9]*)\}""")

    @Test
    fun `codes are unique across every enum`() {
        val duplicates = ALL_SERVER_MESSAGES.groupBy { it.name }.filterValues { it.size > 1 }.keys
        assertEquals(emptySet<String>(), duplicates)
    }

    @Test
    fun `every enum in the package is registered`() {
        val declared = File("src/main/kotlin/messages").listFiles()!!
            .mapNotNull { Regex("""enum class (\w+)\(""").find(it.readText())?.groupValues?.get(1) }
            .toSet()
        val registered = ALL_SERVER_MESSAGES.map { it::class.simpleName!! }.toSet()
        assertEquals(declared, registered)
    }

    @Test
    fun `templates leave no raw app placeholders for i18next to swallow`() {
        val offending = ALL_SERVER_MESSAGES.filter { "{{" in it.english }.map { it.name }
        assertEquals(emptyList<String>(), offending)
    }

    @Test
    fun `literals fill their own placeholders`() {
        ALL_SERVER_MESSAGES.filter { it.literals.isNotEmpty() }.forEach { message ->
            val names = placeholder.findAll(message.english).map { it.groupValues[1] }.toSet()
            assertTrue(names.containsAll(message.literals.keys), message.name)
        }
    }

    @Test
    fun `the body carries the english text, the code, its params and the detail`() {
        val body = errorResponse(ProjectMessage.PROJECT_NAME_TOO_LONG, params("max" to 100), detail = "raw")
        assertEquals("Project name must be at most 100 characters: raw", body.error)
        assertEquals("PROJECT_NAME_TOO_LONG", body.code)
        assertEquals(mapOf("max" to "100"), body.params)
        assertEquals("raw", body.detail)
    }

    @Test
    fun `literals go out as params and fill the english`() {
        val body = errorResponse(ToolMessage.TOOL_REQUEST_FIELD_VALUE_NOT_TEXT, params("field" to "query", "key" to "limit"))
        assertTrue("\"{{args.limit}}\"" in body.error, body.error)
        assertEquals("{{args.limit}}", body.params!!["argsLimitExample"])
    }

    @Test
    fun `an exception without a code answers with the fallback and none of its text (UA-715)`() {
        val leaky = IllegalArgumentException("Table CustomerCredentials, row of jane@example.com: key ending 4f2a")
        val body = errorResponseOf(leaky, GeneralMessage.INVALID_REQUEST)
        assertEquals("INVALID_REQUEST", body.code)
        assertEquals("Invalid request", body.error)
        assertEquals(null, body.detail)
        assertEquals(null, body.params)
    }

    @Test
    fun `a coded exception answers with its own code`() {
        val body = errorResponseOf(InvalidInputException(ProjectMessage.PROJECT_NAME_BLANK), GeneralMessage.INVALID_REQUEST)
        assertEquals("PROJECT_NAME_BLANK", body.code)
        assertEquals(null, body.detail)
    }

    @Test
    fun `no route builds an error body by hand`() {
        val handBuilt = Regex("""mapOf\(\s*"error" to|ErrorResponse\(\s*(error\s*=\s*)?"""")
        // These carry a code next to a field the standard body can't hold (a search setup
        // reason, the locked embedding model), and the apps read them by that code.
        val ownShape = setOf("activity/search/SearchErrors.kt", "activity/generation/SaveAIConfigPreferences.kt")
        val root = File("src/main/kotlin")
        val offenders = root.walkTopDown()
            .filter { it.isFile && it.extension == "kt" }
            .filter { it.relativeTo(root).path !in ownShape }
            .filter { handBuilt.containsMatchIn(it.readText()) }
            .map { it.path }
            .toList()
        assertEquals(emptyList<String>(), offenders)
    }
}
