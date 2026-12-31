package com.genflowly.config

import com.genflowly.repository.batchGetWithRetry
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import com.genflowly.di.appModule
import com.genflowly.messages.DatabaseBusyException
import com.genflowly.messages.refusal
import com.genflowly.observability.Metrics
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.DeveloperApiKeyRepository
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.KeySave
import com.genflowly.repository.LIVE_ROW
import com.genflowly.repository.LIVE_ROW_NAMES
import com.genflowly.service.DeveloperApiKeyCheck
import com.genflowly.service.DeveloperApiKeyService
import com.sun.net.httpserver.HttpServer
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.authenticate
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.koin.dsl.koinApplication
import org.koin.dsl.module
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.awscore.exception.AwsErrorDetails
import software.amazon.awssdk.core.exception.ApiCallAttemptTimeoutException
import software.amazon.awssdk.core.exception.ApiCallTimeoutException
import software.amazon.awssdk.core.exception.SdkClientException
import software.amazon.awssdk.core.exception.SdkException
import software.amazon.awssdk.core.interceptor.ExecutionAttributes
import software.amazon.awssdk.core.retry.RetryPolicyContext
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.DynamoDbClientBuilder
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.CancellationReason
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.TransactionConflictException
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URI
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.time.measureTime

/**
 * A database that takes a call and doesn't answer: the caller is told to try again, nothing is
 * stored twice, and a request that stored something isn't refused for time.
 */
class DatabaseTimeLimitsTest {

    private val limits = DatabaseTimeLimits(tryLimit = 1.seconds, readLimit = 2.seconds)
    /** How long the SDK alone waits for one answer. */
    private val aTryOfTheSdk = 30.seconds
    private val database = SilentDatabase()
    private val dynamo: DynamoDbClient = client { timeLimited(limits) }

