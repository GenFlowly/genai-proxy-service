package com.genflowly


import com.auth0.jwk.JwkProvider
import com.auth0.jwk.JwkProviderBuilder
import com.genflowly.activity.admin.respondJwtChallenge
import com.genflowly.config.BodyReadTimeouts
import com.genflowly.config.RequestBodyBudget
import com.genflowly.config.configureCors
import com.genflowly.config.configureRateLimits
import com.genflowly.config.configureRequestBodyLimits
import com.genflowly.config.configureWebSockets
import com.genflowly.config.configureDatabaseTimeLimits
import com.genflowly.config.configureRequestErrors
import com.genflowly.config.configureRequestIds
import com.genflowly.di.AppScope
import com.genflowly.di.appModule
import com.genflowly.observability.Metrics
import io.ktor.http.HttpStatusCode
import io.ktor.server.metrics.micrometer.MicrometerMetrics
import io.ktor.server.plugins.callid.callIdMdc
import io.ktor.server.plugins.calllogging.CallLogging
import io.ktor.server.request.path
import io.ktor.server.response.respond
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import io.github.smiley4.ktoropenapi.OpenApi
import io.github.smiley4.ktoropenapi.config.AuthScheme
import io.github.smiley4.ktoropenapi.config.AuthType
import com.genflowly.service.ConversationService
import io.ktor.http.HttpHeaders
import io.ktor.server.auth.parseAuthorizationHeader
import io.ktor.serialization.kotlinx.json.*
import io.ktor.server.application.*
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.AuthenticationConfig
import io.ktor.server.auth.jwt.JWTCredential
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.auth.jwt.jwt
import io.ktor.server.plugins.contentnegotiation.*
import java.util.concurrent.TimeUnit
import kotlin.time.Duration.Companion.seconds
import org.koin.core.context.startKoin
import org.koin.ktor.ext.get
import org.slf4j.LoggerFactory
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.GenerationOrchestrator
import com.genflowly.service.InstructionService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.AIModelsService
import com.genflowly.service.DeveloperApiKeyService
import com.genflowly.service.developerApiKeyPrincipal
import com.genflowly.service.GraphService
import io.ktor.server.auth.bearer


fun main(args: Array<String>) {
    io.ktor.server.netty.EngineMain.main(args)
}

private val logger = LoggerFactory.getLogger("Application")


fun validateCredentials(credential: JWTCredential, auth0Audience: String): JWTPrincipal? {
    val containsAudience = credential.payload.audience.contains(auth0Audience)

    if (containsAudience) {
        return JWTPrincipal(credential.payload)
    }

    return null
}

/**
 * The "auth0" provider: an Auth0 JWT from the Authorization header only, never from the URL,
 * where edge logs, proxies and browser history would keep it.
 */
internal fun AuthenticationConfig.auth0Jwt(jwkProvider: JwkProvider, issuer: String, audience: String) {
    jwt("auth0") {
        authHeader { call ->
            try {
                call.request.parseAuthorizationHeader()
            } catch (_: Exception) {
                null
            }
        }
        verifier(jwkProvider, issuer)
        validate { credential -> validateCredentials(credential, audience) }
        challenge { scheme, realm -> call.respondJwtChallenge(scheme, realm) }
    }
}

