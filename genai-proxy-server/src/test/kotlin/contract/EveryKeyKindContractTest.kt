package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_TOOLS_TABLE
import com.genflowly.activity.customer.registerEmbeddingKeyRoutes
import com.genflowly.activity.customer.registerStoreApiKeyRoutes
import com.genflowly.activity.customer.registerStoreVectorDBConfigRoutes
import com.genflowly.activity.customer.registerToolCredentialsRoutes
import com.genflowly.di.AppScope
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.StoreCustomerEmbeddingKeyRequest
import com.genflowly.models.StoreCustomerVectorDBConfigRequest
import com.genflowly.models.StoreCustomerVendorApiKeyRequest
import com.genflowly.models.api.CustomerDevice
import com.genflowly.models.api.SealedCredential
import com.genflowly.models.api.SealingKeyResponse
import com.genflowly.models.api.StoreToolCredentialsRequest
import com.genflowly.providers.EngineKeysClient
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.KeyValidationResult
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RewrapKey
import com.genflowly.providers.RewrapResponse
import com.genflowly.providers.SealingKey
import com.genflowly.providers.SealingKeyProvider
import com.genflowly.providers.WrappedKey
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerDeviceRepository
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.repository.DeviceRecord
import com.genflowly.repository.KeyPlace
import com.genflowly.service.ConnectorKeyAddresses
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.DeviceKeyDeliveryService
import com.genflowly.service.VendorAllowlistService
import com.genflowly.utils.HostResolver
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
import io.ktor.client.request.header
import io.ktor.client.request.parameter
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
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
import io.mockk.mockk
import java.io.File
import java.net.InetAddress
import java.time.Instant
import java.util.Base64
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.nullable
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.descriptors.PolymorphicKind
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.descriptors.StructureKind
import kotlinx.serialization.descriptors.elementDescriptors
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.serializerOrNull
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DeleteItemResponse
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse

/**
 * The one rule of which of two keys is the newer, for every kind of key a customer has, through its own
 * route and on DynamoDB Local. A key has a version (`savedAt`) that only another key moves, and a key
 * whose sender names the version it knew replaces no other one. Every type of the API whose JSON has a
 * field for a sealed key, however deep, has to be in [kinds].
 */
