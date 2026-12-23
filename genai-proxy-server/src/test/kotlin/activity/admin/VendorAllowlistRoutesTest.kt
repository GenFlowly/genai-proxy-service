package com.genflowly.activity.admin

import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_ID
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_WEB_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.USER_TOKEN
import com.genflowly.activity.generation.registerGetTextGenerationModelsRoutes
import com.genflowly.config.configureRequestIds
import com.genflowly.models.AIVendor
import com.genflowly.models.ModelCatalogEntry
import com.genflowly.models.VendorPricingUrls
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.EmbeddingProviderCatalogResponse
import com.genflowly.models.api.GetTextGenerationModelsResponse
import com.genflowly.models.api.GetVendorAllowlistResponse
import com.genflowly.models.api.ModelCatalogRefreshResponse
import com.genflowly.models.api.ProviderCatalogResponse
import com.genflowly.models.api.ProviderInfo
import com.genflowly.models.api.ProviderModelInfo
import com.genflowly.models.api.VendorCatalogModelsResponse
import com.genflowly.models.api.VendorCatalogRefreshResult
import com.genflowly.models.retrieval.VendorModelMetadata
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.AdminAuditLogRepository
import com.genflowly.repository.CacheVersionRepository.Resource
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ModelCatalogRate
import com.genflowly.repository.ModelCatalogRepository
import com.genflowly.repository.StoredVendorAllowlist
import com.genflowly.service.AIModelsService
import com.genflowly.service.AdminAuditService
import com.genflowly.service.CacheVersionService
import com.genflowly.service.CatalogKey
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.ModelCatalogService
import com.genflowly.service.SystemApiKeyService
import com.genflowly.service.VendorAllowlistService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.put
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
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
import io.mockk.coVerify
import io.mockk.mockk
import java.time.Instant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The vendor allowlist end to end: the admin page's reads and saves (both
 * body shapes), one vendor's models with their rates, the per-vendor catalog
 * refresh, and the customer routes the allowlist narrows (/providers and the
 * model picker's /models).
 */
class VendorAllowlistRoutesTest {

    private val json = Json { ignoreUnknownKeys = true }
    private val now = Instant.parse("2026-12-16T09:00:00Z")
    private val world = AdminTestWorld(rateLimiter = AdminRateLimiter(6_000, 1_000))
    private val versions = mockk<CacheVersionService>(relaxed = true)
    private val retrieval = mockk<RetrievalServerClient>()
    private val catalogRepo = mockk<ModelCatalogRepository>(relaxed = true)
    private val systemKeys = mockk<SystemApiKeyService>(relaxed = true)
    private val credentials = mockk<CustomerCredentialsService>()
    private val aiModels = AIModelsService(credentials, retrieval)
    private val modelCatalog = ModelCatalogService(systemKeys, catalogRepo, retrieval) { now }

    private val store = mockk<CustomerProfileRepository>()
    private var stored: StoredVendorAllowlist? = null
    private val allowlist = VendorAllowlistService(store, versions) { now }

    private val auditRepo = mockk<AdminAuditLogRepository>()
    private val audited = mutableListOf<AdminAuditEntry>()
    private val guard = AdminGuard(
        world.profiles, world.appConfig, AdminRateLimiter(6_000, 1_000),
        AdminAuditService(auditRepo, CoroutineScope(Dispatchers.Unconfined)) { now },
    )

    private fun model(name: String, input: Double? = null, output: Double? = null, vision: Boolean = false) =
        ProviderModelInfo(name, supportsTools = true, supportsVision = vision, maxInputTokens = 128_000, inputCostPerMTok = input, outputCostPerMTok = output)

    init {
        coEvery { versions.systemVersion(Resource.VENDOR_ALLOWLIST) } returns 4
        coEvery { store.getVendorAllowlist() } answers { stored }
        coEvery { store.saveVendorAllowlist(any(), any(), any(), any()) } answers {
            stored = StoredVendorAllowlist(firstArg(), secondArg(), arg<Instant>(3).toString(), thirdArg())
        }
        coEvery { auditRepo.put(any(), any()) } answers { audited += firstArg<AdminAuditEntry>() }
        coEvery { retrieval.getProviderCatalog() } returns ProviderCatalogResponse(
            listOf(
                ProviderInfo("openai", "OpenAI", true, listOf(model("gpt-5.4", 2.5, 15.0, vision = true), model("gpt-5.4-mini", 0.25, 2.0), model("gpt-4o-2024-08-06"))),
                ProviderInfo("anthropic", "Anthropic", true, listOf(model("claude-opus-5-5", 5.0, 25.0))),
                ProviderInfo("groq", "Groq", false, listOf(model("llama-4", 0.1, 0.3))),
                ProviderInfo("tinyvendor", "Tiny Vendor", false, listOf(model("tiny-1"))),
            )
        )
        coEvery { retrieval.getEmbeddingProviderCatalog() } returns EmbeddingProviderCatalogResponse(emptyList())
        coEvery { retrieval.fetchModelMetadata(any()) } returns emptyList()
        coEvery { credentials.getCustomerApiKeyForVendor(any(), any()) } returns "sk-customer"
        coEvery { retrieval.listModels(any(), any()) } answers {
            firstArg<Map<AIVendor, String>>().keys.associateWith { vendor ->
                when (vendor) {
                    AIVendor.OPENAI -> listOf("gpt-5.4", "gpt-5.4-mini", "gpt-4o-2024-08-06", "text-embedding-3-small")
                    AIVendor.CLAUDE -> listOf("claude-opus-5-5")
                    else -> emptyList()
                }
            }
        }
    }

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        application { configureRequestIds() }
        install(Authentication) {
            bearer("auth0") { authenticate { credential -> world.tokens[credential.token] } }
            bearer("apiKey") { authenticate { null } }
        }
        routing {
            registerVendorAllowlistRoutes(allowlist, aiModels, modelCatalog, guard, versions)
            registerSystemVendorApiKeysRoutes(systemKeys, aiModels, modelCatalog, guard, versions)
            registerGetTextGenerationModelsRoutes(aiModels, world.profiles, allowlist)
        }
    }

    private suspend fun ApplicationTestBuilder.read(path: String, token: String = ADMIN_TOKEN, ifNoneMatch: String? = null) =
        client.get(path) {
            bearerAuth(token)
            ifNoneMatch?.let { header(HttpHeaders.IfNoneMatch, it) }
        }

    private suspend fun ApplicationTestBuilder.save(body: String, token: String = ADMIN_TOKEN): HttpResponse =
        client.put("/api/v1/admin/vendor-allowlist") {
            bearerAuth(token)
            contentType(ContentType.Application.Json)
            setBody(body)
        }

    private suspend fun ApplicationTestBuilder.refresh(query: String = "", token: String = ADMIN_TOKEN): HttpResponse =
        client.post("/api/v1/admin/model-catalog/refresh$query") { bearerAuth(token) }

    private suspend fun HttpResponse.allowlist() = json.decodeFromString<GetVendorAllowlistResponse>(bodyAsText())

    private suspend fun HttpResponse.code(): String? =
        Regex("\"code\":\"([A-Z_]+)\"").find(bodyAsText())?.groupValues?.get(1)

    @Test
    fun `never configured, every vendor is allowed with all its models, its model count and rate card link`() = testApplication {
        setUp()
        val response = read("/api/v1/admin/vendor-allowlist")

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("\"VENDOR_ALLOWLIST:4\"", response.headers[HttpHeaders.ETag])
        val body = response.allowlist()
        assertEquals(false, body.configured)
        assertEquals(listOf(true, true, true, true), body.vendors.map { it.allowed })
        assertEquals(listOf(3, 1, 1, 1), body.vendors.map { it.modelCount })
        assertEquals(emptyList(), body.vendors.flatMap { it.models })
        assertEquals(VendorPricingUrls.of("openai"), body.vendors[0].pricingUrl)
        assertNull(body.vendors.single { it.id == "tinyvendor" }.pricingUrl)

        assertEquals(HttpStatusCode.NotModified, read("/api/v1/admin/vendor-allowlist", ifNoneMatch = "\"VENDOR_ALLOWLIST:4\"").status)
    }

    @Test
    fun `the old body, a list of ids, still saves vendors with every model`() = testApplication {
        setUp()
        val response = save("""{"allowedVendors":["openai","Anthropic"]}""")

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(StoredVendorAllowlist(listOf("openai", "anthropic"), emptyMap(), now.toString(), ADMIN_ID), stored)
        val body = response.allowlist()
        assertEquals(true, body.configured)
        assertEquals(listOf("openai", "anthropic"), body.vendors.filter { it.allowed }.map { it.id })
        assertEquals(now.toString() to ADMIN_ID, body.updatedAt to body.updatedBy)
        coVerify(exactly = 1) { versions.bumpSystem(Resource.VENDOR_ALLOWLIST) }
        val entry = audited.single()
        assertEquals(Triple("PUT", "vendor-allowlist", "ok"), Triple(entry.method, entry.targetId, entry.outcome))
    }

    @Test
    fun `the new body saves a model list per vendor, and the list reads back`() = testApplication {
        setUp()
        val response = save("""{"allowedVendors":[{"id":"openai","models":["gpt-5.4","gpt-5.4-mini"]},{"id":"groq"},"anthropic"]}""")

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(mapOf("openai" to listOf("gpt-5.4", "gpt-5.4-mini")), stored?.vendorModels)
        assertEquals(listOf("openai", "groq", "anthropic"), stored?.allowedVendors)

        val read = read("/api/v1/admin/vendor-allowlist").allowlist()
        val openai = read.vendors.single { it.id == "openai" }
        assertEquals(listOf("gpt-5.4", "gpt-5.4-mini") to 3, openai.models to openai.modelCount)
        assertEquals(emptyList(), read.vendors.single { it.id == "groq" }.models)
        assertEquals(false, read.vendors.single { it.id == "tinyvendor" }.allowed)
    }

    @Test
    fun `a stored model the catalog no longer lists is left out of the read, so a save of it round-trips`() = testApplication {
        stored = StoredVendorAllowlist(listOf("openai"), mapOf("openai" to listOf("gpt-3-retired", "gpt-5.4-mini")))
        setUp()
        val openai = read("/api/v1/admin/vendor-allowlist").allowlist().vendors.single { it.id == "openai" }
        assertEquals(listOf("gpt-5.4-mini"), openai.models)

        val again = save("""{"allowedVendors":[{"id":"openai","models":${openai.models.joinToString(",", "[", "]") { "\"$it\"" }}}]}""")
        assertEquals(HttpStatusCode.OK, again.status)
        assertEquals(mapOf("openai" to listOf("gpt-5.4-mini")), stored?.vendorModels)
    }

    @Test
    fun `unknown vendors or models, and malformed bodies, are refused with a code and nothing is saved`() = testApplication {
        setUp()
        val vendor = save("""{"allowedVendors":["openai","nope"]}""")
        val model = save("""{"allowedVendors":[{"id":"openai","models":["gpt-5.4","claude-opus-5-5"]}]}""")
        val number = save("""{"allowedVendors":[42]}""")
        val missing = save("""{"vendors":["openai"]}""")

        assertEquals(HttpStatusCode.BadRequest to "ADMIN_VENDOR_IDS_UNKNOWN", vendor.status to vendor.code())
        assertEquals(HttpStatusCode.BadRequest to "ADMIN_VENDOR_MODELS_UNKNOWN", model.status to model.code())
        assertTrue(model.bodyAsText().contains("claude-opus-5-5"), model.bodyAsText())
        assertEquals(HttpStatusCode.BadRequest to "INVALID_REQUEST_FORMAT", number.status to number.code())
        assertEquals(HttpStatusCode.BadRequest to "INVALID_REQUEST_FORMAT", missing.status to missing.code())
        assertNull(stored)
        coVerify(exactly = 0) { versions.bumpSystem(any()) }
    }

    @Test
    fun `a vendor's models carry the model catalog's rates and their time`() = testApplication {
        coEvery { catalogRepo.listVendorRates("OPENAI") } returns listOf(
            ModelCatalogRate("gpt-5.4", 1_050_000, 2.0, 12.0, "2026-12-15T06:00:00Z"),
        )
        setUp()
        val response = read("/api/v1/admin/vendor-allowlist/models?vendor=openai")

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("no-store", response.headers[HttpHeaders.CacheControl])
        val body = json.decodeFromString<VendorCatalogModelsResponse>(response.bodyAsText())
        assertEquals("openai" to "2026-12-15T06:00:00Z", body.vendor to body.ratesAsOf)
        assertEquals(listOf("gpt-5.4", "gpt-5.4-mini", "gpt-4o-2024-08-06"), body.models.map { it.name })
        val first = body.models.first()
        assertEquals(listOf<Any?>(1_050_000, 2.0, 12.0, true), listOf(first.maxInputTokens, first.inputCostPerMTok, first.outputCostPerMTok, first.supportsVision))
        assertEquals(0.25 to 2.0, body.models[1].inputCostPerMTok to body.models[1].outputCostPerMTok)
    }

    @Test
    fun `a models read names a known vendor`() = testApplication {
        setUp()
        val missing = read("/api/v1/admin/vendor-allowlist/models")
        val unknown = read("/api/v1/admin/vendor-allowlist/models?vendor=nope")
        val crafted = read("/api/v1/admin/vendor-allowlist/models?vendor=open%20ai%27%3B")

        assertEquals(HttpStatusCode.BadRequest to "MISSING_PARAMETER", missing.status to missing.code())
        assertEquals(HttpStatusCode.BadRequest to "ADMIN_VENDOR_IDS_UNKNOWN", unknown.status to unknown.code())
        assertEquals(HttpStatusCode.BadRequest to "ADMIN_VENDOR_IDS_UNKNOWN", crafted.status to crafted.code())
        coVerify(exactly = 0) { catalogRepo.listVendorRates(any()) }
    }

    @Test
    fun `a refresh with a vendor refreshes that vendor alone and says how many models it stored, and when`() = testApplication {
        coEvery { systemKeys.catalogKeys() } returns listOf(CatalogKey(AIVendor.OPENAI, "SAK-1", "sk-platform"))
        coEvery { retrieval.fetchModelMetadata(match { keys -> keys.map { it.vendor to it.apiKey } == listOf(AIVendor.OPENAI to "sk-platform") }) } returns listOf(
            VendorModelMetadata(AIVendor.OPENAI, listOf(ModelCatalogEntry("gpt-5.4", 128_000, 1_050_000, 2.0, 12.0)))
        )
        setUp()

        val groq = refresh("?vendor=groq")
        assertEquals(HttpStatusCode.OK, groq.status)
        assertEquals(
            ModelCatalogRefreshResponse(mapOf("groq" to "1"), listOf(VendorCatalogRefreshResult("groq", 1, now.toString()))),
            json.decodeFromString<ModelCatalogRefreshResponse>(groq.bodyAsText())
        )
        coVerify(exactly = 0) { retrieval.fetchModelMetadata(match { keys -> keys.map { it.vendor to it.apiKey } == listOf(AIVendor.OPENAI to "sk-platform") }) }
        coVerify(exactly = 1) { catalogRepo.saveModelCatalogEntries("groq", any(), now) }
        coVerify(exactly = 0) { catalogRepo.saveModelCatalogEntries("OPENAI", any(), any()) }

        val openai = json.decodeFromString<ModelCatalogRefreshResponse>(refresh("?vendor=openai").bodyAsText())
        assertEquals(listOf(VendorCatalogRefreshResult("openai", 1, now.toString())), openai.vendors)
        assertEquals(mapOf("OPENAI" to "1"), openai.modelsStored)

        val all = json.decodeFromString<ModelCatalogRefreshResponse>(refresh().bodyAsText())
        assertEquals(listOf("openai", "anthropic", "groq"), all.vendors.map { it.vendor })

        assertEquals(listOf("groq", "openai", null), audited.map { it.targetId })
    }

    @Test
    fun `a refresh of a vendor the catalog doesn't list is refused with a code`() = testApplication {
        setUp()
        val unknown = refresh("?vendor=nope")
        val crafted = refresh("?vendor=" + "x".repeat(65))

        assertEquals(HttpStatusCode.BadRequest to "ADMIN_AI_VENDOR_UNKNOWN", unknown.status to unknown.code())
        assertEquals(HttpStatusCode.BadRequest to "ADMIN_AI_VENDOR_UNKNOWN", crafted.status to crafted.code())
        coVerify(exactly = 0) { catalogRepo.saveModelCatalogEntries(any(), any(), any()) }
    }

    @Test
    fun `a customer who is not an admin can neither read, save nor refresh`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Forbidden, read("/api/v1/admin/vendor-allowlist", USER_TOKEN).status)
        assertEquals(HttpStatusCode.Forbidden, read("/api/v1/admin/vendor-allowlist/models?vendor=openai", USER_TOKEN).status)
        assertEquals(HttpStatusCode.Forbidden, save("""{"allowedVendors":[]}""", USER_TOKEN).status)
        assertEquals(HttpStatusCode.Forbidden, refresh("?vendor=openai", USER_TOKEN).status)
        assertNull(stored)
        coVerify(exactly = 0) { catalogRepo.saveModelCatalogEntries(any(), any(), any()) }
        coVerify(exactly = 0) { catalogRepo.listVendorRates(any()) }
    }

    @Test
    fun `customers see only allowed vendors in the provider catalog, each narrowed to its model list`() = testApplication {
        setUp()
        save("""{"allowedVendors":[{"id":"openai","models":["gpt-5.4"]},"anthropic"]}""")

        val response = read("/api/v1/providers", ADMIN_WEB_TOKEN)

        assertEquals(HttpStatusCode.OK, response.status)
        val catalog = json.decodeFromString<ProviderCatalogResponse>(response.bodyAsText())
        assertEquals(listOf("openai", "anthropic"), catalog.providers.map { it.id })
        assertEquals(listOf("gpt-5.4"), catalog.providers[0].models.map { it.name })
        assertEquals(listOf("claude-opus-5-5"), catalog.providers[1].models.map { it.name })
        assertEquals(VendorPricingUrls.of("openai"), catalog.providers[0].pricingUrl)
    }

    @Test
    fun `the model picker lists only a vendor's allowed models`() = testApplication {
        setUp()
        val before = json.decodeFromString<GetTextGenerationModelsResponse>(read("/api/v1/models?vendors=OPENAI,CLAUDE", ADMIN_WEB_TOKEN).bodyAsText())
        assertEquals(4, before.aiVendorModelList.first().modelsList.size)

        save("""{"allowedVendors":[{"id":"openai","models":["gpt-5.4","gpt-5.4-mini"]},"anthropic"]}""")
        val after = json.decodeFromString<GetTextGenerationModelsResponse>(read("/api/v1/models?vendors=OPENAI,CLAUDE", ADMIN_WEB_TOKEN).bodyAsText())

        assertEquals(
            listOf(AIVendor.OPENAI to listOf("gpt-5.4", "gpt-5.4-mini"), AIVendor.CLAUDE to listOf("claude-opus-5-5")),
            after.aiVendorModelList.map { it.aiVendor to it.modelsList }
        )
    }
}
