package com.genflowly.di

import com.genflowly.config.AppConfig
import com.genflowly.config.ConversationReads
import com.genflowly.config.timeLimited
import com.genflowly.providers.KMSProvider
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.DeveloperApiKeyRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ModelCatalogRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.RequestAgentMapRepository
import com.genflowly.service.AgentResolutionService
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.GenerationAgentExecutor
import com.genflowly.service.RequestAgentMapAdminService
import com.genflowly.service.ConversationService
import kotlinx.serialization.json.Json
import mu.KLogger
import mu.KotlinLogging.logger
import org.koin.core.module.Module
import org.koin.dsl.module
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.GenerationOrchestrator
import com.genflowly.service.GenerationRequestValidator
import com.genflowly.service.InstructionService
import com.genflowly.service.SharedUsersResolver
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.AIModelsService
import com.genflowly.observability.Metrics
import io.ktor.client.*
import io.ktor.client.engine.cio.*
import io.ktor.client.plugins.*
import io.ktor.client.plugins.contentnegotiation.*
import io.ktor.http.*
import io.ktor.serialization.kotlinx.json.*
import org.slf4j.MDC
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.kms.KmsClient
import software.amazon.awssdk.services.s3.S3Client
import software.amazon.awssdk.services.s3.presigner.S3Presigner
import com.genflowly.providers.EncodingServerClient
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RunsClient
import com.genflowly.providers.retryServerErrorsButEngineRefusals
import com.genflowly.providers.S3Provider
import com.genflowly.service.GraphService