@Tag("contract")
class EveryKeyKindContractTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("EveryKeyKindContractTest")
    private val keys = CustomerCredentialsRepository(ddb, logger)
    private val appScope = AppScope()
    private val addresses = ConnectorKeyAddresses(keys, CustomerToolsRepository(ddb, logger))
    private val sealingKeys = mockk<SealingKeyProvider>().also { coEvery { it.current() } returns SealingKey("key-1", "RSAES_OAEP_SHA_256", "TUlJ") }
    private val vendors = mockk<RetrievalServerClient>().also {
        coEvery { it.validateStoredKey(any(), any(), any(), true, null) } returns KeyValidationResult(valid = true)
    }
    private val mac = DeviceRecord(CustomerDevice("7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", "Studio", "0.4.0", OLD, OLD, null), "public-key", "P-256")
    private val devices = mockk<CustomerDeviceRepository>().also {
        coEvery { it.get(any(), any()) } returns null
        coEvery { it.get(ME, mac.device.id) } returns mac
    }
    private val service = CustomerCredentialsService(
        mockk<KMSProvider>(), keys, mockk(relaxed = true), mockk(relaxed = true), vendors,
        mockk<VendorAllowlistService> { coEvery { isAllowed(any()) } returns true }, appScope, mockk(relaxed = true), mockk(relaxed = true),
        sealingKeys = sealingKeys, keyAddresses = addresses, devices = devices,
        hostResolver = HostResolver { listOf(InetAddress.getByAddress(byteArrayOf(93, 184.toByte(), 216.toByte(), 34))) },
    )
    private val engine = mockk<EngineKeysClient>().also {
        coEvery { it.rewrap(any(), any(), any(), any()) } answers {
            RewrapResponse(arg<List<RewrapKey>>(3).map { key -> WrappedKey(key.kind, key.vendor, JsonObject(mapOf("v" to JsonPrimitive(1)))) })
        }
    }
    private val delivery = DeviceKeyDeliveryService(keys, mockk(relaxed = true), engine, logger)

    private class Kind(
        /** What the request that stores one is, and where it goes. */
        val request: Class<*>, val route: String, val named: Map<String, JsonElement>,
        /** The part of the answer that is about the key. */
        val status: String,
        val place: KeyPlace, val name: String,
        /** Stores something beside the customer's key. */
        val beside: suspend (String) -> Unit,
        /** The version the apps read, as the customer's list of this kind has it. */
        val listed: suspend (String) -> String?,
        /** What `GET /devices/{id}/keys` calls it; null for one that is never handed to a Mac. */
        val delivered: String?,
    ) {
        override fun toString() = "$route $name"
    }

    private fun text(value: String): JsonElement = JsonPrimitive(value)

    private val kinds = listOf(
        Kind(
            StoreCustomerVendorApiKeyRequest::class.java, "/api/v1/store-api-key", mapOf("aiVendor" to text("CLAUDE")), "apiKeyStatus",
            KeyPlace.VENDOR, "CLAUDE", beside = { keys.updateCustomerVendorConfig(it, "CLAUDE", "a-model", 2, "high") },
            listed = { id -> service.getAIVendorAPIKeyStatusList(id).single { it.aiVendor.name == "CLAUDE" }.savedAt }, delivered = "llm/CLAUDE",
        ),
        Kind(
            StoreCustomerEmbeddingKeyRequest::class.java, "/api/v1/store-embedding-key", mapOf("vendor" to text("VOYAGE")), "keyStatus",
            KeyPlace.VENDOR, "VOYAGE", beside = { keys.updateCustomerVendorConfig(it, "VOYAGE", "a-model", 1) },
            listed = { id -> service.getEmbeddingKeyStatuses(id).single { it.vendor.name == "VOYAGE" }.savedAt }, delivered = "embedding/VOYAGE",
        ),
        Kind(
            StoreCustomerEmbeddingKeyRequest::class.java, "/api/v1/store-embedding-key", mapOf("vendor" to text("HUGGINGFACE")), "keyStatus",
            KeyPlace.VENDOR, "HUGGINGFACE", beside = { keys.updateCustomerVendorConfig(it, "HUGGINGFACE", "a-model", 1) },
            listed = { id -> service.getEmbeddingKeyStatuses(id).single { it.vendor.name == "HUGGINGFACE" }.savedAt }, delivered = "embedding/HUGGINGFACE",
        ),
        Kind(
            StoreCustomerVectorDBConfigRequest::class.java, "/api/v1/store-vector-db-config", mapOf("vendor" to text("Zilliz")), "configStatus",
            KeyPlace.VECTOR_DB, "Zilliz", beside = { assignCluster(it) },
            listed = { id -> service.getCustomerVectorDBConfigStatusList(id).singleOrNull()?.savedAt }, delivered = "vectordb/Zilliz",
        ),
        Kind(
            StoreToolCredentialsRequest::class.java, "/api/v1/tool-credentials", mapOf("toolType" to text("WEB_SEARCH"), "authType" to text("api_key")),
            "toolCredentialStatus", KeyPlace.TOOL, "WEB_SEARCH",
            beside = { service.storeToolCredentials(it, "WEB_SEARCH", "api_key", null, settings = mapOf("max_searches_per_turn" to "7")) },
            listed = { toolSavedAt(it, "WEB_SEARCH") }, delivered = "search/WEB_SEARCH",
        ),
        Kind(
            StoreToolCredentialsRequest::class.java, "/api/v1/tool-credentials",
            mapOf("toolType" to text("CRM"), "authType" to text("api_key"), "addresses" to buildJsonArray { add(text("https://crm.example.com")) }),
            "toolCredentialStatus", KeyPlace.TOOL, "CRM",
            beside = {
                service.storeToolCredentials(it, "CRM", "api_key", null, settings = mapOf("x" to "1"))
                val row = checkNotNull(keys.getCustomerToolCredentials(it, "CRM"))
                assertTrue(keys.listToolKeyAddresses(it, row, listOf("https://billing.example.com")))
            },
            listed = { toolSavedAt(it, "CRM") }, delivered = null,
        ),
    )

    private suspend fun toolSavedAt(customerId: String, name: String) =
        service.listToolCredentialStatuses(customerId).toolCredentialStatuses.singleOrNull { it.toolType == name }?.savedAt

    /** As PAYGO's assignment of a platform cluster writes it. */
    private fun assignCluster(customerId: String) {
        ddb.updateItem {
            it.tableName(KeyPlace.VECTOR_DB.table).key(mapOf("customerId" to s(customerId)))
                .updateExpression("SET platformClusterId = :c").expressionAttributeValues(mapOf(":c" to s("cluster-1")))
        }
    }

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(CUSTOMER_TOOLS_TABLE, *KeyPlace.entries.map { it.table }.toTypedArray())

    @AfterTest
    fun tearDown() = appScope.shutdown()

    // ── What an app does ─────────────────────────────────────────────────────

    private fun withRoutes(test: suspend ApplicationTestBuilder.() -> Unit) = testApplication {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("apiKey") { authenticate { null } }
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing {
            registerStoreApiKeyRoutes(service, mockk())
            registerEmbeddingKeyRoutes(service, mockk())
            registerStoreVectorDBConfigRoutes(service, mockk())
            registerToolCredentialsRoutes(service, mockk())
        }
        test()
    }

    private fun sealed(value: String) = SealedCredential(
        1, "key-1", encoded(value.padEnd(SealedCredential.WRAPPED_KEY_BYTES)), encoded("iv".padEnd(SealedCredential.IV_BYTES)), encoded(value.padEnd(32)),
    )

    private fun encoded(text: String) = Base64.getEncoder().encodeToString(text.toByteArray())

    /** What became of a save: [savedAt] of a key that was stored, the [code] of one that wasn't. */
    private data class Answer(val http: HttpStatusCode, val savedAt: String?, val code: String?, val body: String)

    private suspend fun ApplicationTestBuilder.send(
        kind: Kind, value: String, known: String? = null, customerId: String = ME, userAgent: String? = null,
    ): Answer {
        val fields = kind.named + ("sealed" to Json.encodeToJsonElement(sealed(value))) + (known?.let { mapOf("knownSavedAt" to text(it)) } ?: emptyMap())
        val response = client.post(kind.route) {
            bearerAuth(customerId)
            contentType(ContentType.Application.Json)
            userAgent?.let { header(HttpHeaders.UserAgent, it) }
            setBody(JsonObject(fields).toString())
        }
        val body = response.bodyAsText()
        val answer = Json.parseToJsonElement(body).jsonObject
        val status = answer[kind.status]?.jsonObject
        fun field(name: String) = (status ?: answer)[name]?.jsonPrimitive?.contentOrNull
        return Answer(response.status, field("savedAt"), field("code"), body)
    }

    private suspend fun ApplicationTestBuilder.save(kind: Kind, value: String, known: String? = null, customerId: String = ME): String {
        val answer = send(kind, value, known, customerId)
        assertEquals(HttpStatusCode.OK, answer.http, "$kind: ${answer.body}")
        return assertNotNull(answer.savedAt, "$kind: ${answer.body}")
    }

    /** Refused with the code of its own and the name the sender gave, and the row is as it was. */
    private suspend fun ApplicationTestBuilder.assertAnotherKey(kind: Kind, value: String, known: String, why: String) {
        val before = row(kind)
        val answer = send(kind, value, known)
        assertEquals(HttpStatusCode.Conflict to "KEY_CHANGED_MEANWHILE", answer.http to answer.code, "$kind, $why: ${answer.body}")
        assertEquals(kind.name, Json.parseToJsonElement(answer.body).jsonObject.getValue("params").jsonObject.getValue("name").jsonPrimitive.content, "$kind")
        assertEquals(before, row(kind), "$kind, $why")
    }

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()

    private fun id(kind: Kind, customerId: String) =
        mapOf("customerId" to s(customerId)) + (kind.place.sortKey?.let { mapOf(it to s(kind.name)) } ?: emptyMap())

    private fun row(kind: Kind, customerId: String = ME): Map<String, AttributeValue> =
        ddb.getItem { it.tableName(kind.place.table).key(id(kind, customerId)).consistentRead(true) }.item()

    private fun stored(kind: Kind, customerId: String = ME): SealedCredential =
        Json.decodeFromString(String(Base64.getDecoder().decode(row(kind, customerId).getValue(kind.place.key.first()).s().removePrefix(SealedCredential.STORED_PREFIX))))

    /** The key's version wherever an app reads it. */
    private suspend fun assertVersion(kind: Kind, expected: String?, why: String, customerId: String = ME) {
        assertEquals(expected, kind.listed(customerId), "$kind, $why")
        if (kind.delivered != null) {
            val delivered = delivery.deliver(customerId, mac, null).keys.associate { "${it.kind}/${it.vendor}" to it.updatedAt }
            assertEquals(expected, delivered[kind.delivered], "$kind, $why")
        }
    }

    /** Runs [check] for every kind, and names each that fails, not the first alone. */
    private inline fun forEveryKind(of: List<Kind> = kinds, check: (Kind) -> Unit) {
        val failed = of.mapNotNull { kind -> runCatching { check(kind) }.exceptionOrNull()?.let { "$kind: $it" } }
        assertTrue(failed.isEmpty(), failed.joinToString("\n"))
    }

    // ── The rule ─────────────────────────────────────────────────────────────

    @Test
    fun `every request that brings a key and every place that holds one is looked at here`() {
        val classes = File(SealedCredential::class.java.protectionDomain.codeSource.location.toURI())
        val requests = classes.walkTopDown().filter { it.extension == "class" }
            .map { it.relativeTo(classes).path.removeSuffix(".class").replace(File.separatorChar, '.') }
            .mapNotNull { name -> runCatching { Class.forName(name, false, SealedCredential::class.java.classLoader) }.getOrNull() }
            .filter { type -> type != SealedCredential::class.java && type.isAnnotationPresent(Serializable::class.java) }
            .filter { type -> serializerOrNull(type)?.let { hasSealedKey(it.descriptor) } ?: false }
            .toSet()
        assertEquals(kinds.map { it.request }.toSet(), requests)
        assertEquals(KeyPlace.entries.toSet(), kinds.map { it.place }.toSet())
    }

    @OptIn(ExperimentalSerializationApi::class)
    @Test
    fun `a sealed key is found however deep it is in a type`() {
        val key = SealedCredential.serializer()
        for (type in listOf(key.nullable, ListSerializer(key), MapSerializer(String.serializer(), ListSerializer(key.nullable)), Kept.serializer())) {
            assertTrue(hasSealedKey(type.descriptor), type.descriptor.serialName)
        }
        assertFalse(hasSealedKey(SealingKeyResponse.serializer().descriptor))
    }

    @Serializable
    private data class Kept(val again: Kept? = null, val keys: List<Named>) {
        @Serializable
        data class Named(val name: String, val sealed: SealedCredential? = null)
    }

    @OptIn(ExperimentalSerializationApi::class)
    private fun hasSealedKey(type: SerialDescriptor, seen: MutableSet<String> = mutableSetOf()): Boolean {
        val name = type.serialName.removeSuffix("?")
        if (name == SealedCredential.serializer().descriptor.serialName) return true
        // Every list has one name, whatever is in it.
        val isClass = type.kind is StructureKind.CLASS || type.kind is PolymorphicKind
        if (isClass && !seen.add(name)) return false
        return type.elementDescriptors.any { hasSealedKey(it, seen) }
    }

    @Test
    fun `a key replaces the one its sender knew, and none that came after it`() = withRoutes {
        forEveryKind { kind ->
            val first = save(kind, "typed offline, none known", known = NONE)
            assertVersion(kind, first, "the answer names it as the lists do")
            assertAnotherKey(kind, "typed on another Mac", NONE, "that Mac knew of none")

            val website = save(kind, "typed on the website, which names none")
            assertAnotherKey(kind, "typed offline after the first", first, "the one it knew is gone")
            assertAnotherKey(kind, "typed offline", LATER, "no key ever had this version")
            assertEquals(sealed("typed on the website, which names none"), stored(kind), "$kind")

            val last = save(kind, "typed after the website's", known = website)
            assertEquals(sealed("typed after the website's"), stored(kind), "$kind")
            assertVersion(kind, last, "the last one")
        }
    }

    @Test
    fun `only another key moves the version, and always to a later one`() = withRoutes {
        forEveryKind { kind ->
            val first = save(kind, "first")
            kind.beside(ME)
            assertVersion(kind, first, "something else was stored beside it")
            for (known in listOf(null, NONE, first, OLD)) {
                assertEquals(first, save(kind, "first", known), "$kind: the same one again, as when an answer was lost, $known")
            }
            assertVersion(kind, first, "the same one again")

            val second = save(kind, "second", known = first)
            assertTrue(Instant.parse(second) > Instant.parse(first), "$kind")
            // The clock of the server that stored the last one was ahead.
            stamp(kind, "updatedAt" to "2099-01-01T00:00:00Z")
            for (known in listOf("2099-01-01T00:00:00Z", null)) {
                val before = Instant.parse(kind.listed(ME))
                assertTrue(Instant.parse(save(kind, "third, $known", known)) > before, "$kind, $known")
            }
        }
    }

    private fun stamp(kind: Kind, vararg times: Pair<String, String?>) {
        val names = times.withIndex().associate { (i, time) -> "#t$i" to time.first }
        val (sets, removes) = times.withIndex().partition { (_, time) -> time.second != null }
        val expression = listOf("SET" to sets.map { "#t${it.index} = :t${it.index}" }, "REMOVE" to removes.map { "#t${it.index}" })
            .filter { it.second.isNotEmpty() }.joinToString(" ") { "${it.first} ${it.second.joinToString(", ")}" }
        ddb.updateItem {
            it.tableName(kind.place.table).key(id(kind, ME)).updateExpression(expression).expressionAttributeNames(names)
            if (sets.isNotEmpty()) it.expressionAttributeValues(sets.associate { set -> ":t${set.index}" to s(set.value.second!!) })
        }
    }

    @Test
    fun `a key from before this has a version too, stamped or not`() = withRoutes {
        forEveryKind { kind ->
            for (times in listOf(listOf("createdAt" to OLD, "updatedAt" to LATER), listOf("createdAt" to OLD, "updatedAt" to null), listOf("createdAt" to null, "updatedAt" to null))) {
                val version = times.reversed().firstNotNullOfOrNull { it.second } ?: "1970-01-01T00:00:00Z"
                save(kind, "old")
                stamp(kind, *times.toTypedArray())
                assertVersion(kind, version, "$times")
                kind.beside(ME)
                assertEquals(version, save(kind, "old"), "$kind, $times: the same one again")
                assertVersion(kind, version, "$times: something else was stored beside it, and the same one again")
                assertAnotherKey(kind, "typed offline", NONE, "$times")
                assertNotEquals(version, save(kind, "typed offline", known = version), "$kind, $times")
            }
        }
    }

    @Test
    fun `a key that is gone holds nobody up`() = withRoutes {
        forEveryKind { kind ->
            val known = save(kind, "first")
            service.deleteAllCredentials(ME)
            assertVersion(kind, null, "no key is stored")
            save(kind, "typed later", known)
            assertEquals(sealed("typed later"), stored(kind), "$kind")
        }
    }

    private suspend fun ApplicationTestBuilder.remove(kind: Kind, known: String? = null, customerId: String = ME): Pair<HttpStatusCode, String?> {
        val route = if (kind.place == KeyPlace.TOOL) kind.route else "/api/v1/embedding-keys"
        val response = client.delete("$route/${kind.name}") {
            bearerAuth(customerId)
            known?.let { parameter("knownSavedAt", it) }
        }
        val code = response.bodyAsText().takeIf { it.isNotEmpty() }?.let { Json.parseToJsonElement(it).jsonObject["code"]?.jsonPrimitive?.content }
        return response.status to code
    }

    @Test
    fun `a removal takes the key its sender knew, and none that came after it`() = withRoutes {
        val refused = HttpStatusCode.Conflict to "KEY_CHANGED_NOT_REMOVED"
        val gone = HttpStatusCode.NoContent to null
        forEveryKind(kinds.filter { it.name in setOf("WEB_SEARCH", "CRM", "HUGGINGFACE") }) { kind ->
            val theirs = save(kind, "theirs", customerId = OTHER)
            val first = save(kind, "first")
            val second = save(kind, "second")
            val before = row(kind)
            for (known in listOf(first, NONE, theirs, "not a time")) assertEquals(refused, remove(kind, known), "$kind, $known")
            assertEquals(before, row(kind), "$kind")

            assertEquals(gone, remove(kind, second), "$kind")
            assertVersion(kind, null, "it is removed")
            for (known in listOf(second, NONE, theirs)) assertEquals(gone, remove(kind, known), "$kind, nothing of mine is left, $known")
            assertVersion(kind, theirs, "their version removes nothing of theirs", OTHER)

            save(kind, "third")
            assertEquals(gone, remove(kind), "$kind, an app without the field")
            assertVersion(kind, null, "it is removed")
            assertVersion(kind, theirs, "another account's stays", OTHER)
        }
    }

    @Test
    fun `a removal leaves a key that comes while it is made`() = runBlocking {
        put("first")
        val known = checkNotNull(KeyPlace.TOOL.savedAt(checkNotNull(keys.getCustomerToolCredentials(ME, "CRM"))))
        val meanwhile = object : DynamoDbClient by ddb {
            override fun getItem(request: GetItemRequest): GetItemResponse = ddb.getItem(request)
            override fun deleteItem(request: DeleteItemRequest): DeleteItemResponse {
                runBlocking { put("second") }
                return ddb.deleteItem(request)
            }
        }
        assertFalse(CustomerCredentialsRepository(meanwhile, logger).removeKnownKey(KeyPlace.TOOL, ME, "CRM", known))
        assertEquals("second", keys.getCustomerToolCredentials(ME, "CRM")?.get("credentials")?.s())
    }

    private suspend fun put(value: String) = keys.saveCustomerToolCredentials(ME, "CRM", "api_key", value)

    @Test
    fun `a key remembers the Mac it was set from, and any other was set on the website`() = withRoutes {
        forEveryKind { kind ->
            fun from(runnerId: String) = "GenflowlyDesktop/0.4.0 runner/$runnerId"
            for ((userAgent, place) in listOf(from(mac.device.id) to "Studio", null to "website", from("00000000-4a5b-4c6d-8e9f-0a1b2c3d4e5f") to "website")) {
                assertEquals(HttpStatusCode.OK, send(kind, "set on $userAgent", userAgent = userAgent).http, "$kind")
                assertEquals(place, row(kind).getValue("setOn").s(), "$kind, $userAgent")
            }
        }
    }

    @Test
    fun `of keys sent at once over the same one exactly one is saved, and its sender alone is told so`() = withRoutes {
        forEveryKind { kind ->
            repeat(3) { round ->
                val known = if (round == 0) NONE else save(kind, "round $round")
                val answers = coroutineScope {
                    (1..8).map { sender -> async(Dispatchers.IO) { "round $round, sender $sender".let { it to send(kind, it, known) } } }.awaitAll()
                }
                val (saved, refused) = answers.partition { (_, answer) -> answer.savedAt != null }
                assertEquals(1, saved.size, "$kind, round $round: ${answers.map { it.second }}")
                assertEquals(sealed(saved.single().first), stored(kind), "$kind")
                assertVersion(kind, saved.single().second.savedAt, "round $round")
                assertEquals(emptySet(), refused.map { it.second.code }.toSet() - setOf("KEY_CHANGED_MEANWHILE", "KEY_VALIDATION_UNAVAILABLE"), "$kind")
            }
        }
    }

    @Test
    fun `another account's key neither stops one, nor helps one, nor is touched`() = withRoutes {
        forEveryKind { kind ->
            val theirs = save(kind, "theirs", customerId = OTHER)
            val before = row(kind, OTHER)
            assertVersion(kind, null, "mine")

            val mine = save(kind, "mine", known = NONE)
            assertAnotherKey(kind, "mine again", theirs, "the version of a key of theirs")
            save(kind, "mine again", known = mine)

            assertEquals(before, row(kind, OTHER), "$kind")
            assertVersion(kind, theirs, "theirs", OTHER)
        }
    }

    @Test
    fun `a key nobody can open any more has a version too, and is replaced by it`() = withRoutes {
        coEvery { engine.rewrap(any(), any(), any(), any()) } returns RewrapResponse(emptyList())
        forEveryKind(kinds.filter { it.delivered != null }) { kind ->
            val version = save(kind, "damaged")
            val answer = delivery.deliver(ME, mac, null)
            assertEquals(emptyList(), answer.keys)
            assertEquals(version, answer.undelivered.single { "${it.kind}/${it.vendor}" == kind.delivered }.updatedAt, "$kind")
            save(kind, "typed on the Mac", known = version)
        }
    }

    @Test
    fun `no answer shows a key`() = withRoutes {
        forEveryKind { kind ->
            val answers = listOf(send(kind, "a-secret"), send(kind, "another-secret", known = NONE)).map { it.body }
            for (secret in listOf(row(kind).getValue(kind.place.key.first()).s(), stored(kind).ciphertext, stored(kind).wrappedKey)) {
                for (answer in answers) assertFalse(secret in answer, "$kind")
            }
        }
    }

    // ── A provider's check, which takes a while ─────────────────────────────

    @Test
    fun `a verdict counts only for the key that was checked`() = withRoutes {
        forEveryKind(kinds.filter { it.name in setOf("CLAUDE", "VOYAGE") }) { kind ->
            for (verdict in listOf(KeyValidationResult(valid = true), KeyValidationResult(valid = false, error = "no"))) {
                val before = save(kind, "stored")
                var overtaken = false
                coEvery { vendors.validateStoredKey(any(), any(), any(), true, null) } coAnswers {
                    if (overtaken) {
                        KeyValidationResult(valid = true)
                    } else {
                        overtaken = true
                        keys.saveStagedApiKey(ME, kind.name, "of a save that began meanwhile")
                        verdict
                    }
                }
                val answer = send(kind, "checked while another took its place")
                assertEquals(null to "KEY_VALIDATION_UNAVAILABLE", answer.savedAt to answer.code, "$kind, $verdict: ${answer.body}")
                assertVersion(kind, before, "$verdict")
                assertTrue(keys.deleteStagedApiKey(ME, kind.name, "of a save that began meanwhile"), "the other save's key is left to it")
                save(kind, "sent again")
            }
        }
    }

    @Test
    fun `the same key sent again while it is checked is saved for both, once`() = withRoutes {
        forEveryKind(kinds.filter { it.name in setOf("CLAUDE", "VOYAGE") }) { kind ->
            // What the second check says: the first may have taken the key out of its place before it ran.
            for (second in listOf(KeyValidationResult(valid = true), KeyValidationResult(valid = false, unavailable = true))) {
                val known = save(kind, "stored before, $second")
                val checking = CompletableDeferred<Unit>()
                val firstIsSaved = CompletableDeferred<Unit>()
                val checks = AtomicInteger()
                coEvery { vendors.validateStoredKey(any(), any(), any(), true, null) } coAnswers {
                    if (checks.getAndIncrement() == 0) {
                        checking.await()
                        KeyValidationResult(valid = true)
                    } else {
                        checking.complete(Unit)
                        firstIsSaved.await()
                        second
                    }
                }
                val value = "typed on the phone, $second"
                val answers = coroutineScope {
                    val first = async { send(kind, value, known).also { firstIsSaved.complete(Unit) } }
                    while (checks.get() == 0) delay(5)
                    listOf(first, async { send(kind, value, known) }).awaitAll()
                }
                assertEquals(listOf(null, null), answers.map { it.code }, "$kind, $second")
                assertNotNull(answers[0].savedAt, "$kind")
                assertEquals(answers[0].savedAt, answers[1].savedAt, "$kind, $second")
                assertVersion(kind, answers[0].savedAt, "$second")
                assertEquals(sealed(value), stored(kind), "$kind")
                assertTrue(row(kind).isNotEmpty() && !keys.deleteStagedApiKey(ME, kind.name, "anything"), "nothing waits to be checked")
                coEvery { vendors.validateStoredKey(any(), any(), any(), true, null) } returns KeyValidationResult(valid = true)
            }
        }
    }

    private companion object {
        const val ME = "CU-me"
        const val OTHER = "CU-other"
        const val NONE = "none"
        const val OLD = "2026-01-05T10:00:00Z"
        const val LATER = "2026-03-05T10:00:00Z"
    }
}
