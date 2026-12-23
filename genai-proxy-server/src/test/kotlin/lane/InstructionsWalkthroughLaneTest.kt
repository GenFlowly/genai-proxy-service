package com.genflowly.lane

import com.genflowly.activity.instruction.registerCreateInstructionRoutes
import com.genflowly.activity.instruction.registerDeleteInstructionRoutes
import com.genflowly.activity.instruction.registerGetCustomerInstructionListRoutes
import com.genflowly.activity.instruction.registerGetInstructionVersionRoutes
import com.genflowly.activity.part.registerPartRoutes
import com.genflowly.activity.versioning.registerVersioningRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.service.CustomerProfileService
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import java.io.File
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * scripts/instructions-walkthrough.py, with --budgets, against the part,
 * instruction and versioning routes served on a local port over
 * [InstructionsStack] (DynamoDB Local): two accounts, each known by a
 * credential made up for this run, which only this server accepts. The
 * script's exit status is the verdict; its table is printed.
 *
 * Tagged "walkthrough": `./gradlew walkthroughTest` runs it (python3 on the
 * PATH), `./gradlew test` doesn't. Its timings are this machine's, not a
 * budget.
 */
@Tag("walkthrough")
class InstructionsWalkthroughLaneTest {

    @BeforeEach
    fun setUp() = InstructionsStack.recreateTables()

    @Test
    fun `the walkthrough passes against the routes on DynamoDB Local`() {
        val stack = InstructionsStack()
        val profiles = mockk<CustomerProfileService>(relaxed = true)
        val accounts = mapOf("lane-${UUID.randomUUID()}" to "CU-lane-first", "lane-${UUID.randomUUID()}" to "CU-lane-second")
        val server = embeddedServer(Netty, port = 0, host = "127.0.0.1") {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("auth0") { authenticate { null } }
                bearer("apiKey") { authenticate { credential -> accounts[credential.token]?.let { ApiKeyPrincipal(it) } } }
            }
            routing {
                registerPartRoutes(stack.parts, stack.versioning, stack.instructions, profiles)
                registerCreateInstructionRoutes(stack.instructions, profiles, stack.versioning)
                registerVersioningRoutes(stack.versioning, profiles)
                registerGetInstructionVersionRoutes(stack.instructions, profiles)
                registerGetCustomerInstructionListRoutes(stack.instructions, profiles)
                registerDeleteInstructionRoutes(stack.instructions, profiles)
            }
        }.start(wait = false)
        val dir = Files.createTempDirectory("walkthrough-lane").toFile()
        try {
            val port = runBlocking { server.engine.resolvedConnectors().first().port }
            val (first, second) = accounts.keys.toList().mapIndexed { i, credential ->
                File(dir, "credential-$i").apply { writeText(credential) }
            }
            val process = ProcessBuilder("python3", "scripts/instructions-walkthrough.py", "--budgets")
                .redirectErrorStream(true)
                .apply {
                    environment().apply {
                        put("API_BASE", "http://127.0.0.1:$port")
                        put("TOKEN_FILE", first.path)
                        put("SECOND_TOKEN_FILE", second.path)
                        put("SECOND_CUSTOMER_ID", accounts.getValue(second.readText()))
                    }
                }
                .start()
            val output = process.inputStream.bufferedReader().readText()
            check(process.waitFor(10, TimeUnit.MINUTES)) { "the walkthrough didn't finish" }
            println(output)
            assertEquals(0, process.exitValue(), output)
        } finally {
            dir.deleteRecursively()
            server.stop(500, 2000)
        }
    }
}
