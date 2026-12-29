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
import com.genflowly.models.Space
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.UsageRollupRepository
import com.genflowly.service.AgentSpecFixture
import com.genflowly.service.BuildSyncService
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.ConversationService
import com.genflowly.service.ItemLists
import com.genflowly.service.orchestratorOver
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.authenticate
import io.ktor.server.auth.bearer
import io.ktor.server.auth.principal
import io.ktor.server.engine.connector
import io.ktor.server.engine.embeddedServer
import io.ktor.server.netty.Netty
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.request.header
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.mockk.mockk
import io.netty.channel.ChannelOption
import java.net.URI
import java.time.Instant
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient

/**
 * GET /chat, the lists of instructions and parts, a turn at an engine that takes 1.5 s or waits for the test ([Engine]), learning from a chat, forking it and syncing it to a Mac, over the real services and repositories, as [HeapServer] starts it in a JVM of its own
 * with production's flags. Argument: DynamoDB Local's endpoint. `-Dunlimited` lifts the limits, to
 * measure what a read takes; `/peak` answers the most heap (KB) that survived a collection since it
 * was last asked, and starts the sampling; `/held` what the reads' budget holds, `/held-threads` what the running turns' does.
 */
fun main(args: Array<String>) {
    val ddb = DynamoDbClient.builder().endpointOverride(URI.create(args[0])).region(Region.US_EAST_1)
        .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create("local", "local"))).build()
    val logger = KotlinLogging.logger("ConversationHeapServer")
    val limits = ConversationLimits()
    val reads = ConversationReads(
        if (System.getProperty("unlimited") == null) limits
        else limits.copy(readHeapBytes = 1L shl 40, budgetBytes = 1L shl 60, clientBudgetBytes = 1L shl 60, threadBudgetBytes = 1L shl 60)
    )
    val conversations = ConversationRepository(ddb, logger, UsageRollupRepository(ddb, logger), reads = reads)
    val service = ConversationService(
        conversations, ShareRepository(ddb, logger), CustomerProfileRepository(ddb, logger), ProjectRepository(ddb, logger),
        CustomerBlockRepository(ddb, logger), ContentFilter(emptyList()),
    )
    val items = ItemLimits()
    val lists = ItemLists(ddb, reads, if (System.getProperty("unlimited") == null) items else items.copy(publicHeapBytes = 1L shl 40))
    val engine = Engine()
    val turns = orchestratorOver(service, conversations, reads, runMs = 0, engine = engine::answer)
    val projects = ProjectRepository(ddb, logger)
    val management = ConversationManagementService(
        service, conversations, ShareRepository(ddb, logger), projects, mockk(relaxed = true), mockk(relaxed = true), mockk(), mockk(), mockk(relaxed = true), mockk(),
        mockk(relaxed = true), ContentFilter(emptyList()), reads = reads,
    )
    val agents = AgentSpecFixture()
    val sync = BuildSyncService(
        conversations, projects, mockk(), management, agents.graphRepo, agents.graphService, agents.specService, BuildSyncSequenceRepository(ddb, logger), CodingAuditRepository(ddb, logger, { _, _ -> null }),
    )
    val heap = Sampler().apply { isDaemon = true; start() }
    val server = embeddedServer(Netty, configure = {
        connector { port = 0 }
        // What the client hasn't taken stays with the server, not in as large a buffer as the system has to spare.
        configureBootstrap = { childOption(ChannelOption.SO_SNDBUF, 64 * 1024) }
    }) {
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
            get("/engine/hold") { engine.hold(); call.respondText("0") }
            get("/engine/answer") { engine.answerAll(); call.respondText("0") }
            get("/engine/running") { call.respondText(engine.running.toString()) }
            authenticate("auth0") {
                get("/api/v1/turn") {
                    val customer = call.principal<ApiKeyPrincipal>()!!.customerId
                    val (chat, after) = listOf("conversationId", "after").map { call.request.queryParameters[it]!! }
                    turns.processTextGenerateStreamRequest(listOf(AIConfig(AIVendor.OPENAI, "model")), "", "", "And then?", chat, after, "REACT_APP", customer).flow.collect {}
                    call.respondText("answered")
                }
                get("/api/v1/learn") {
                    val (chat, after) = listOf("conversationId", "after").map { call.request.queryParameters[it]!! }
                    call.respondText(service.getThreadTail(chat, after, call.principal<ApiKeyPrincipal>()!!.customerId, keep = 12, maxChars = 2_000).size.toString())
                }
                get("/api/v1/fork") {
                    val (chat, after) = listOf("conversationId", "after").map { call.request.queryParameters[it]!! }
                    val customer = call.principal<ApiKeyPrincipal>()!!.customerId
                    val fork = management.forkConversation(chat, after, customer).conversationId
                    call.respondText("$fork ${service.getLatestMessageId(fork, customer)}")
                }
                // A Mac's push of one message, and its first pull, page by page.
                get("/api/v1/sync") {
                    val customer = call.principal<ApiKeyPrincipal>()!!.customerId
                    val (chat, after) = listOf("conversationId", "after").map { call.request.queryParameters[it]!! }
                    val pushed = sync.push(customer, Json.parseToJsonElement(
                        """{"conversations":[],"messages":[{"id":"${UUID.randomUUID()}","conversationId":"$chat","role":"user","text":"From the Mac","previousMessageId":"$after","createdAt":"${Instant.now()}"}]}"""
                    ).jsonObject)
                    check(pushed.rejected.isEmpty()) { "${pushed.rejected}" }
                    val pulled = mutableSetOf<String>()
                    var cursor: String? = null
                    do {
                        val page = reads.leased(customer) { sync.pull(customer, cursor, 200, spaces = setOf(Space.BUILD, Space.CHAT)) }
                        page.getValue("messages").jsonArray.mapTo(pulled) { it.jsonObject.getValue("id").jsonPrimitive.content }
                        cursor = page.getValue("cursor").jsonPrimitive.content
                    } while (page.getValue("hasMore").jsonPrimitive.boolean)
                    call.respondText(pulled.size.toString())
                }
            }
        }
    }.start(wait = false)
    println("PORT " + runBlocking { server.engine.resolvedConnectors().first().port })
    Thread.currentThread().join()
}

/** An engine that takes 1.5 s over a turn; while it is told to [hold], over every turn until [answerAll]. */
private class Engine {
    private val held = MutableStateFlow(false)
    private val turns = AtomicInteger()
    val running: Int get() = turns.get()

    fun hold() { held.value = true }

    fun answerAll() { held.value = false }

    suspend fun answer() {
        turns.incrementAndGet()
        try {
            if (held.value) held.first { !it } else delay(1_500)
        } finally {
            turns.decrementAndGet()
        }
    }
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