    private fun client(configured: DynamoDbClientBuilder.() -> DynamoDbClientBuilder): DynamoDbClient = DynamoDbClient.builder()
        .region(Region.US_EAST_1)
        .endpointOverride(database.address)
        .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create("test", "test")))
        .configured()
        .build()

    private val registry = SimpleMeterRegistry().also { Metrics.init(it, service = "test") }

    @AfterTest
    fun close() {
        dynamo.close()
        database.close()
    }

    /** DynamoDB's wire on this machine. [answers] decides about each call: a status and a body, or null for silence. */
    private class SilentDatabase : AutoCloseable {
        class Sent(val operation: String, val body: JsonObject)

        val sent = CopyOnWriteArrayList<Sent>()

        @Volatile
        var answers: (Sent) -> Pair<Int, String>? = { 200 to "{}" }

        /** Half of this answer is sent, and then nothing. */
        val half = 200 to """{"Item":{"text":{"S":"${"x".repeat(2_000)}"}}}"""

        private val closing = CountDownLatch(1)
        private val threads = Executors.newCachedThreadPool()
        private val http = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0).apply {
            executor = threads
            createContext("/") { exchange ->
                val call = Sent(
                    exchange.requestHeaders.getFirst("X-Amz-Target").substringAfter('.'),
                    Json.parseToJsonElement(exchange.requestBody.readBytes().decodeToString()).jsonObject,
                )
                sent += call
                val answer = answers(call)
                if (answer == null) closing.await() else runCatching {
                    exchange.responseHeaders.add("Content-Type", "application/x-amz-json-1.0")
                    exchange.sendResponseHeaders(answer.first, answer.second.length.toLong())
                    if (answer == half) {
                        exchange.responseBody.write(answer.second.toByteArray().copyOf(answer.second.length / 2))
                        exchange.responseBody.flush()
                        closing.await()
                    }
                    exchange.responseBody.write(answer.second.toByteArray())
                }
                exchange.close()
            }
            start()
        }
        val address: URI = URI("http://127.0.0.1:${http.address.port}")

        fun sent(operation: String) = sent.filter { it.operation == operation }

        /** The token of each transaction sent. */
        fun tokens() = sent("TransactWriteItems").map { assertNotNull(it.body["ClientRequestToken"]?.jsonPrimitive?.content) }

        /** Silence for the first [times] calls of [operation], then [then]; every other call is answered. */
        fun silentFor(times: Int, operation: String, then: Pair<Int, String> = 200 to "{}") {
            answers = { call -> if (call.operation != operation) 200 to "{}" else if (sent(operation).size <= times) null else then }
        }

        override fun close() {
            closing.countDown()
            http.stop(0)
            threads.shutdownNow()
        }
    }

    /** DynamoDB's answer to a transaction it cancelled for [reasons]. */
    private fun cancelled(vararg reasons: String) = 400 to
        """{"__type":"com.amazonaws.dynamodb.v20120810#TransactionCanceledException","Message":"cancelled",""" +
        """"CancellationReasons":[${reasons.joinToString(",") { """{"Code":"$it"}""" }}]}"""
    private val throttled = 400 to """{"__type":"com.amazonaws.dynamodb.v20120810#ProvisionedThroughputExceededException","message":"busy"}"""

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: String) = AttributeValue.builder().n(value).build()
    private val key = mapOf("id" to s("row-1"))
    private val read = GetItemRequest.builder().tableName("Rows").key(key).build()
    private val put = PutItemRequest.builder().tableName("Rows").item(key + ("text" to s("hello"))).build()

    private fun update(expression: String, condition: String? = null, values: Map<String, AttributeValue> = mapOf(":v" to s("x"))) =
        UpdateItemRequest.builder().tableName("Rows").key(key).updateExpression(expression).conditionExpression(condition)
            .expressionAttributeNames(mapOf("#id" to "id", "#a" to "a")).expressionAttributeValues(values).build()

    /** An update of a conversation that is there and wasn't deleted, with the repository's own condition. */
    private fun live(expression: String, values: Map<String, AttributeValue> = mapOf(":v" to s("x"))) =
        update(expression, LIVE_ROW, values).toBuilder().key(mapOf("customerId" to s("CU-1"), "conversationId" to s("C-1")))
            .expressionAttributeNames(LIVE_ROW_NAMES + ("#a" to "a")).build()

    /** The server's own order: the limits, then a route that reads, and one that stores something first. */
    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        application {
            configureRequestErrors()
            configureDatabaseTimeLimits()
        }
        routing {
            get("/read") {
                withContext(Dispatchers.IO) { dynamo.getItem(read) }
                call.respondText("read")
            }
            get("/store-then-read") {
                withContext(Dispatchers.IO) { dynamo.putItem(put) }
                withContext(Dispatchers.IO) { dynamo.getItem(read) }
                call.respondText("read")
            }
            get("/batch") {
                dynamo.batchGetWithRetry("Rows", listOf(key))
                call.respondText("read")
            }
            get("/store-then-batch") {
                withContext(Dispatchers.IO) { dynamo.putItem(put) }
                dynamo.batchGetWithRetry("Rows", listOf(key))
                call.respondText("read")
            }
            get("/store-while-reading") {
                coroutineScope {
                    val reading = async(Dispatchers.IO) { dynamo.getItem(read) }
                    while (database.sent("GetItem").isEmpty()) delay(5)
                    withContext(Dispatchers.IO) { dynamo.putItem(put) }
                    reading.await()
                }
                call.respondText("read")
            }
            get("/look-then-read") {
                withContext(Dispatchers.IO) { dynamo.describeTable { it.tableName("Rows") } }
                withContext(Dispatchers.IO) { dynamo.getItem(read) }
                call.respondText("read")
            }
        }
    }

    @Test
    fun `a request whose read gets no answer is told to try again, and the row isn't named`() = testApplication {
        setUp()
        database.answers = { null }

        val answer = client.get("/read")

        val body = Json.parseToJsonElement(answer.bodyAsText()).jsonObject
        assertEquals(HttpStatusCode.ServiceUnavailable, answer.status, "$body")
        assertEquals("SERVER_BUSY", body["code"]?.jsonPrimitive?.content)
        assertEquals("5", answer.headers[HttpHeaders.RetryAfter])
        assertFalse("row-1" in "$body" || "Rows" in "$body", "$body")
        val counted = registry.find("database_read_timeout_total").counters().single()
        assertEquals(1.0, counted.count())
        assertEquals("GetItem", counted.id.getTag("operation"))
    }

    @Test
    fun `a request that stored something waits for its read, so nobody sends it again`() = testApplication {
        setUp()
        database.silentFor(3, "GetItem")

        val answer = client.get("/store-then-read")

        assertEquals(HttpStatusCode.OK, answer.status, answer.bodyAsText())
        assertTrue(database.sent("GetItem").size > 3)
        // The next request starts anew.
        database.answers = { null }
        assertEquals(HttpStatusCode.ServiceUnavailable, client.get("/read").status)
    }

    /** The apps send again by themselves what is SERVER_BUSY (UA-872). */
    @Test
    fun `only a request that stored nothing is told that the database is busy`() = testApplication {
        setUp()
        val unread = 200 to """{"UnprocessedKeys":{"Rows":{"Keys":[{"id":{"S":"row-1"}}]}}}"""
        database.answers = { if (it.operation == "BatchGetItem") unread else 200 to "{}" }
        suspend fun code(path: String) = client.get(path).let { it.status to Json.parseToJsonElement(it.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content }

        assertEquals(HttpStatusCode.ServiceUnavailable to "SERVER_BUSY", code("/batch"))
        assertEquals(HttpStatusCode.InternalServerError to "INTERNAL_ERROR", code("/store-then-batch"))
        assertEquals(HttpStatusCode.ServiceUnavailable to "SERVER_BUSY", code("/batch"), "the next request starts anew")

        database.answers = { if (it.operation == "GetItem") null else 200 to "{}" }
        assertEquals(HttpStatusCode.InternalServerError to "INTERNAL_ERROR", code("/store-while-reading"))
    }

    @Test
    fun `a request that asks what a table has is one that reads`() = testApplication {
        setUp()
        for (silent in listOf("DescribeTable", "GetItem")) {
            database.answers = { if (it.operation == silent) null else 200 to "{}" }
            assertEquals(HttpStatusCode.ServiceUnavailable, client.get("/look-then-read").status, silent)
        }
        database.answers = { 200 to "{}" }
        assertEquals(HttpStatusCode.OK, client.get("/look-then-read").status)
    }

    @Test
    fun `a read that is refused for now and then gets no answer is over at the read's limit`() = testApplication {
        setUp()
        database.answers = { if (database.sent.size % 2 == 1) throttled else null }
        val took = measureTime { assertEquals(HttpStatusCode.ServiceUnavailable, client.get("/read").status) }
        assertTrue(database.sent.size > 1)
        assertTrue(took < aTryOfTheSdk, "$took")
    }

    @Test
    fun `work outside a request waits for its read as well`() {
        database.silentFor(3, "GetItem")
        val took = measureTime { dynamo.getItem(read) }
        assertTrue(database.sent.size > 3)
        assertTrue(took < aTryOfTheSdk, "$took")
    }

    @Test
    fun `a write that ends the same is sent again after a try's limit`() {
        database.silentFor(1, "PutItem")
        val took = measureTime { dynamo.putItem(put) }
        assertTrue(took < aTryOfTheSdk, "$took")
        assertTrue(database.sent.size > 1)
        assertEquals(1, database.sent.map { it.body }.toSet().size)
    }

    @Test
    fun `a call that stops in the middle of its answer is sent again`() {
        database.answers = { if (database.sent.size == 1) database.half else 200 to """{"Item":{"text":{"S":"whole"}}}""" }
        assertEquals("whole", dynamo.getItem(read).item().getValue("text").s())
        assertTrue(database.sent.size > 1)
    }

    @Test
    fun `a transaction is sent again under the token of its first try, also while that one is being done`() {
        val writes = TransactWriteItemsRequest.builder()
            .transactItems({ it.put { row -> row.tableName("Rows").item(key).conditionExpression("attribute_not_exists(id)") } }).build()
        database.answers = {
            when (database.sent.size) {
                1 -> null
                2 -> 400 to """{"__type":"com.amazonaws.dynamodb.v20120810#TransactionInProgressException","Message":"in progress"}"""
                else -> 200 to "{}"
            }
        }

        dynamo.transactWriteItems(writes)

        assertTrue(database.tokens().size > 2)
        assertEquals(1, database.tokens().toSet().size, "${database.tokens()}")
    }

    /** What a busy database does to one write: no answer, a conflict, a table without capacity, in turn. */
    private fun busy(): Pair<Int, String>? = when (database.sent.size % 3) {
        1 -> null
        2 -> cancelled("None", "TransactionConflict")
        else -> cancelled("ThrottlingError", "None")
    }

    private val transaction = TransactWriteItemsRequest.builder()
        .transactItems({ it.put { row -> row.tableName("Rows").item(key).conditionExpression("attribute_not_exists(id)") } }).build()

    @Test
    fun `a transaction that meets silence and a busy table is one call of nine tries, whatever each of them met`() {
        val limits = DatabaseTimeLimits(tryLimit = 300.milliseconds)
        client { timeLimited(limits) }.use { dynamo ->
            database.answers = { if (database.sent.size <= 8) busy() else 200 to "{}" }
            dynamo.transactWriteItems(transaction)
            assertEquals(9, database.sent.size)
            assertEquals(1, database.tokens().toSet().size, "${database.tokens()}")

            database.sent.clear()
            database.answers = { busy() }
            val took = measureTime { assertFailsWith<TransactionCanceledException> { dynamo.transactWriteItems(transaction) } }
            assertEquals(9, database.sent.size)
            assertEquals(1, database.tokens().toSet().size, "${database.tokens()}")
            assertTrue(took < aTryOfTheSdk, "$took")
        }
    }

    @Test
    fun `a transaction that a condition had a part in cancelling is sent once`() {
        database.answers = { cancelled("ConditionalCheckFailed", "TransactionConflict") }
        assertFailsWith<TransactionCanceledException> { dynamo.transactWriteItems(transaction) }
        assertEquals(1, database.sent.size)
    }

    @Test
    fun `a checked key that meets another write is stored by a later try, and one that can't be leaves its waiting place`() = runBlocking<Unit> {
        val keys = CustomerCredentialsRepository(dynamo, KotlinLogging.logger("DatabaseTimeLimitsTest"))
        database.answers = { call ->
            if (call.operation == "TransactWriteItems" && database.sent(call.operation).size <= 2) cancelled("None", "TransactionConflict") else 200 to "{}"
        }
        assertIs<KeySave.Saved>(keys.promoteStagedApiKey("CU1", "OPENAI", "ciphertext"))
        assertEquals(3, database.sent("TransactWriteItems").size)
        assertEquals(1, database.tokens().toSet().size, "${database.tokens()}")
        assertEquals(0, database.sent("DeleteItem").size)

        val withoutReasons = 400 to """{"__type":"com.amazonaws.dynamodb.v20120810#TransactionCanceledException","Message":"cancelled"}"""
        for (answer in listOf(cancelled("None", "TransactionConflict"), withoutReasons, cancelled("ValidationError", "None"))) {
            database.sent.clear()
            database.answers = { call -> if (call.operation == "TransactWriteItems") answer else 200 to "{}" }
            assertFailsWith<TransactionCanceledException>("$answer") { keys.promoteStagedApiKey("CU1", "OPENAI", "ciphertext") }
            assertEquals(1, database.sent("DeleteItem").size, "$answer")
        }
    }

    /** The client's repeats inside the sequence's own would be nine tries for each of its forty, all in the account's turn. */
    @Test
    fun `a sync number that a busy table refuses is tried again by the sequence alone, and one without an answer by the client`() = runBlocking<Unit> {
        val sequence = BuildSyncSequenceRepository(dynamo, KotlinLogging.logger("DatabaseTimeLimitsTest"))
        database.answers = { call ->
            if (call.operation == "TransactWriteItems" && database.sent(call.operation).size <= 5) cancelled("None", "ThrottlingError") else 200 to "{}"
        }
        assertEquals(1, sequence.allocate("CU1") { emptyList() })
        assertEquals(6, database.tokens().toSet().size, "each try is a transaction of its own")
        assertEquals(6, database.sent("GetItem").size)

        database.sent.clear()
        database.silentFor(1, "TransactWriteItems")
        assertEquals(1, sequence.allocate("CU1") { emptyList() })
        assertTrue(database.tokens().size > 1)
        assertEquals(1, database.tokens().toSet().size, "${database.tokens()}")
    }

    @Test
    fun `a write that would count twice waits for its answer and is sent once`() {
        database.answers = { Thread.sleep(2 * limits.tryLimit.inWholeMilliseconds); 200 to "{}" }
        dynamo.updateItem(update("ADD hits :v", values = mapOf(":v" to n("1"))))
        dynamo.putItem(put.toBuilder().conditionExpression("attribute_not_exists(id)").build())
        dynamo.deleteItem { it.tableName("Rows").key(key).returnValues(ReturnValue.ALL_OLD) }
        assertEquals(listOf("UpdateItem", "PutItem", "DeleteItem"), database.sent.map { it.operation })
    }

    @Test
    fun `only a write that leaves the same rows is sent again early`() {
        val one = mapOf(":v" to n("1"))
        listOf(
            put,
            put.toBuilder().returnValues(ReturnValue.NONE).build(),
            DeleteItemRequest.builder().tableName("Rows").key(key).build(),
            BatchWriteItemRequest.builder().build(),
            TransactWriteItemsRequest.builder().build(),
            update("SET #a = :v"),
            update("SET #a = :v, b = if_not_exists(b, :v), c.d = :v\n REMOVE e, #a.f"),
            update("REMOVE a", values = emptyMap()),
            update("ADD tags :v DELETE others :v", values = mapOf(":v" to AttributeValue.builder().ss("x").build())),
            update("SET a = :v", condition = "attribute_exists(id)"),
            update("set a = :v", condition = "attribute_exists(#id) and attribute_exists(id)"),
            update("SET a = :v").toBuilder().returnValues(ReturnValue.ALL_NEW).build(),
            update("SET a = :v", condition = "attribute_exists(#id) AND attribute_not_exists(archivedAt)"),
            live("SET #a = :v, readAt = :v"),
        ).forEach { assertTrue(it.endsTheSameTwice(), "$it") }

        listOf(
            put.toBuilder().conditionExpression("attribute_exists(id)").build(),
            put.toBuilder().returnValues(ReturnValue.ALL_OLD).build(),
            DeleteItemRequest.builder().tableName("Rows").key(key).conditionExpression("attribute_exists(id)").build(),
            DeleteItemRequest.builder().tableName("Rows").key(key).returnValues(ReturnValue.ALL_OLD).build(),
            update("ADD hits :v", values = one),
            update("SET a = :v ADD hits :n", values = mapOf(":v" to s("x"), ":n" to n("1"))),
            update("SET hits = hits + :v", values = one),
            update("SET hits = if_not_exists(hits, :v) + :v", values = one),
            update("SET items = list_append(items, :v)"),
            update("SET before = #a, #a = :v"),
            update("SET #a = if_not_exists(b, :v)"),
            update("REMOVE items[0]"),
            update("SET a = :v", condition = "attribute_exists(b)"),
            update("SET a = :v", condition = "attribute_not_exists(id)"),
            update("SET a = :v", condition = "attribute_exists(id) AND version = :v"),
            update("SET a = :v", condition = "attribute_exists(id) AND attribute_not_exists(b)"),
            update("SET archivedAt = :v", condition = "attribute_exists(id) AND attribute_not_exists(archivedAt)"),
            live("SET #aa = :v"),
            live("ADD hits :v", values = one),
            update("SET a = :v", condition = "attribute_exists(id) AND (attribute_not_exists(archivedAt) OR a = :v)"),
            update("SET a = :v", condition = "attribute_exists(id) OR attribute_exists(b)"),
            update("SET a = :v").toBuilder().returnValues(ReturnValue.UPDATED_OLD).build(),
            UpdateItemRequest.builder().tableName("Rows").key(key).build(),
            QueryRequest.builder().build(),
        ).forEach { assertFalse(it.endsTheSameTwice(), "$it") }
    }

    @Test
    fun `a call keeps the limits it set itself`() {
        database.answers = { null }
        val own = read.toBuilder().overrideConfiguration { it.apiCallAttemptTimeout(Duration.ofSeconds(20)).apiCallTimeout(Duration.ofSeconds(4)) }.build()
        assertFailsWith<ApiCallTimeoutException> { dynamo.getItem(own) }
        assertFalse(database.sent.size > 1, "sent ${database.sent.size} times")
    }

    @Test
    fun `the limits come from the environment`() {
        fun limits(vararg vars: Pair<String, String>) = DatabaseTimeLimits.fromEnv { vars.toMap()[it] }
        assertEquals(DatabaseTimeLimits(5.seconds, 15.seconds), limits())
        assertEquals(DatabaseTimeLimits(3.seconds, 10.seconds), limits("DATABASE_TRY_TIMEOUT_SECONDS" to " 3 ", "DATABASE_READ_TIMEOUT_SECONDS" to "10"))
        assertEquals(DatabaseTimeLimits(), limits("DATABASE_TRY_TIMEOUT_SECONDS" to "0", "DATABASE_READ_TIMEOUT_SECONDS" to "soon"))
        assertEquals(DatabaseTimeLimits(1.seconds, 8.seconds), limits("DATABASE_TRY_TIMEOUT_SECONDS" to "1"), "a read is over its limit before it is out of tries")
    }

    @Test
    fun `however many tries got no answer or met a busy table, the next one is sent again, while other failures have their shared budget`() {
        val policy = dynamo.serviceClientConfiguration().overrideConfiguration().retryPolicy().get()
        fun sentAgain(failure: SdkException) = policy.aggregateRetryCondition().shouldRetry(
            RetryPolicyContext.builder().exception(failure).retriesAttempted(0).executionAttributes(ExecutionAttributes()).build()
        )
        fun details(code: String) = AwsErrorDetails.builder().errorCode(code).build()
        fun cancelled(vararg reasons: String): SdkException = TransactionCanceledException.builder()
            .cancellationReasons(reasons.map { CancellationReason.builder().code(it).build() })
            .awsErrorDetails(details("TransactionCanceledException")).build() as SdkException
        val passing = listOf<SdkException>(
            ApiCallAttemptTimeoutException.create(1_000),
            cancelled("None", "TransactionConflict"),
            cancelled("ThrottlingError"),
            cancelled("ProvisionedThroughputExceeded", "None", "TransactionConflict"),
            TransactionConflictException.builder().awsErrorDetails(details("TransactionConflictException")).build() as SdkException,
        )
        val broken = SdkClientException.create("reset", IOException("reset"))

        passing.forEach { failure -> assertTrue((1..1_000).all { sentAgain(failure) }, "$failure") }
        assertEquals(100, (1..1_000).count { sentAgain(broken) })
        passing.forEach { assertTrue(sentAgain(it), "also once the others have used the budget up: $it") }
        assertFalse(sentAgain(cancelled("TransactionConflict", "ConditionalCheckFailed")))

        DynamoDbClient.builder().region(Region.US_EAST_1).build().use { plain ->
            val own = plain.serviceClientConfiguration().overrideConfiguration().retryPolicy().get()
            assertEquals(own.numRetries(), policy.numRetries())
            assertEquals(own.backoffStrategy(), policy.backoffStrategy())
            assertEquals(own.throttlingBackoffStrategy(), policy.throttlingBackoffStrategy())
        }
    }

    @Test
    fun `the server's own client gives a try up, and sends again what a busy table cancelled`() {
        val app = koinApplication {
            allowOverride(true)
            modules(appModule(), module { single { AppConfig.fromEnv().copy(database = limits) } })
        }
        val configured = try {
            app.koin.get<DynamoDbClient>().use { it.serviceClientConfiguration().overrideConfiguration() }
        } finally {
            app.close()
        }
        client { overrideConfiguration(configured) }.use { dynamo ->
            database.answers = { if (database.sent.size <= 3) busy() else 200 to "{}" }
            val took = measureTime { dynamo.transactWriteItems(transaction) }
            assertEquals(4, database.sent.size)
            assertEquals(1, database.tokens().toSet().size, "${database.tokens()}")
            assertTrue(took < aTryOfTheSdk, "$took")
        }
    }

    @Test
    fun `every client and every request are held to them`() {
        assertTrue(Regex("""\n {4}configureDatabaseTimeLimits\(\)\n""").containsMatchIn(File("src/main/kotlin/Application.kt").readText()))
        val clients = File("src/main/kotlin").walk().filter { it.extension == "kt" }.sumOf { Regex("""DynamoDbClient\s*\.builder\(""").findAll(it.readText()).count() }
        assertEquals(1, clients)
    }

    /** A read that failed must not read as "there is none": an agent would be made again, a deleted chat shared. */
    @Test
    fun `a failed read is never taken for a missing row`() = runBlocking {
        val db = mockk<DynamoDbClient>()
        val graphs = GraphRepository(db, mockk(relaxed = true))
        val chats = ConversationRepository(db, mockk(relaxed = true), mockk(relaxed = true))
        val reads: Map<String, suspend () -> Any?> = mapOf(
            "agent" to { graphs.getCustomerGraph("GRP-1") },
            "step" to { graphs.getCustomerGraphNode("NOD-1") },
            "default agent" to { graphs.getDefaultCustomerGraph("CU-1") },
            "title" to { chats.getConversationTitle("C-1", "CU-1") },
            "archived" to { chats.isConversationArchived("C-1", "CU-1") },
            "agent versions" to { graphs.getCustomerGraphVersions("GRP-1") },
            "step versions" to { graphs.getCustomerGraphNodeVersions("NOD-1") },
            "pending runs" to { chats.getPendingRuns("CU-1", "C-1") },
        )
        val late = ApiCallTimeoutException.create(700)
        every { db.getItem(any<GetItemRequest>()) } throws late
        every { db.query(any<QueryRequest>()) } throws late
        reads.forEach { (what, read) -> assertIs<DatabaseBusyException>(assertFailsWith<ApiCallTimeoutException>(what) { read() }.refusal(), what) }

        val failed = DynamoDbException.builder().message("no").build()
        every { db.getItem(any<GetItemRequest>()) } throws failed
        every { db.query(any<QueryRequest>()) } throws failed
        reads.forEach { (what, read) -> assertFailsWith<DynamoDbException>(what) { read() } }
    }

    @Test
    fun `a developer key whose lookup got no answer isn't called a wrong key, and opens nothing`() = testApplication {
        val keys = mockk<DeveloperApiKeyRepository>()
        val service = DeveloperApiKeyService(keys, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true))
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("apiKey") { authenticate { (service.check(it.token) as? DeveloperApiKeyCheck.Accepted)?.principal } }
        }
        application { configureRequestErrors() }
        routing { authenticate("apiKey") { get("/mine") { call.respondText("mine") } } }

        coEvery { keys.getDeveloperApiKeyByHash(any()) } throws ApiCallTimeoutException.create(700)
        val busy = client.get("/mine") { bearerAuth("gfy_unknown") }
        assertEquals(HttpStatusCode.ServiceUnavailable, busy.status)
        assertTrue("SERVER_BUSY" in busy.bodyAsText(), busy.bodyAsText())

        coEvery { keys.getDeveloperApiKeyByHash(any()) } throws IllegalStateException("no")
        assertEquals(HttpStatusCode.Unauthorized, client.get("/mine") { bearerAuth("gfy_unknown") }.status)
    }

    @Test
    fun `only a call past its whole limit is a refusal`() {
        assertEquals("SERVER_BUSY", RuntimeException(ApiCallTimeoutException.create(700)).refusal()?.serverMessage?.name)
        assertNull(DynamoDbException.builder().message("no").build().refusal())
    }

    /** Every route that words its own 500 answers a refusal first, and none answers a 500 without a code. */
    @Test
    fun `no route hides a refusal behind its own 500`() {
        val routes = File("src/main/kotlin/activity").walk().filter { it.extension == "kt" }.toList()
        val bare = routes.filter { "respond(HttpStatusCode.InternalServerError)" in it.readText() }
        assertEquals(emptyList(), bare.map { it.name })
        val hiding = routes.flatMap { file ->
            val text = file.readText()
            Regex("""respondMessage\(HttpStatusCode\.InternalServerError""").findAll(text)
                .filter { "refusal()" !in text.substring(text.lastIndexOf("catch (", it.range.first), it.range.first) }
                .map { "${file.name}: ${text.substring(it.range.first).lineSequence().first()}" }
        }
        assertEquals(emptyList(), hiding)
    }
}
