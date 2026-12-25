package com.genflowly.activity

import com.genflowly.activity.moderation.registerModerationRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.ReportedEntityType
import com.genflowly.service.BlockService
import com.genflowly.service.BlockedItem
import com.genflowly.service.ContentReportService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.ReportNotAllowedException
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/** F-10 follow-up (UA-688): a reader blocks the owner of an item they can see by the item, never by an id they were handed. */
class ModerationRoutesTest {
    private val reports = mockk<ContentReportService>(relaxed = true)
    private val blocks = mockk<BlockService>(relaxed = true)
    private val profiles = mockk<CustomerProfileService>(relaxed = true)

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) { bearer("auth0") { authenticate { ApiKeyPrincipal("CU-READER") } } }
        routing { registerModerationRoutes(reports, blocks, profiles) }
    }

    private suspend fun ApplicationTestBuilder.block(body: String): HttpResponse = client.post("/api/v1/blocks") {
        bearerAuth("t")
        contentType(ContentType.Application.Json)
        setBody(body)
    }

    private suspend fun codeOf(response: HttpResponse) =
        response.status to Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content

    @Test
    fun `blocking by a conversation the reader can see blocks its owner`() = testApplication {
        setUp()
        coEvery { reports.ownerToBlock("CU-READER", ReportedEntityType.CONVERSATION, "conv-1") } returns "CU-OWNER"

        assertEquals(HttpStatusCode.OK, block("""{"entityType":"CONVERSATION","entityId":"conv-1"}""").status)

        coVerify { blocks.block("CU-READER", "CU-OWNER", BlockedItem(ReportedEntityType.CONVERSATION, "conv-1")) }
    }

    @Test
    fun `blocking by an item the reader can't see answers 403 and blocks no one`() = testApplication {
        setUp()
        coEvery { reports.ownerToBlock("CU-READER", ReportedEntityType.CONVERSATION, "conv-x") } throws ReportNotAllowedException()

        assertEquals(HttpStatusCode.Forbidden to "REPORT_NOT_ALLOWED", codeOf(block("""{"entityType":"CONVERSATION","entityId":"conv-x"}""")))

        coVerify(exactly = 0) { blocks.block(any(), any(), any()) }
    }

    @Test
    fun `a block names a person or an item`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.BadRequest to "MISSING_PARAMETER", codeOf(block("""{}""")))
        assertEquals(HttpStatusCode.OK, block("""{"targetCustomerId":"CU-OTHER"}""").status)
        coVerify { blocks.block("CU-READER", "CU-OTHER", null) }
        assertEquals(HttpStatusCode.OK, block("""{"customerId":"CU-INSTALLED-APP"}""").status)
        coVerify { blocks.block("CU-READER", "CU-INSTALLED-APP", null) }
    }

    @Test
    fun `a block made from an item is lifted by the item, and an incomplete one is refused (F-50)`() = testApplication {
        setUp()
        val lifted = client.delete("/api/v1/blocks?entityType=CONVERSATION&entityId=conv-1") { bearerAuth("t") }
        assertEquals(HttpStatusCode.OK, lifted.status)
        coVerify { blocks.unblockByItem("CU-READER", BlockedItem(ReportedEntityType.CONVERSATION, "conv-1")) }

        val incomplete = client.delete("/api/v1/blocks?entityType=NOTE&entityId=conv-1") { bearerAuth("t") }
        assertEquals(HttpStatusCode.BadRequest to "MISSING_PARAMETER", codeOf(incomplete))
    }
}
