package com.genflowly.heap

import com.genflowly.activity.conversation.registerGetConversationRoutes
import com.genflowly.activity.instruction.registerGetCustomerInstructionListRoutes
import com.genflowly.activity.part.registerPartRoutes
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.config.ItemLimits
import com.genflowly.config.configureRequestErrors
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.UsageRollupRepository
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationService
import com.genflowly.service.ItemLists
import com.genflowly.service.orchestratorOver
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.authenticate
import io.ktor.server.auth.bearer
import io.ktor.server.auth.principal
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.request.header
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.mockk.mockk
import java.net.URI
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient

/**
 * GET /chat, the lists of instructions and parts, and a turn at an engine that takes 1.5 s, over the real services and repositories, as [HeapServer] starts it in a JVM of its own
 * with production's flags. Argument: DynamoDB Local's endpoint. `-Dunlimited` lifts the limits, to
 * measure what a read takes; `/peak` answers the most heap (KB) that survived a collection since it
 * was last asked, and starts the sampling; `/held` what the reads' budget holds.
 */
fun main(args: Array<String>) {
    val ddb = DynamoDbClient.builder().endpointOverride(URI.create(args[0])).region(Region.US_EAST_1)
        .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create("local", "local"))).build()
    val logger = KotlinLogging.logger("ConversationHeapServer")
    val limits = ConversationLimits()
    val reads = ConversationReads(
        if (System.getProperty("unlimited") == null) limits
        else limits.copy(readHeapBytes = 1L shl 40, budgetBytes = 1L shl 60, clientBudgetBytes = 1L shl 60)
    )
    val conversations = ConversationRepository(ddb, logger, UsageRollupRepository(ddb, logger), reads = reads)
    val service = ConversationService(
        conversations, ShareRepository(ddb, logger), CustomerProfileRepository(ddb, logger), ProjectRepository(ddb, logger),
        CustomerBlockRepository(ddb, logger), ContentFilter(emptyList()),
    )
    val items = ItemLimits()
    val lists = ItemLists(ddb, reads, if (System.getProperty("unlimited") == null) items else items.copy(publicHeapBytes = 1L shl 40))
    val turns = orchestratorOver(service, conversations, reads, runMs = 1_500)
    val heap = Sampler().apply { isDaemon = true; start() }
    val server = embeddedServer(Netty, port = 0) {
        configureRequestErrors()
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing {
            registerGetConversationRoutes(mockk(relaxed = true), service, reads)
            registerGetCustomerInstructionListRoutes(lists.instructions, mockk(relaxed = true), reads)
            registerPartRoutes(lists.parts, mockk(), lists.instructions, mockk(relaxed = true), reads)
            get("/peak") { call.respondText(heap.peakKb().toString()) }
            get("/held") { call.respondText(reads.inUse.toString()) }
            get("/held-threads") { call.respondText(reads.threadsInUse.toString()) }
            authenticate("auth0") {
                get("/api/v1/turn") {
                    val customer = call.principal<ApiKeyPrincipal>()!!.customerId
                    val (chat, after) = listOf("conversationId", "after").map { call.request.queryParameters[it]!! }
                    turns.processTextGenerateStreamRequest(listOf(AIConfig(AIVendor.OPENAI, "model")), "", "", "And then?", chat, after, "REACT_APP", customer).flow.collect {}
                    call.respondText("answered")
                }
            }
        }
    }.start(wait = false)
    println("PORT " + runBlocking { server.engine.resolvedConnectors().first().port })
    Thread.currentThread().join()
}

private class Sampler : Thread("heap-sampler") {
    @Volatile private var on = false
    @Volatile private var peak = 0L

    fun peakKb(): Long = (peak / 1024).also { peak = 0; on = true }

    override fun run() {
        val runtime = Runtime.getRuntime()
        while (true) {
            sleep(15)
            if (!on) continue
            System.gc()
            peak = maxOf(peak, runtime.totalMemory() - runtime.freeMemory())
        }
    }
}