fun appModule(): Module = module {
    single { provideJson() }
    single<KLogger> { logger("Logger") }
    single { AppConfig.fromEnv() }
    single { AppScope() }

    single {
        val config = get<AppConfig>()
        val engineSigner = com.genflowly.providers.EngineRequestSigner.fromConfig(
            config.engineServiceKey?.value, config.retrievalServerUrl, config.isProduction,
        )
        val client = HttpClient(CIO) {
            engine {
                // Disabled at the engine level so long-lived WebSocket voice
                // sessions aren't cut off; REST calls are still bounded by the
                // HttpTimeout plugin below (with per-request overrides).
                requestTimeout = 0
            }
            install(HttpRequestRetry) {
                retryServerErrorsButEngineRefusals(maxRetries = 3)
                exponentialDelay()
            }
            // After HttpRequestRetry, so every attempt is signed with its own nonce.
            install(com.genflowly.providers.EngineSigning) { signer = engineSigner }
            install(HttpTimeout) {
                requestTimeoutMillis = 60_000L
                connectTimeoutMillis = 30_000L
                socketTimeoutMillis = 60_000L
            }
            install(ContentNegotiation) {
                json(get<Json>())
            }
            install(io.ktor.client.plugins.websocket.WebSockets)
        }

        // One interceptor covers every outbound call from the shared client:
        // - propagates this request's id (CallId -> MDC) as X-Request-Id, so
        //   retrieval-server and encoding-lambda logs correlate end-to-end;
        // - emits internal_client_total/_duration_seconds for calls to our
        //   internal services (paths are a bounded set, so `operation` is a
        //   safe dimension). WebSocket upgrades get the header but no
        //   duration metric — a session's lifetime is not a request latency.
        val internalHosts = listOfNotNull(
            get<AppConfig>().retrievalServerUrl,
            get<AppConfig>().encodingServerUrl,
        ).mapNotNull { runCatching { Url(it).host }.getOrNull() }.toSet()

        client.plugin(HttpSend).intercept { request ->
            MDC.get("request_id")?.let { rid ->
                if (request.headers[HttpHeaders.XRequestId] == null) {
                    request.headers.append(HttpHeaders.XRequestId, rid)
                }
            }
            val isInternalHttp = request.url.host in internalHosts &&
                !request.url.protocol.isWebsocket()
            if (!isInternalHttp) {
                execute(request)
            } else {
                val operation = request.url.encodedPath
                val start = System.nanoTime()
                try {
                    val call = execute(request)
                    // 4xx vs 5xx matters here: a wall of 4xx means our token/config
                    // is rejected (as in the encoding-gateway 401 outage), 5xx means
                    // the downstream service is broken.
                    val status = when {
                        call.response.status.value < 400 -> "ok"
                        call.response.status.value < 500 -> "4xx"
                        else -> "5xx"
                    }
                    Metrics.count("internal_client_total", 1.0, "operation" to operation, "status" to status)
                    Metrics.observe(
                        "internal_client_duration_seconds",
                        (System.nanoTime() - start) / 1e9,
                        "operation" to operation,
                    )
                    call
                } catch (t: Throwable) {
                    Metrics.count("internal_client_total", 1.0, "operation" to operation, "status" to "error")
                    throw t
                }
            }
        }
        client
    }

    single { com.genflowly.service.EmbeddingPath(get<AppConfig>().index) }
    single { com.genflowly.service.IndexSaves(on = get<com.genflowly.service.EmbeddingPath>().byTheIndex) }
    single {
        val config = get<AppConfig>()
        com.genflowly.service.IndexEvents(
            get(),
            config.index?.let { com.genflowly.providers.IndexEventQueue(com.genflowly.providers.IndexEventQueue.client(config.awsRegion), it.eventsQueueUrl) },
            get(), get(), undecided = { get<com.genflowly.service.OlderItems>().undecided(it) },
            beingWritten = { owner, conversationId, replyId -> get<ConversationRepository>().isBeingWritten(owner, conversationId, replyId) },
        )
    }

    single {
        DynamoDbClient.builder()
            .region(Region.of(get<AppConfig>().awsRegion))
            .timeLimited(get<AppConfig>().database, get<com.genflowly.service.IndexSaves>().let { saves -> if (saves.on) com.genflowly.config.IndexedWrites(saves::add) else null })
            .build()
    }

    single {
        KmsClient.builder()
            .region(Region.of(get<AppConfig>().awsRegion))
            .build()
    }

    single {
        S3Client.builder()
            .region(Region.of(get<AppConfig>().awsRegion))
            .build()
    }

    single {
        S3Presigner.builder()
            .region(Region.of(get<AppConfig>().awsRegion))
            .build()
    }

    single { KMSProvider(get(), get(), get<AppConfig>().kmsKeyId) }
    single { S3Provider(get(), get(), get(), get<AppConfig>().attachmentsBucket) }
    single {
        val releasesBucket = get<AppConfig>().releasesBucket.takeIf { it.isNotBlank() }
        com.genflowly.service.DesktopReleaseService(releasesBucket?.let { S3Provider(get(), get(), get(), it) }, get())
    }
    single { RetrievalServerClient(get(), get(), get(), get<AppConfig>().retrievalServerUrl) }
    single { RunsClient(get(), get(), get(), get<AppConfig>().retrievalServerUrl, record = get()) }
    single { com.genflowly.providers.CodingJobsClient(get(), get(), get(), get<AppConfig>().retrievalServerUrl) }
    single { com.genflowly.repository.CodingPreferenceRepository(get(), get()) }
    single {
        val conversations = get<ConversationRepository>()
        com.genflowly.repository.CodingAuditRepository(get(), get(), { id, askedBy -> conversations.getConversationById(id, askedBy)?.customerId })
    }
    single { com.genflowly.repository.LocalMcpServerRepository(get(), get()) }
    single { com.genflowly.repository.CustomerDeviceRepository(get(), get()) }
    single { com.genflowly.providers.EngineKeysClient(get(), get(), get<AppConfig>().retrievalServerUrl) }
    single { com.genflowly.providers.EngineVectorsClient(get(), get(), get<AppConfig>().retrievalServerUrl) }
    single { com.genflowly.service.AccountEmbeddingModelService(get(), get(), get<AppConfig>().embeddingDefaultModels) }
    single { com.genflowly.service.OlderItems(get(), get(), get(), get()) }
    single { com.genflowly.service.DeviceKeyDeliveryService(get(), get(), get(), get()) }
    single { com.genflowly.service.LocalMcpServerService(get(), get()) }
    single {
        com.genflowly.service.CodingPreferenceService(get(), get(), get(), get(), get(), connectors = get(), localServers = get())
    }
    single { EncodingServerClient(get(), get(), get<AppConfig>().encodingServerUrl) }

    // Per-domain repositories (the dissolved DynamoDBProvider)
    single { com.genflowly.repository.BuildSyncSequenceRepository(get(), get(), background = get<AppScope>()) }
    single { com.genflowly.repository.SyncChangeRepository(get(), get(), get()) }
    single { ConversationReads(get<AppConfig>().serving.conversations) }
    single { ConversationRepository(get(), get(), get(), syncSequence = get(), reads = get()) }
    single { CustomerProfileRepository(get(), get()) }
    single { com.genflowly.service.ProfileEmailLowerBackfill(get(), get()) }
    single {
        com.genflowly.service.CustomerClassBackfill(
            get(), get(), get(), com.genflowly.service.CustomerClassBackfill.Mode.of(get<AppConfig>().customerClassMigration),
            paygoEnabled = get<AppConfig>().paygoEnabled,
        )
    }
    single { ShareRepository(get(), get()) }
    single { com.genflowly.repository.CustomerBlockRepository(get(), get()) }
    single { com.genflowly.repository.ContentReportRepository(get()) }
    single { com.genflowly.providers.SnsNotifier(get()) }
    single { com.genflowly.service.ContentFilter.fromResource() }
    single { CustomerCredentialsRepository(get(), get()) }
    single { com.genflowly.repository.CustomerToolsRepository(get(), get()) }
    single { com.genflowly.repository.EmbeddingModelCatalogRepository(get(), get()) }
    single { DeveloperApiKeyRepository(get(), get()) }
    single { com.genflowly.repository.SystemApiKeysRepository(get()) }
    single { ModelCatalogRepository(get(), get()) }
    single { com.genflowly.repository.SystemApiKeyUsageRepository(get()) }
    single { com.genflowly.repository.UsageRollupRepository(get(), get(), keyUsage = get(), paygoEnabled = get<AppConfig>().paygoEnabled) }
    single { com.genflowly.repository.UsageRateCardRepository(get(), get()) }
    single { com.genflowly.repository.MemoryOpLog(get(), get()) }
    single { com.genflowly.repository.MemoryRepository(get(), get(), get(), ops = get()) }
    single { com.genflowly.repository.UsageSyncRepository(get()) }
    single { com.genflowly.repository.VectorSyncPendingRepository(get(), get()) }
    single { com.genflowly.repository.PurgeJobRepository(get()) }
    single { com.genflowly.repository.PurgeRepository(get(), get()) }
    single { com.genflowly.repository.ContextSnapshotRepository(get(), get()) }
    single { com.genflowly.repository.ProjectRepository(get(), get(), syncSequence = get()) }
    single { InstructionRepository(get(), get(), cacheBytes = get<AppConfig>().serving.items.textCacheBytes) }
    single { GraphRepository(get(), get()) }
    single { RequestAgentMapRepository(get(), get()) }
    single { com.genflowly.repository.CacheVersionRepository(get()) }
    single { com.genflowly.service.CacheVersionService(get()) }

    single { SharedUsersResolver(get(), get()) }
    single { com.genflowly.service.CustomerEntitlementService(get(), get(), get(), accounts = get(), path = get()) }
    single {
        com.genflowly.service.EmbeddingModelCatalogService(
            get(), get(), get(), get<com.genflowly.di.AppScope>(), get()
        )
    }
    single { com.genflowly.providers.SealingKeyProvider(get(), get<AppConfig>().sealingKmsKeyId) }
    single {
        CustomerCredentialsService(
            get(), get(), get(), get(), get(), get(), get(), get(), get(), sealingKeys = get(),
            holds = get(),
            refusePlaintextCredentials = get<AppConfig>().refusePlaintextToolCredentials,
            refusePlaintextVendorKeys = get<AppConfig>().refusePlaintextVendorKeys,
            requireKeyAddresses = com.genflowly.service.KeyAddressMigration.Mode.of(get<AppConfig>().keyAddressMigration) ==
                com.genflowly.service.KeyAddressMigration.Mode.APPLY,
            keyAddresses = get(),
            accountEmbeddingModel = get(), engineVectors = get(), devices = get(), olderItems = get(),
        )
    }
    single {
        com.genflowly.service.CustomerToolsService(
            get(), get(), get(), get<AppConfig>().retrievalServerUrl, keyAddresses = get(),
        )
    }
    single {
        com.genflowly.service.ConnectorsService(
            get(), get(), get(), get<AppConfig>().retrievalServerUrl, localServers = get(), codingPreferences = get(), credentials = get(),
            keyAddresses = get(),
        )
    }
    single { com.genflowly.service.ConnectorKeyAddresses(get(), get()) }
    single {
        com.genflowly.service.KeyAddressMigration(
            get(), get(), get(), com.genflowly.service.KeyAddressMigration.Mode.of(get<AppConfig>().keyAddressMigration),
        )
    }
    single { com.genflowly.service.VendorAllowlistService(get(), cacheVersionService = get()) }
    single {
        com.genflowly.repository.AgentTestRunRepository(get(), get(), get(), deleteCodingRecords = { customerId, runId ->
            get<com.genflowly.service.ContentDeletionService>().requestTestRunDeletion(customerId, runId)
        })
    }
    single { com.genflowly.repository.ActivityDetailRepository(get(), get()) }
    single {
        com.genflowly.service.ReadableInstructions(get()) { customerId, instructionId, creator ->
            get<com.genflowly.service.InstructionService>().canRead(customerId, instructionId, creator)
        }
    }
    single {
        GraphService(
            get(), get(), get(), get(), get(), customerToolsRepository = get(), versions = get(), testRuns = get(), buildSync = get(),
            readable = get(),
            reads = get(),
        )
    }
    single { com.genflowly.repository.EntityVersionRepository(get(), get()) }
    single { com.genflowly.repository.PartRepository(get(), get(), cacheBytes = get<AppConfig>().serving.items.textCacheBytes) }
    single { com.genflowly.repository.PartFollowerRepository(get()) }
    single { com.genflowly.service.DeveloperKeyWrites(get(), get(), get(), followers = get()) }
    single {
        com.genflowly.service.PartService(
            get(), get(), get(), get(), get(), get(), followers = get(), cacheVersions = get(), sharedUsers = get(), syncChanges = get(),
            purge = get(),
            index = get(),
            users = object : com.genflowly.service.PartUsers {
                override suspend fun of(customerId: String, instructionId: String) =
                    get<InstructionService>().latestFor(customerId, instructionId)?.let { (row, role) -> row.name to role.canEdit }

                override suspend fun freeze(customerId: String, instructionId: String, partId: String) =
                    get<com.genflowly.service.PartRenderCascade>().freeze(customerId, instructionId, partId)
            },
            encoding = get(), retrieval = get(), entitlements = get(), appScope = get(),
            reads = get(), limits = get<AppConfig>().serving.items,
        )
    }
    single { com.genflowly.service.PartRenderCascade(get(), get(), get()) }
    single { com.genflowly.service.PartRenderSweep(get(), get()) }
    single {
        com.genflowly.service.VersioningService(
            get(), get(),
            listOf(
                com.genflowly.service.AgentVersionAdapter(get(), get()),
                com.genflowly.service.InstructionVersionAdapter(get()),
                com.genflowly.service.MemoryVersionAdapter(get(), get(), ops = get()),
                com.genflowly.service.PartVersionAdapter(get(), cascade = { get<com.genflowly.service.PartRenderCascade>() }),
            ),
            keyWrites = get(),
        )
    }
    single { com.genflowly.repository.HelperRepository(get(), get()) }
    single {
        com.genflowly.service.HelperService(
            get(), get(), get(),
            readable = get(),
        )
    }
    single { com.genflowly.repository.ProviderStatsRepository(get(), get()) }
    single { com.genflowly.service.ProviderStatsService(get(), get(), get()) }
    single { com.genflowly.service.AgentSpecService(get(), get(), get(), get(), readable = get(), reads = get()) }
    single { com.genflowly.service.AgentTemplateService(get(), get(), get()) }
    single { com.genflowly.service.RequestAgentSeeds() }
    single { com.genflowly.service.RequestAgentSeeder(get(), get(), get(), get(), get(), get(), get()) }
    single { AgentResolutionService(get(), get(), get()) }
    single { GenerationAgentExecutor(get(), get(), get(), get(), get(), paygoCaps = get(), keyUsage = get(), holds = get(), catalog = get()) }
    single { com.genflowly.service.BackgroundRunHolds() }
    single { RequestAgentMapAdminService(get(), get(), get(), get()) }
    single { com.genflowly.service.CustomerRequestAgentMapService(get(), get(), get(), get()) }
    single { com.genflowly.service.AuthCache() }
    single { com.genflowly.repository.AdminAuditLogRepository(get()) }
    single { com.genflowly.service.AdminAuditService(get(), get<AppScope>()) }
    single { com.genflowly.activity.admin.AdminGuard(get(), get(), audit = get()) }
    single { com.genflowly.service.CustomerAccountCache(get(), paygoEnabled = get<AppConfig>().paygoEnabled) }
    single { com.genflowly.repository.PaygoCapRepository(get()) }
    single { com.genflowly.service.PaygoCapService(get(), get()) }
    single { CustomerProfileService(get(), get(), get(), get(), get(), authCache = get(), accounts = get(), paygoCaps = get(), olderItems = get()) }
    single { com.genflowly.service.CustomerAccountAdminService(get(), get(), paygoCaps = get(), purgeJobs = get()) }
    single {
        InstructionService(
            get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), parts = get(), followers = get(),
            cacheVersions = get(), syncChanges = get(), purge = get(), keyWrites = get(),
            healer = com.genflowly.service.RenderHealer { get<com.genflowly.service.PartRenderCascade>().heal(it) },
            reads = get(), limits = get<AppConfig>().serving.items, holds = get(), index = get(),
        )
    }
    single { ConversationService(get(), get(), get(), get(), get(), get(), get()) }
    single {
        com.genflowly.service.ItemReaders(get(), get(), get(), ownerOf = { id ->
            if (id.startsWith(com.genflowly.service.PartService.ID_PREFIX)) get<com.genflowly.repository.PartRepository>().getLatest(id, consistent = true)?.creator
            else get<InstructionService>().latestRow(id)?.creator
        })
    }
    single { com.genflowly.service.BlockService(get(), get(), get(), get(), get(), get(), readers = get()) }
    single {
        com.genflowly.service.ContentReportService(
            get(), get(), get(), get(), get(), get(), get(), get(), get(), cacheVersionService = get(), parts = get(), readers = get(),
            retention = java.time.Duration.ofDays(get<AppConfig>().contentReportRetentionDays),
            reportsPageUrl = get<AppConfig>().adminPanelOrigins.firstOrNull()?.let { "$it/reports" },
        )
    }
    single { com.genflowly.service.InstructionUsageService(get(), get(), get()) }
    single { ConversationManagementService(get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), contextSnapshots = get(), reads = get()) }
    single { com.genflowly.service.ProjectService(get(), get(), get(), get(), get()) }
    single {
        com.genflowly.service.BuildSyncService(
            get(), get(), get(), get(), get(), get(), get(), get(), codingAudit = get(),
            parts = get(), instructions = get(), versioning = get(), syncChanges = get(),
            connectors = get(), localServers = get(), codingPreferences = get(), cacheVersions = get(),
            memorySync = get(), usageSync = get(),
        )
    }
    single { com.genflowly.service.MemorySyncService(get(), get(), get()) }
    single { GenerationRequestValidator(get()) }
    single { com.genflowly.service.MemoryVectorService(get(), get(), get(), get(), get()) }
    single { com.genflowly.service.MemoryCleanup(get(), get(), get(), get(), get(), get(), get(), escalation = get(), index = get()) }
    single { com.genflowly.service.MemoryService(get(), get(), get(), get(), get(), get(), get(), reads = get()) }
    single {
        com.genflowly.service.MemoryExtractionService(
            get(), get(), get(), get(), get(), get(), get(), get(),
            logContent = !get<AppConfig>().isProduction
        )
    }
    single {
        com.genflowly.service.ContextSnapshotService(
            get(), get(), get(), get(), get(), get(), get(),
            logContent = !get<AppConfig>().isProduction
        )
    }
    single { com.genflowly.service.ConversationIndexingService(get(), get(), get(), get(), get(), get(), get(), index = get()) }
    single { com.genflowly.service.VectorRetryService(get(), get(), get(), get(), path = get(), index = get()) }
    single { com.genflowly.providers.CustomerDocumentsPurger(get(), get<AppConfig>().customerDocumentsBucket) }
    single { com.genflowly.providers.Auth0ManagementClient(get(), get<AppConfig>().auth0Management) }
    single { com.genflowly.service.PurgeJobRunner(get()) }
    single {
        com.genflowly.service.AccountDeletionService(
            get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), entityVersions = get(), codingAudit = get(), codingJobs = get(),
            authCache = get(), vectorDbAssignments = get(), escalation = get(), readers = get(),
            index = get<AppConfig>().index?.let { com.genflowly.service.CustomerIndexDeletion(get(), com.genflowly.repository.IndexProgressRepository(get(), it.progressTable), get(), get()) },
        )
    }
    single {
        com.genflowly.service.ContentDeletionService(
            get(), get(), get(), get(), get(), get(), get(), codingAudit = get(), codingJobs = get(), escalation = get(), index = get(),
        )
    }
    single {
        com.genflowly.service.PurgeEscalation(
            get(), get(), java.time.Duration.ofDays(get<AppConfig>().vectorPurgeEscalationDays),
        )
    }
    single {
        com.genflowly.service.PurgeJobWorker(
            get(),
            get(),
            com.genflowly.repository.PurgeJobType.entries.associateWith { type ->
                when (type) {
                    com.genflowly.repository.PurgeJobType.ACCOUNT -> get<com.genflowly.service.AccountDeletionService>()
                    com.genflowly.repository.PurgeJobType.CONVERSATION,
                    com.genflowly.repository.PurgeJobType.NOTE,
                    com.genflowly.repository.PurgeJobType.TEST_RUN -> get<com.genflowly.service.ContentDeletionService>()
                    com.genflowly.repository.PurgeJobType.MEMORY,
                    com.genflowly.repository.PurgeJobType.MEMORY_RUNS,
                    com.genflowly.repository.PurgeJobType.MEMORY_VECTORS -> get<com.genflowly.service.MemoryCleanup>()
                    com.genflowly.repository.PurgeJobType.READERS -> get<com.genflowly.service.ItemReaders>()
                    com.genflowly.repository.PurgeJobType.INDEX_EVENT -> get<com.genflowly.service.IndexEvents>()
                }
            },
            get()
        )
    }
    single {
        val conversations = get<ConversationRepository>()
        com.genflowly.service.ExchangeSideEffects(
            get(), get(), get(), get(), ownerOf = { id, askedBy -> conversations.getConversationById(id, askedBy)?.customerId ?: askedBy },
        )
    }
    single { com.genflowly.service.ReadableItems.by(get(), get()) }
    single { com.genflowly.service.UnifiedSearchService(get(), get(), get(), get(), instructions = get(), parts = get(), reads = get()) }
    single { com.genflowly.service.AgentSpaces(get()) }
    single { GenerationOrchestrator(get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), get(), entityVersions = get(), testRunStore = get(), activityDetails = get(), codingPreferences = get(), paygoCaps = get(), chatKeys = get(), agentSpaces = get(), contextSnapshots = get(), contextBudgetTokenCap = get<AppConfig>().contextBudgetTokenCap, reads = get()) }
    single { com.genflowly.service.ChatKeyResolver(get(), get(), get()) }
    single { com.genflowly.repository.EnginePathRepository(get()) }
    single {
        val config = get<AppConfig>()
        val accounts = get<com.genflowly.repository.EnginePathRepository>()
        com.genflowly.service.EnginePathSwitch(accounts::accountSetting, config.enginePathAccounts, config.enginePathAll)
    }
    single { com.genflowly.providers.EngineRunRecord(get(), get(), get<AppConfig>().retrievalServerUrl) }
    single { com.genflowly.providers.EngineTurnsClient(get(), get(), get<AppConfig>().retrievalServerUrl, get<AppScope>(), get()) }
    single { com.genflowly.service.EngineTurnRelay(get(), get()) }
    single { com.genflowly.service.AttachmentService(get()) }
    single { com.genflowly.service.VoiceSessionService(get(), get(), get(), get(), get(), get(), get(), agentSpaces = get(), reads = get(), modelCatalog = get()) }
    single { AIModelsService(get(), get()) }
    single { com.genflowly.service.DeveloperApiKeyService(get(), get(), get(), get()) }
    single { com.genflowly.service.PlatformKeyPool(get(), get(), cacheVersionService = get()) }
    single { com.genflowly.service.PlatformKeyUsageRecorder(get(), get(), get()) }
    single { com.genflowly.repository.PlatformVectorDbAssignmentRepository(get()) }
    single { com.genflowly.providers.VectorDbEndpoints(get<AppConfig>().vectorDbHostSuffixes) }
    single {
        com.genflowly.service.SystemApiKeyService(
            get(), get(), get(), get(), usageRepository = get(), cacheVersionService = get(), vectorDbEndpoints = get(),
        )
    }
    single { com.genflowly.service.ModelCatalogService(get(), get(), get()) }
    single { com.genflowly.service.CostCalculationService(get()) }
    single { com.genflowly.service.UsageSummaryService(get(), get()) }
    single { com.genflowly.service.CustomerUsageAdminService(get(), get()) }
    single {
        val config = get<AppConfig>()
        com.genflowly.service.CustomerIndexAdminService(
            get(), get(), get(),
            config.index?.let { com.genflowly.providers.IndexStatusClient(com.genflowly.providers.IndexStatusClient.client(config.awsRegion), it.statusFunction) },
        )
    }
}

fun provideJson(): Json {
    return Json {
        ignoreUnknownKeys = true
        isLenient = true
    }
}