fun Application.module() {
    install(ContentNegotiation) {
        json()
    }

    // Metrics + structured request logging (conventions: development.md
    // "Observability"). The Prometheus registry backs Metrics.count/observe
    // and the Ktor per-route HTTP metrics; /metrics is registered below.
    val meterRegistry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)
    Metrics.init(meterRegistry, service = "genai-proxy-server")
    install(MicrometerMetrics) {
        registry = meterRegistry
    }
    configureRequestIds()
    configureRequestErrors()
    configureDatabaseTimeLimits()
    install(CallLogging) {
        callIdMdc("request_id")
        filter { call -> call.request.path() != "/metrics" && call.request.path() != "/health" }
    }
    routing {
        // Scraped by Fly's Prometheus over the private network. Public traffic
        // always arrives through fly-proxy, which adds Fly-Client-IP /
        // X-Forwarded-For — direct 6PN scrapes don't. Hidden from the OpenAPI
        // spec (plain Ktor route builder, not the documented one).
        get("/metrics") {
            val viaPublicProxy = call.request.headers.contains("Fly-Client-IP") ||
                call.request.headers.contains(HttpHeaders.XForwardedFor)
            if (viaPublicProxy) {
                call.respond(HttpStatusCode.NotFound)
            } else {
                call.respondText(meterRegistry.scrape())
            }
        }
    }

    install(OpenApi) {
        // OpenAPI cannot describe WebSocket routes, so the voice session
        // endpoint is injected as a documented pseudo-entry (GET + 101)
        postBuild = { spec, _ ->
            spec.path(Routes.VOICE_SESSION, com.genflowly.activity.voice.voiceSessionSpecPath())
        }
        info {
            title = "GenAI Proxy Service API"
            version = "1.0.0"
            description = """
                REST API for the GenAI proxy service: AI text generation across vendors,
                conversation and instruction management, customer onboarding and configuration.
                Supports image input on generation requests — see the Attachments tag for the
                upload flow — and tool use (function calling) across all vendors, described below.

                Authenticate with a developer API key, created in the web app under
                Settings → Developer. Pass it on every request as
                `Authorization: Bearer gfy_...`. Keys are shown once at creation, expire after
                90 days and can be revoked at any time from the same page. A key works on the
                data plane: generation and its runs, conversations, projects, instructions,
                parts, agents and their versions, helpers, search, attachments, models and
                voice. Everything else needs a signed-in session in the app: storing provider
                keys, vector-DB, tool and connector credentials, account settings and
                preferences, sharing, the Mac app's routes, coding records, onboarding, profile
                and user search.

                ## Tool use (function calling)

                Generation requests accept caller-defined tools; one definition format works
                across OpenAI, Claude and Gemini. Your code executes the tools — the API
                returns the model's tool calls to you and you send the results back.

                **1. Send tools with the request:**
                ```json
                {
                  "aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-5"}],
                  "prompt": {"instructionId": "", "instructionVersion": "", "prompt": "Weather in Paris?"},
                  "selectedResponseId": null, "conversationId": null, "client": "api",
                  "tools": [{
                    "name": "get_weather",
                    "description": "Get current weather for a city",
                    "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}
                  }]
                }
                ```
                `toolChoice` is optional: `"auto"` (default), `"required"`, or a tool name.

                **2. The model may answer with tool calls instead of text.**
                Non-streaming: the response's `toolCalls` field, e.g.
                `[{"id": "call_1", "name": "get_weather", "args": {"city": "Paris"}}]`.
                Streaming: a `{"t": "tc", "v": [...]}` line in the stream; the assistant
                message id is in the `X-Response-Message-Id` header.

                **3. Execute the tools yourself, then continue the turn** by sending a
                follow-up generation request with `selectedResponseId` set to the
                tool-calling message's id, the same `tools`, an empty `prompt`, and:
                ```json
                {"toolResults": [{"toolCallId": "call_1", "content": "18C, sunny"}]}
                ```
                The model then produces the final text answer. The model may also chain
                further tool calls — repeat step 3 until you receive text. Tool exchanges
                are persisted in the conversation, so later turns retain full context.

                ### Computer use (Claude only)

                Anthropic's native computer-use tool lets Claude drive a screen your client
                controls: Claude looks at screenshots and responds with actions (click, type,
                scroll). Your client executes each action against its surface — a backend
                browser (Playwright/Puppeteer), an embedded iframe it can rasterize, or a VM —
                and returns a fresh screenshot. Requires a Claude `aiConfig`; native tool
                types are rejected for other vendors.

                **Step 1 — open the loop.** Set `type` on the tool (no `parameters` —
                Anthropic defines the action space). The required beta header is applied
                automatically. `display_*` must match the pixel size of the screenshots
                you will send; `agentic: false` skips retrieval for pure GUI-driving turns.
                ```json
                {
                  "aiConfig": [{"aiVendor": "CLAUDE", "model": "claude-sonnet-4-6"}],
                  "prompt": {"instructionId": "", "instructionVersion": "", "prompt": "Open example.com and add the first product to the cart"},
                  "selectedResponseId": null, "conversationId": null, "client": "my-app",
                  "agentic": false,
                  "tools": [{"name": "computer", "type": "computer_20250124",
                             "options": {"display_width_px": 1280, "display_height_px": 800}}]
                }
                ```

                **Step 2 — read the action.** The response `text` may be empty; the action
                arrives in `toolCalls` (streaming: a `{"t":"tc"}` event + the
                `X-Response-Message-Id` header):
                ```json
                {"results": [{"messageId": "8f2c...", "conversationId": "conv-123", "text": "",
                              "toolCalls": [{"id": "toolu_01A", "name": "computer", "args": {"action": "screenshot"}}]}]}
                ```
                Actions to implement: `screenshot`; `left_click` / `double_click` /
                `right_click` (`coordinate: [x, y]`); `type` (`text`); `key` (`text`,
                e.g. "Return", "ctrl+s"); `scroll` (`coordinate`, `scroll_direction`,
                `scroll_amount`); plus `mouse_move`, `left_click_drag`, `wait`,
                `cursor_position`.

                **Step 3 — execute and continue.** Same endpoint, empty prompt,
                `selectedResponseId` = the tool-calling message id, the same `tools`
                array re-declared, and the result. For a screenshot action the result
                is the image; for click/type send `content` only ("clicked") — Claude
                usually requests a fresh screenshot next to verify. The screenshot can
                be sent two ways.

                *Option A — inline base64* (simplest; each screenshot rides in the
                request body):
                ```json
                {
                  "aiConfig": [{"aiVendor": "CLAUDE", "model": "claude-sonnet-4-6"}],
                  "prompt": {"instructionId": "", "instructionVersion": "", "prompt": ""},
                  "conversationId": "conv-123", "selectedResponseId": "8f2c...", "client": "my-app",
                  "agentic": false,
                  "tools": [{"name": "computer", "type": "computer_20250124",
                             "options": {"display_width_px": 1280, "display_height_px": 800}}],
                  "toolResults": [{"toolCallId": "toolu_01A", "content": "",
                                   "images": [{"data": "<base64 PNG>", "mediaType": "image/png"}]}]
                }
                ```

                *Option B — S3 reference* (smaller request bodies; screenshots stay
                visible in later conversation turns). First upload the PNG via the
                Attachments flow — `POST /attachments` returns a presigned URL and an
                `s3Key`, `PUT` the raw bytes to the URL — then reference the key:
                ```json
                {
                  "aiConfig": [{"aiVendor": "CLAUDE", "model": "claude-sonnet-4-6"}],
                  "prompt": {"instructionId": "", "instructionVersion": "", "prompt": ""},
                  "conversationId": "conv-123", "selectedResponseId": "8f2c...", "client": "my-app",
                  "agentic": false,
                  "tools": [{"name": "computer", "type": "computer_20250124",
                             "options": {"display_width_px": 1280, "display_height_px": 800}}],
                  "toolResults": [{"toolCallId": "toolu_01A", "content": "",
                                   "images": [{"s3Key": "customers/<customerId>/attachments/<attachmentId>", "mediaType": "image/png"}]}]
                }
                ```
                The `s3Key` must come from your own attachment upload — keys outside
                the authenticated customer's space are rejected.

                **Step 4 — repeat until text.** Each response either carries `toolCalls`
                (back to step 3) or a final `text` answer (done). Cap iterations client-side
                (e.g. 25) so a confused model cannot loop forever.

                Reference client loop:
                ```js
                let convId = null, lastMsgId = null, toolResults = [];
                while (true) {
                  const res = await generateText({ prompt: toolResults.length ? "" : task,
                    conversationId: convId, selectedResponseId: lastMsgId,
                    tools: COMPUTER_TOOL, toolResults });
                  const r = res.results[0];
                  convId = r.conversationId; lastMsgId = r.messageId;
                  if (!r.toolCalls || !r.toolCalls.length) return r.text;   // done
                  toolResults = [];
                  for (const call of r.toolCalls) {
                    const out = await executeOnSurface(call.args);          // your driver
                    toolResults.push(out.screenshot
                      ? { toolCallId: call.id, content: "", images: [{ data: out.screenshot, mediaType: "image/png" }] }
                      : { toolCallId: call.id, content: out.status || "" });
                  }
                }
                ```

                Choosing between the two: inline base64 screenshots are not persisted in
                conversation history — on later turns they replay as
                "[screenshot omitted from history]", so past screenshots are invisible to
                the model. S3-referenced screenshots keep their reference and replay as
                real images. If both `data` and `s3Key` are set on one image, `data` is
                used for the current call.
            """.trimIndent()
        }
        security {
            securityScheme("apiKey") {
                type = AuthType.HTTP
                scheme = AuthScheme.BEARER
                description = "Developer API key (format `gfy_...`), created in the web app " +
                        "under Settings → Developer. Send as `Authorization: Bearer gfy_...`."
            }
            defaultSecuritySchemeNames("apiKey")
            defaultUnauthorizedResponse {
                description = "Missing, invalid or revoked API key"
            }
        }
        tags {
            tag("Generation") {
                description = "AI text generation, model listing and usage. Supports image " +
                        "attachments (see Attachments) and cross-vendor tool use — the " +
                        "request/continue flow is described in the API introduction above."
            }
            tag("Conversations") { description = "Conversation history, sharing and lifecycle" }
            tag("Instructions") { description = "Instruction (persona) management and sharing" }
            tag("Customer") { description = "Onboarding, profile and configuration" }
            tag("Tool Credentials") { description = "Credentials for external tools" }
            tag("Agents") { description = "Agent graph management" }
            tag("Projects") { description = "Projects grouping conversations in the history sidebar" }
            tag("Voice") { description = "Realtime voice sessions and voice model listing" }
            tag("Attachments") {
                description = "Image attachments for AI requests. Flow: POST /attachments with the " +
                        "image's media type and size to get a presigned S3 upload URL, PUT the raw " +
                        "bytes to that URL with Content-Type set to the mediaType returned by " +
                        "POST /attachments, then include the returned attachmentId/s3Key/mediaType " +
                        "in the prompt.attachments array of a generate-text or generate-text-stream " +
                        "request. The s3Key is also accepted in toolResults[].images to send " +
                        "computer-use screenshots by reference (see the API introduction). " +
                        "Uploads have no image-type limit (HEIC/HEIF from phones, AVIF, TIFF, " +
                        "multi-MB photos, ...) and may be up to 50 MB (a PDF 10 MB); a request " +
                        "body is limited to 8 MB by default. At generation time the real format is " +
                        "detected from the bytes and each image is converted/compressed for the " +
                        "target vendor: passed through untouched when already accepted, otherwise " +
                        "re-encoded losslessly, downscaled only to fit a vendor's hard limits, and " +
                        "lossy only as a last resort. Files that cannot be decoded as an image " +
                        "(e.g. SVG, RAW, PDF) or that exceed the server's processing limits fail " +
                        "the generation with a clear error. The original upload is stored " +
                        "unchanged. Up to 10 images per message."
            }
        }
    }

    // Koin must start before Authentication: the apiKey provider needs DeveloperApiKeyService
    startKoin {
        modules(
            appModule()
        )
    }

    val auth0Config = get<com.genflowly.config.AppConfig>()
    configureWebSockets(auth0Config.serving.webSocketMaxFrameBytes)
    if (auth0Config.isProduction && System.getenv("LOG_CONTENT")?.trim().equals("true", ignoreCase = true)) {
        logger.warn("LOG_CONTENT=true is refused in production: no user content is logged")
    }
    val auth0Domain = auth0Config.auth0Domain ?: error("AUTH0_SPA_DOMAIN not set")
    val auth0Audience = auth0Config.auth0Audience ?: error("AUTH0_API_AUDIENCE not set")

    val issuer = "https://$auth0Domain/"

    val jwkProvider = JwkProviderBuilder(issuer)
        .cached(10, 24, TimeUnit.HOURS)
        .rateLimited(10, 1, TimeUnit.MINUTES)
        .build()

    val developerApiKeyService = get<DeveloperApiKeyService>()

    install(Authentication) {
        logger.info("jwkProvider {}", jwkProvider)
        auth0Jwt(jwkProvider, issuer, auth0Audience)
        // Developer API keys (gfy_...) sent as a bearer token; routes opt in via
        // authenticate("auth0", "apiKey") so both JWTs and API keys are accepted
        bearer("apiKey") {
            authenticate { credential ->
                developerApiKeyPrincipal(developerApiKeyService, credential.token)
            }
        }
    }

    configureCors(auth0Config.adminPanelOrigins, auth0Config.serving.corsAllowedOrigins)
    // After CORS, so a refused browser call still carries its CORS headers.
    configureRequestBodyLimits(
        auth0Config.serving.requestBodyLimitBytes,
        mapOf(Routes.SYNC_VECTORS to auth0Config.serving.syncVectorsBodyLimitBytes),
        RequestBodyBudget(
            capacity = maxOf(auth0Config.serving.requestBodyBudgetBytes, auth0Config.serving.requestBodyLimitBytes, auth0Config.serving.syncVectorsBodyLimitBytes),
            perClient = maxOf(auth0Config.serving.requestBodyClientBudgetBytes, auth0Config.serving.requestBodyLimitBytes, auth0Config.serving.syncVectorsBodyLimitBytes),
        ),
        BodyReadTimeouts(
            idle = auth0Config.serving.requestBodyIdleTimeoutSeconds.seconds,
            total = auth0Config.serving.requestBodyReadTimeoutSeconds.seconds,
        ),
    )
    configureRateLimits(auth0Config.serving.rateLimitPerIpPerMinute)


    // Cancel supervised background work (embedding sync, backfills, usage
    // tracking) when the server stops.
    val appScope = get<AppScope>()
    val indexEvents = get<com.genflowly.service.IndexEvents>()
    monitor.subscribe(ApplicationStopping) {
        kotlinx.coroutines.runBlocking { indexEvents.flush() }
        appScope.shutdown()
    }

    val generationOrchestrator = get<GenerationOrchestrator>()
    val runsClient = get<com.genflowly.providers.RunsClient>()
    val customerCredentialsService = get<CustomerCredentialsService>()
    val instructionService = get<InstructionService>()
    val customerProfileService = get<CustomerProfileService>()
    val conversationService = get<ConversationService>()
    val conversationManagementService = get<com.genflowly.service.ConversationManagementService>()
    val aiModelsService = get<AIModelsService>()
    val graphService = get<GraphService>()
    val attachmentService = get<com.genflowly.service.AttachmentService>()
    val voiceSessionService = get<com.genflowly.service.VoiceSessionService>()
    val appConfig = get<com.genflowly.config.AppConfig>()


    val systemApiKeyService = get<com.genflowly.service.SystemApiKeyService>()
    // Platform keys in memory: loaded in the background, refreshed every minute.
    get<com.genflowly.service.PlatformKeyPool>().start()
    // RETIRING platform keys past their grace period become RETIRED, daily.
    systemApiKeyService.startRetirementSweep(get())

    // Refresh the AIModelCatalog table (per-model token limits, fetched from the
    // vendors with the system API keys) once at startup, then every 24 hours.
    val modelCatalogService = get<com.genflowly.service.ModelCatalogService>()
    modelCatalogService.startDailyRefresh(this)

    // One source of truth for request agents: publish any missing SYSTEM
    // request-agent (fresh environments) from the bundled seeds BEFORE serving.
    // Idempotent — existing rows (enabled or disabled) are never touched; the
    // seed manifest itself fails fast on a broken bundle.
    kotlinx.coroutines.runBlocking { get<com.genflowly.service.RequestAgentSeeder>().seedMissing() }

    // Built-in helpers (general, Reviewer) as System rows of the helper
    // library. A failure (e.g. the table not deployed yet) only logs: chat and
    // agents without helperIds don't need them.
    kotlinx.coroutines.runBlocking {
        runCatching { get<com.genflowly.service.HelperService>().seedBuiltIns() }
            .onFailure { logger.warn("Built-in helpers not seeded: {}", it.message) }
        // Agent templates (e.g. Claim comparison) as System agents every account can fork.
        runCatching { get<com.genflowly.service.AgentTemplateService>().seed() }
            .onFailure { logger.warn("Agent templates not seeded: {}", it.message) }
    }

    val requestAgentMapAdminService = get<com.genflowly.service.RequestAgentMapAdminService>()
    val customerRequestAgentMapService = get<com.genflowly.service.CustomerRequestAgentMapService>()
    val memoryService = get<com.genflowly.service.MemoryService>()
    val instructionUsageService = get<com.genflowly.service.InstructionUsageService>()

    // Memory-extraction reconciler: re-dispatches pending extraction work
    // (restart-lost runs, retryable failures, debounce backstops) every minute.
    get<com.genflowly.service.MemoryExtractionService>().startPendingReconciler()
    // Context-snapshot reconciler: runs folds a restart or a failure left queued.
    get<com.genflowly.service.ContextSnapshotService>().startPendingReconciler()
    // Vector retry sweep: re-embeds conversation exchanges and memories whose
    // embed never reached the vector DB, with backoff.
    get<com.genflowly.service.VectorRetryService>().start()
    // Deletion job sweep: resumes account and conversation deletions a restart
    // or failure interrupted, and runs each one's final sweep.
    get<com.genflowly.service.PurgeJobWorker>().start()
    // Sends the index what the database client saw being saved.
    indexEvents.start()
    // Part re-render sweep: finishes the re-renders a part commit left marked
    // (an instance stopped mid-cascade), so no follower serves stale text for long.
    get<com.genflowly.service.PartRenderSweep>().start()
    // One-time: emailLower (the emailIndex key) on profiles written before onboarding set it.
    get<com.genflowly.service.ProfileEmailLowerBackfill>().start()
    // One-time: accountClass (BYOK or PAYGO) on profiles written before classes existed.
    get<com.genflowly.service.CustomerClassBackfill>().start()
    // One-time: where each connector key may be sent, on keys stored without it.
    get<com.genflowly.service.KeyAddressMigration>().start()
    // The Mac app's release manifest, loaded in the background before the first runner asks.
    val desktopReleases = get<com.genflowly.service.DesktopReleaseService>().also { it.start() }
    val exchangeSideEffects = get<com.genflowly.service.ExchangeSideEffects>()
    val unifiedSearchService = get<com.genflowly.service.UnifiedSearchService>()

    val vendorAllowlistService = get<com.genflowly.service.VendorAllowlistService>()
    val customerToolsService = get<com.genflowly.service.CustomerToolsService>()
    val connectorsService = get<com.genflowly.service.ConnectorsService>()
    val projectService = get<com.genflowly.service.ProjectService>()
    val usageSummaryService = get<com.genflowly.service.UsageSummaryService>()
    val usageRateCardRepository = get<com.genflowly.repository.UsageRateCardRepository>()
    val accountDeletionService = get<com.genflowly.service.AccountDeletionService>()
    configureRouting(generationOrchestrator, runsClient, customerProfileService, customerCredentialsService, instructionService, conversationService, conversationManagementService, aiModelsService, graphService, attachmentService, voiceSessionService, developerApiKeyService, systemApiKeyService, modelCatalogService, requestAgentMapAdminService, customerRequestAgentMapService, memoryService, instructionUsageService, exchangeSideEffects, unifiedSearchService, vendorAllowlistService, customerToolsService, connectorsService, projectService, usageSummaryService, usageRateCardRepository, accountDeletionService, get<com.genflowly.service.ConversationIndexingService>(), get<com.genflowly.service.ContentReportService>(), get<com.genflowly.service.BlockService>(), get<com.genflowly.service.HelperService>(), get<com.genflowly.service.AgentSpecService>(), get<com.genflowly.service.ProviderStatsService>(), appConfig, get<com.genflowly.service.VersioningService>(), get<com.genflowly.repository.AgentTestRunRepository>(), get<com.genflowly.repository.ActivityDetailRepository>(), get<com.genflowly.providers.CodingJobsClient>(), get<com.genflowly.service.CodingPreferenceService>(), get<com.genflowly.repository.CodingAuditRepository>(), get<com.genflowly.service.LocalMcpServerService>(), get<com.genflowly.activity.admin.AdminGuard>(), get<com.genflowly.service.CacheVersionService>(), customerAccounts = get(), paygoCaps = get(), customerUsage = get(), customerIndex = get(), desktopReleases = desktopReleases, buildSync = get<com.genflowly.service.BuildSyncService>(), devices = get<com.genflowly.repository.CustomerDeviceRepository>(), deviceKeys = get<com.genflowly.service.DeviceKeyDeliveryService>(), vectorSync = get(), embeddingPath = get(), olderItems = get(), accountEmbeddingModel = get(), readableItems = get(), partService = get<com.genflowly.service.PartService>(), enginePath = get(), engineRelay = get(), conversationReads = get())
}
