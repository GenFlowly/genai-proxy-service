package com.genflowly

import com.genflowly.service.markDeveloperKeyCalls
import com.genflowly.activity.agent.registerCreateAgentRoutes
import com.genflowly.activity.agent.registerCustomerRequestAgentRoutes
import com.genflowly.activity.agent.registerCreateGraphAgentRoutes
import com.genflowly.activity.agent.registerDeleteAgentRoutes
import com.genflowly.activity.agent.registerForkAgentRoutes
import com.genflowly.activity.agent.registerGetAgentRoutes
import com.genflowly.activity.agent.registerAgentSpecRoutes
import com.genflowly.activity.agent.registerProviderStatsRoutes
import com.genflowly.activity.agent.registerGetCustomerAgentsRoutes
import com.genflowly.activity.helper.registerHelperRoutes
import com.genflowly.activity.agent.registerUpdateAgentRoutes
import com.genflowly.activity.versioning.registerVersioningRoutes
import com.genflowly.activity.agent.registerAgentTestRunRoutes
import com.genflowly.activity.conversation.registerCreateConversationShareRoutes
import com.genflowly.activity.conversation.registerCreateConversationTitleRoutes
import com.genflowly.activity.conversation.registerDeleteConversationRoutes
import com.genflowly.activity.conversation.registerGetActivityDetailRoutes
import com.genflowly.activity.conversation.registerGetConversationMetaRoutes
import com.genflowly.activity.conversation.registerGetConversationRoutes
import com.genflowly.activity.conversation.registerGetConversationSharedUsersRoutes
import com.genflowly.activity.conversation.registerAssignConversationProjectRoutes
import com.genflowly.activity.conversation.registerGetCustomerConversationsPaginatedRoutes
import com.genflowly.activity.conversation.registerGetPinnedConversationsRoutes
import com.genflowly.activity.project.registerProjectRoutes
import com.genflowly.activity.search.registerSearchRoutes
import com.genflowly.activity.sync.registerBlobSyncRoutes
import java.time.Duration
import com.genflowly.activity.sync.registerBuildSyncRoutes
import com.genflowly.activity.sync.registerVectorSyncRoutes
import com.genflowly.activity.conversation.registerForkConversationRoutes
import com.genflowly.activity.conversation.registerMarkConversationReadRoutes
import com.genflowly.activity.conversation.registerPinConversationRoutes
import com.genflowly.activity.conversation.registerUnpinConversationRoutes
import com.genflowly.activity.customer.registerCustomerProfileSettingsRoutes
import com.genflowly.activity.customer.registerGetProfileRoutes
import com.genflowly.activity.customer.registerOnboardCustomerRoutes
import com.genflowly.activity.customer.registerSearchRoutes
import com.genflowly.activity.customer.registerEmbeddingKeyRoutes
import com.genflowly.activity.customer.registerStoreApiKeyRoutes
import com.genflowly.activity.customer.registerStoreVectorDBConfigRoutes
import com.genflowly.activity.customer.registerConnectorsRoutes
import com.genflowly.activity.customer.registerCustomerToolsRoutes
import com.genflowly.activity.customer.registerToolCredentialsRoutes
import com.genflowly.activity.generation.registerCancelGenerationRoute
import com.genflowly.activity.generation.registerRunRoutes
import com.genflowly.activity.coding.registerCodingJobRecordRoutes
import com.genflowly.activity.coding.registerCodingPreferenceRoutes
import com.genflowly.activity.coding.registerLocalMcpServerRoutes
import com.genflowly.activity.desktop.registerDesktopReleaseRoutes
import com.genflowly.activity.desktop.registerDesktopRunnerRoutes
import com.genflowly.activity.desktop.registerDeviceRoutes
import com.genflowly.activity.generation.registerGenerateTextRoutes
import com.genflowly.activity.generation.registerGenerateTextStreamRoutes
import com.genflowly.activity.generation.registerGetAIUsageActivityRoutes
import com.genflowly.activity.generation.registerGetTextGenerationModelsRoutes
import com.genflowly.activity.generation.registerSaveAIConfigPreferencesRoutes
import com.genflowly.activity.instruction.registerCreateInstructionRoutes
import com.genflowly.activity.instruction.registerCreateInstructionShareRoutes
import com.genflowly.activity.instruction.registerDeleteInstructionRoutes
import com.genflowly.activity.instruction.registerGetCustomerInstructionListRoutes
import com.genflowly.activity.instruction.registerSearchInstructionsRoutes
import com.genflowly.activity.instruction.registerGetRecentInstructionsRoutes
import com.genflowly.activity.instruction.registerGetInstructionSharedUsersRoutes
import com.genflowly.activity.instruction.registerGetInstructionUsageRoutes
import com.genflowly.activity.instruction.registerGetInstructionVersionRoutes
import com.genflowly.activity.part.registerPartRoutes
import com.genflowly.activity.developer.registerDeveloperApiKeysRoutes
import com.genflowly.activity.admin.registerAdminAuditRoutes
import com.genflowly.activity.admin.registerCustomerAccountRoutes
import com.genflowly.activity.admin.registerCustomerIndexRoutes
import com.genflowly.activity.admin.registerCustomerUsageRoutes
import com.genflowly.activity.admin.registerPaygoLimitsRoutes
import com.genflowly.activity.admin.registerDefaultGraphRoutes
import com.genflowly.activity.admin.registerRequestAgentMapRoutes
import com.genflowly.activity.admin.registerSystemAgentVersionRoutes
import com.genflowly.activity.admin.registerSystemHelperRoutes
import com.genflowly.activity.admin.registerVendorAllowlistRoutes
import com.genflowly.activity.admin.registerContentReportsAdminRoutes
import com.genflowly.activity.moderation.registerModerationRoutes
import com.genflowly.activity.admin.registerUsageRateCardRoutes
import com.genflowly.activity.usage.registerUsageRoutes
import com.genflowly.activity.admin.registerSystemVendorApiKeysRoutes
import com.genflowly.activity.attachment.registerAttachmentRoutes
import com.genflowly.activity.account.registerAccountRoutes
import com.genflowly.activity.indexing.registerIndexingRoutes
import com.genflowly.activity.memory.registerMemoryAdminRoutes
import com.genflowly.activity.memory.registerMemoryRoutes
import com.genflowly.activity.voice.registerGetVoiceModelsRoutes
import com.genflowly.activity.voice.registerVoiceCallControlRoutes
import com.genflowly.activity.voice.registerVoiceClientSecretRoutes
import com.genflowly.activity.voice.registerVoiceSessionRoutes
import com.genflowly.service.DeveloperApiKeyService
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.openApi
import io.github.smiley4.ktorswaggerui.swaggerUI
import io.ktor.http.ContentType
import io.ktor.server.application.*
import io.ktor.server.response.*
import io.ktor.server.routing.*
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.GenerationOrchestrator
import com.genflowly.service.InstructionService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.ConversationService
import com.genflowly.service.AIModelsService
import com.genflowly.service.GraphService
import com.genflowly.config.AppConfig
import com.genflowly.service.AttachmentService
import com.genflowly.service.VoiceSessionService

object Routes {
    private const val API_V1 = "/api/v1"
    const val API_ROOT = "/"

    const val GENERATE_TEXT = "$API_V1/generate-text"
    const val GENERATE_TEXT_STREAM = "$API_V1/generate-text-stream"
    const val CANCEL_GENERATION = "$API_V1/generations/cancel"
    // Durable-run reattach (reload recovery) + resume (human-in-the-loop reply).
    const val REATTACH_RUN = "$API_V1/runs/{runId}/stream"
    const val RESUME_RUN = "$API_V1/runs/{runId}/resume"
    const val CODING_PREFERENCES = "$API_V1/coding-preferences"
    const val CODING_PREFERENCE = "$API_V1/coding-preferences/{scope}/{id}"
    const val LOCAL_MCP_SERVERS = "$API_V1/local-mcp-servers"
    const val LOCAL_MCP_SERVER = "$API_V1/local-mcp-servers/{serverId}"
    const val LOCAL_MCP_SERVER_TOOLS = "$API_V1/local-mcp-servers/{serverId}/tools"
    const val DESKTOP_RUNNERS = "$API_V1/desktop/runners"
    const val DESKTOP_HEARTBEAT = "$API_V1/desktop/runners/{runnerId}/heartbeat"
    const val DESKTOP_NEXT_JOB = "$API_V1/desktop/runners/{runnerId}/jobs/next"
    const val DESKTOP_JOB = "$API_V1/desktop/runners/{runnerId}/jobs/{jobId}"
    const val DESKTOP_JOB_EVENTS = "$API_V1/desktop/runners/{runnerId}/jobs/{jobId}/events"
    const val DESKTOP_JOB_FINISH = "$API_V1/desktop/runners/{runnerId}/jobs/{jobId}/finish"
    const val DESKTOP_JOB_FAIL = "$API_V1/desktop/runners/{runnerId}/jobs/{jobId}/fail"
    const val DESKTOP_JOB_START = "$API_V1/desktop/runners/{runnerId}/jobs/{jobId}/start"
    const val DESKTOP_JOB_QUESTIONS = "$API_V1/desktop/runners/{runnerId}/jobs/{jobId}/questions"
    const val DESKTOP_JOB_QUESTION = "$API_V1/desktop/runners/{runnerId}/jobs/{jobId}/questions/{questionId}"
    const val DESKTOP_JOB_MCP_TOOLS = "$API_V1/desktop/runners/{runnerId}/jobs/{jobId}/mcp/tools"
    const val DESKTOP_JOB_MCP_CALL = "$API_V1/desktop/runners/{runnerId}/jobs/{jobId}/mcp/call"
    const val DESKTOP_RELEASES = "$API_V1/desktop/releases"
    // The Mac app's offline-first Build sync: one path, POST pushes and GET pulls.
    const val SYNC_BUILD = "$API_V1/sync/build"
    // The Mac's attachments both ways (UA-638): presigned S3 URLs for the blobs a sync named.
    const val SYNC_BLOBS = "$API_V1/sync/blobs"
    // The Mac app's vectors into the account's own vector DB, and the model it embeds with (UA-637).
    const val SYNC_EMBEDDING_MODEL = "$API_V1/sync/embedding-model"
    const val SYNC_VECTORS = "$API_V1/sync/vectors"
    const val SYNC_VECTORS_DELETE = "$API_V1/sync/vectors/delete"
    const val DESKTOP_RELEASE_DOWNLOAD = "$API_V1/desktop/releases/download"
    // The Macs signed in to an account (UA-633): registered at sign-in, listed and revoked from Settings.
    const val DEVICES = "$API_V1/devices"
    const val DEVICE_REVOKE = "$API_V1/devices/{deviceId}/revoke"
    const val DEVICE_AUDIT = "$API_V1/devices/{deviceId}/audit"
    const val DEVICE_KEYS = "$API_V1/devices/{deviceId}/keys"
    const val DEVICE_CHALLENGE = "$API_V1/devices/{deviceId}/challenge"
    const val CODING_JOB_RECORD = "$API_V1/coding-jobs/{jobId}"
    const val CODING_JOB_DIFF = "$API_V1/coding-jobs/{jobId}/diff"
    const val STORE_API_KEY = "$API_V1/store-api-key"
    const val STORE_VENDOR_CONFIG = "$API_V1/store-vendor-config"
    const val EMBEDDING_KEYS = "$API_V1/embedding-keys"
    const val EMBEDDING_KEY = "$API_V1/embedding-keys/{vendor}"
    const val STORE_EMBEDDING_KEY = "$API_V1/store-embedding-key"
    const val EMBEDDING_MODELS = "$API_V1/embedding-models"
    const val OLDER_ITEMS = "$EMBEDDING_MODELS/older-items"
    const val OLDER_ITEMS_EMBED_AGAIN = "$OLDER_ITEMS/embed-again"
    const val STORE_VECTOR_DB_CONFIG = "$API_V1/store-vector-db-config"
    const val ONBOARD_CUSTOMER = "$API_V1/onboard"
    const val UPDATE_USERNAME = "$API_V1/profile/username"
    const val UPDATE_DISCOVERABILITY = "$API_V1/profile/discoverability"
    const val COMPLETE_ONBOARDING = "$API_V1/profile/onboarding-completed"
    const val AI_DATA_CONSENT = "$API_V1/profile/ai-data-consent"
    const val SEARCH_USERS = "$API_V1/users/search"
    const val REPORTS = "$API_V1/reports"
    const val SHARED_ITEM_OWNER = "$API_V1/shared-item/owner"
    const val BLOCKS = "$API_V1/blocks"
    const val BLOCK = "$API_V1/blocks/{customerId}"
    const val ADMIN_REPORTS = "$API_V1/admin/reports"
    const val ADMIN_REPORT = "$API_V1/admin/reports/{entityId}/{reporterCustomerId}"
    const val GET_TEXT_GENERATION_MODELS = "$API_V1/models"
    const val PROVIDERS = "$API_V1/providers"
    const val SAVE_AI_CONFIG_PREFERENCES = "$API_V1/save-ai-config"
    const val GET_CONVERSATION = "$API_V1/chat"
    const val GET_CONVERSATION_META = "$API_V1/chat/meta"
    const val CREATE_INSTRUCTION = "$API_V1/instruction"
    const val CREATE_INSTRUCTION_DRAFT = "$API_V1/instruction/draft"
    const val CREATE_INSTRUCTION_SHARE = "$API_V1/instruction/share"
    const val GET_INSTRUCTION_SHARED_USERS = "$API_V1/instruction/shared"
    const val DELETE_INSTRUCTION = "$API_V1/instruction/{instructionId}"
    const val GET_CUSTOMER_INSTRUCTIONS = "$API_V1/instructions"
    const val INSTRUCTION_TEMPLATES = "$API_V1/instructions/templates"
    const val SEARCH_INSTRUCTIONS = "$API_V1/instructions/search"
    const val GET_RECENT_INSTRUCTIONS = "$API_V1/instructions/recent"
    const val GET_CUSTOMER_INSTRUCTION_VERSION = "$API_V1/instruction/version"
    const val INSTRUCTION_USAGE = "$API_V1/instruction/{instructionId}/usage"
    const val CREATE_PART = "$API_V1/part"
    const val CREATE_PART_DRAFT = "$API_V1/part/draft"
    const val PARTS = "$API_V1/parts"
    const val SEARCH_PARTS = "$API_V1/parts/search"
    const val PART = "$API_V1/parts/{partId}"
    const val PART_VERSION = "$API_V1/parts/{partId}/version"
    const val PART_FOLLOWERS = "$API_V1/parts/{partId}/followers"
    const val PART_SHARE = "$API_V1/parts/share"
    const val PART_SHARED_USERS = "$API_V1/parts/shared"
    const val CREATE_CONVERSATION_TITLE = "$API_V1/conversation/title"
    const val CREATE_CONVERSATION_SHARE = "$API_V1/conversation/share"
    const val GET_CONVERSATION_SHARED_USERS = "$API_V1/conversation/shared"
    const val GET_AI_USAGE = "$API_V1/message/usage"
    const val GET_CUSTOMER_CONVERSATIONS_PAGINATED = "$API_V1/conversations"
    const val DELETE_CONVERSATION = "$API_V1/conversation/{conversationId}"
    const val MESSAGE_ACTIVITY_DETAIL = "$API_V1/conversation/{conversationId}/messages/{messageId}/activity-detail"
    // Flat paths with ?conversationId= query params — path-embedded ids fragment
    // the per-route metrics (development.md "API metrics & dashboards").
    const val PIN_CONVERSATION = "$API_V1/conversation/pin"
    const val UNPIN_CONVERSATION = "$API_V1/conversation/unpin"
    const val FORK_CONVERSATION = "$API_V1/conversation/fork"
    const val MARK_CONVERSATION_READ = "$API_V1/conversation/read"
    const val GET_PINNED_CONVERSATIONS = "$API_V1/conversations/pinned"
    const val ASSIGN_CONVERSATION_PROJECT = "$API_V1/conversation/assign-project"
    const val UNASSIGN_CONVERSATION_PROJECT = "$API_V1/conversation/unassign-project"
    // Projects grouping conversations in the history sidebar. Ids in query
    // params (same metrics rationale as pin/unpin above).
    const val CREATE_PROJECT = "$API_V1/project"
    const val GET_PROJECTS = "$API_V1/projects"
    // Flat path with ?projectId= (same metrics rationale as pin/unpin above)
    const val GET_PROJECT_CONVERSATIONS = "$API_V1/projects/conversations"
    const val RENAME_PROJECT = "$API_V1/project/rename"
    const val DELETE_PROJECT = "$API_V1/project"
    const val SEARCH = "$API_V1/search"
    const val GET_PROFILE = "$API_V1/profile"

    const val TOOL_CREDENTIALS = "$API_V1/tool-credentials"
    const val TOOL_CREDENTIALS_SEALING_KEY = "$API_V1/tool-credentials/sealing-key"
    const val TOOL_CREDENTIAL = "$API_V1/tool-credentials/{toolType}"

    const val TOOLS = "$API_V1/tools"
    const val TOOL = "$API_V1/tools/{name}"
    const val TOOL_DRY_RUN = "$API_V1/tools/{name}/dry-run"

    // A connector is one thing the customer connects that yields many tools.
    // It has no table of its own: these routes group the CustomerTools rows.
    const val CONNECTORS = "$API_V1/connectors"
    const val CONNECTOR = "$API_V1/connectors/{id}"
    const val CONNECTOR_OPENAPI_PREVIEW = "$API_V1/connectors/openapi/preview"
    const val CONNECTOR_OPENAPI_IMPORT = "$API_V1/connectors/openapi/import"
    const val CONNECTOR_MCP_DISCOVER = "$API_V1/connectors/mcp/discover"
    const val CONNECTOR_MCP_CONNECT = "$API_V1/connectors/mcp/connect"

    const val REQUEST_AGENT_MAP = "$API_V1/request-agents"
    const val REQUEST_AGENT_MAP_ENTRY = "$API_V1/request-agents/{requestType}"

    const val GET_CUSTOMER_AGENTS = "$API_V1/agents"
    const val CREATE_AGENT = "$API_V1/agents"
    const val CREATE_GRAPH_AGENT = "$API_V1/agents/graph"
    const val GET_AGENT = "$API_V1/agents/{graphId}"
    const val AGENT_VALIDATION = "$API_V1/agents/{graphId}/validation"
    const val AGENT_SPEC_VALIDATE = "$API_V1/agents/validate"
    const val AGENT_SPEC_RENDER = "$API_V1/agents/spec"
    const val AGENT_DRAFT_CHECK = "$API_V1/agents/check"
    const val AGENT_SPEC_IMPORT = "$API_V1/agents/import"
    const val AGENT_SPEC_EXPORT = "$API_V1/agents/{graphId}/export"
    const val ITEM_VERSIONS = "$API_V1/versioning/{type}/{entityId}/versions"
    const val ITEM_VERSION = "$API_V1/versioning/{type}/{entityId}/versions/{version}"
    const val ITEM_DRAFT = "$API_V1/versioning/{type}/{entityId}/draft"
    const val ITEM_COMMIT = "$API_V1/versioning/{type}/{entityId}/commit"
    const val ITEM_RESTORE = "$API_V1/versioning/{type}/{entityId}/restore"
    const val UPDATE_AGENT = "$API_V1/agents/{graphId}"
    const val DELETE_AGENT = "$API_V1/agents/{graphId}"
    const val FORK_AGENT = "$API_V1/agents/{graphId}/fork"
    const val AGENT_PROVIDER_STATS = "$API_V1/agents/{graphId}/provider-stats"

    const val DEVELOPER_API_KEYS = "$API_V1/developer/api-keys"
    const val DEVELOPER_API_KEY = "$API_V1/developer/api-keys/{keyId}"

    const val ADMIN_VENDOR_ALLOWLIST = "$API_V1/admin/vendor-allowlist"
    const val ADMIN_VENDOR_ALLOWLIST_MODELS = "$API_V1/admin/vendor-allowlist/models"
    const val ADMIN_SYSTEM_API_KEYS = "$API_V1/admin/system-api-keys"
    const val ADMIN_SYSTEM_API_KEY_MODELS = "$API_V1/admin/system-api-keys/models"
    const val ADMIN_SYSTEM_API_KEY_BY_ID = "$API_V1/admin/system-api-keys/{keyId}"
    const val ADMIN_SYSTEM_API_KEY_VALIDATE = "$API_V1/admin/system-api-keys/{keyId}/validate"
    const val ADMIN_SYSTEM_API_KEY_ROTATE = "$API_V1/admin/system-api-keys/{keyId}/rotate"
    const val ADMIN_SYSTEM_API_KEY_RETIRE = "$API_V1/admin/system-api-keys/{keyId}/retire"
    const val ADMIN_SYSTEM_API_KEY_USAGE = "$API_V1/admin/system-api-keys/{keyId}/usage"
    const val ADMIN_MODEL_CATALOG_REFRESH = "$API_V1/admin/model-catalog/refresh"
    const val ADMIN_USAGE_RATE_CARD = "$API_V1/admin/usage-rate-card"
    const val ADMIN_AUDIT = "$API_V1/admin/audit"
    const val ADMIN_CUSTOMERS = "$API_V1/admin/customers"
    const val ADMIN_CUSTOMERS_LOOKUP = "$API_V1/admin/customers/lookup"
    const val ADMIN_CUSTOMERS_USAGE = "$API_V1/admin/customers/usage"
    const val ADMIN_CUSTOMERS_USAGE_CSV = "$API_V1/admin/customers/usage.csv"
    const val ADMIN_PAYGO_LIMITS = "$API_V1/admin/paygo-limits"

    // Cost and Usage settings pages — per-customer usage/cost summaries over
    // a date range. See repository/UsageRollupRepository.kt.
    const val USAGE_LLM = "$API_V1/usage/llm"
    const val USAGE_EMBEDDING = "$API_V1/usage/embedding"
    const val USAGE_VECTOR_DB = "$API_V1/usage/vector-db"
    const val USAGE_WEB_SEARCH = "$API_V1/usage/web-search"

    const val ADMIN_REQUEST_AGENT_MAP = "$API_V1/admin/request-agent-map"
    const val ADMIN_REQUEST_AGENT_MAP_ENTRY = "$API_V1/admin/request-agent-map/{requestType}"
    const val ADMIN_DEFAULT_GRAPH = "$API_V1/admin/default-graph"
    const val ADMIN_AGENT_VERSIONS = "$API_V1/admin/agents/{graphId}/versions"
    const val ADMIN_AGENT_VERSION = "$API_V1/admin/agents/{graphId}/versions/{version}"
    const val ADMIN_AGENT_DRAFT = "$API_V1/admin/agents/{graphId}/draft"
    const val ADMIN_AGENT_COMMIT = "$API_V1/admin/agents/{graphId}/commit"
    const val ADMIN_AGENT_RESTORE = "$API_V1/admin/agents/{graphId}/restore"
    const val ADMIN_HELPERS = "$API_V1/admin/helpers"
    const val ADMIN_HELPER = "$API_V1/admin/helpers/{helperId}"

    const val HELPERS = "$API_V1/helpers"
    const val HELPER = "$API_V1/helpers/{helperId}"
    const val AGENT_TEST_RUNS = "$API_V1/agents/{graphId}/test-runs"
    const val AGENT_TEST_RUN = "$API_V1/agents/{graphId}/test-runs/{runId}"
    const val ADMIN_MEMORIES_MIGRATE_HISTORY = "$API_V1/admin/memories/migrate-history"

    const val VOICE_SESSION = "$API_V1/voice/session"
    const val GET_VOICE_MODELS = "$API_V1/voice/models"
    const val VOICE_CLIENT_SECRET = "$API_V1/voice/client-secret"
    const val VOICE_CALL_ATTACH = "$API_V1/voice/calls/attach"
    const val VOICE_CALL_EVENTS = "$API_V1/voice/calls/events"
    const val VOICE_CALL_STATUS = "$API_V1/voice/calls/status"
    const val VOICE_CALL_DETACH = "$API_V1/voice/calls/detach"

    const val CREATE_ATTACHMENT = "$API_V1/attachments"
    const val GET_ATTACHMENT_URL = "$API_V1/attachments/url"

    const val DELETE_ACCOUNT = "$API_V1/account"
    const val DELETE_CREDENTIALS = "$API_V1/credentials"
    const val INDEXED_CHATS = "$API_V1/indexing/chats"

    const val GET_MEMORIES = "$API_V1/memories"
    const val MEMORY = "$API_V1/memories/{memoryId}"
    const val MOVE_MEMORY = "$API_V1/memories/{memoryId}/move"
    const val COPY_MEMORY = "$API_V1/memories/{memoryId}/copy"
    const val MEMORY_USAGE = "$API_V1/memories/{memoryId}/usage"
    const val MEMORY_INFERENCE = "$API_V1/memories/{memoryId}/inference/{runId}"
    const val GET_LEARNED_FACTS = "$API_V1/conversation/learned-facts"
}




fun Application.configureRouting(
    generationOrchestrator: GenerationOrchestrator,
    runsClient: com.genflowly.providers.RunsClient,
    customerProfileService: CustomerProfileService,
    customerCredentialsService: CustomerCredentialsService,
    instructionService: InstructionService,
    conversationService: ConversationService,
    conversationManagementService: ConversationManagementService,
    aiModelsService: AIModelsService,
    graphService: GraphService,
    attachmentService: AttachmentService,
    voiceSessionService: VoiceSessionService,
    developerApiKeyService: DeveloperApiKeyService,
    systemApiKeyService: com.genflowly.service.SystemApiKeyService,
    modelCatalogService: com.genflowly.service.ModelCatalogService,
    requestAgentMapAdminService: com.genflowly.service.RequestAgentMapAdminService,
    customerRequestAgentMapService: com.genflowly.service.CustomerRequestAgentMapService,
    memoryService: com.genflowly.service.MemoryService,
    instructionUsageService: com.genflowly.service.InstructionUsageService,
    exchangeSideEffects: com.genflowly.service.ExchangeSideEffects,
    unifiedSearchService: com.genflowly.service.UnifiedSearchService,
    vendorAllowlistService: com.genflowly.service.VendorAllowlistService,
    customerToolsService: com.genflowly.service.CustomerToolsService,
    connectorsService: com.genflowly.service.ConnectorsService,
    projectService: com.genflowly.service.ProjectService,
    usageSummaryService: com.genflowly.service.UsageSummaryService,
    usageRateCardRepository: com.genflowly.repository.UsageRateCardRepository,
    accountDeletionService: com.genflowly.service.AccountDeletionService,
    conversationIndexingService: com.genflowly.service.ConversationIndexingService,
    contentReportService: com.genflowly.service.ContentReportService,
    blockService: com.genflowly.service.BlockService,
    helperService: com.genflowly.service.HelperService,
    agentSpecService: com.genflowly.service.AgentSpecService,
    providerStatsService: com.genflowly.service.ProviderStatsService,
    appConfig: AppConfig,
    versioningService: com.genflowly.service.VersioningService,
    agentTestRuns: com.genflowly.repository.AgentTestRunRepository,
    activityDetails: com.genflowly.repository.ActivityDetailRepository,
    codingJobsClient: com.genflowly.providers.CodingJobsClient,
    codingPreferenceService: com.genflowly.service.CodingPreferenceService,
    codingAudit: com.genflowly.repository.CodingAuditRepository? = null,
    localMcpServers: com.genflowly.service.LocalMcpServerService? = null,
    adminGuard: com.genflowly.activity.admin.AdminGuard,
    cacheVersionService: com.genflowly.service.CacheVersionService,
    customerAccounts: com.genflowly.service.CustomerAccountAdminService? = null,
    paygoCaps: com.genflowly.service.PaygoCapService? = null,
    customerUsage: com.genflowly.service.CustomerUsageAdminService? = null,
    customerIndex: com.genflowly.service.CustomerIndexAdminService? = null,
    desktopReleases: com.genflowly.service.DesktopReleaseService? = null,
    buildSync: com.genflowly.service.BuildSyncService? = null,
    devices: com.genflowly.repository.CustomerDeviceRepository? = null,
    deviceKeys: com.genflowly.service.DeviceKeyDeliveryService? = null,
    vectorSync: com.genflowly.providers.EngineVectorsClient? = null,
    embeddingPath: com.genflowly.service.EmbeddingPath? = null,
    olderItems: com.genflowly.service.OlderItems,
    accountEmbeddingModel: com.genflowly.service.AccountEmbeddingModelService? = null,
    readableItems: com.genflowly.service.ReadableItems? = null,
    partService: com.genflowly.service.PartService? = null,
    enginePath: com.genflowly.service.EnginePathSwitch = com.genflowly.service.EnginePathSwitch.OFF,
    engineRelay: com.genflowly.service.EngineTurnRelay? = null,
    conversationReads: com.genflowly.config.ConversationReads = com.genflowly.config.ConversationReads(),
) {
    routing {
        markDeveloperKeyCalls()

        get(Routes.API_ROOT) {
            call.respondText("Hello World!")
        }

        registerHealthRoute(
            com.genflowly.providers.EngineServiceAuth.signs(appConfig.engineServiceKey?.value),
            indexSaves = appConfig.index?.let { com.genflowly.service.EmbeddingPath(it).byTheIndex },
        )

        // The generated OpenAPI spec, Swagger UI and the Scalar docs page: public when served,
        // and served only when API_DOCS_ENABLED=true (off by default on every stage).
        if (appConfig.serving.apiDocsEnabled) {
            route("/api.json") {
                openApi()
            }
            route("/swagger") {
                swaggerUI("/api.json")
            }
            val scalarDocsHtml = object {}.javaClass.getResource("/docs/index.html")!!.readText()
            get("/docs", { hidden = true }) {
                call.respondText(scalarDocsHtml, ContentType.Text.Html)
            }
        }

        // Request payloads carry user content (prompts, tool results): logged only when
        // LOG_CONTENT=true outside production (AppConfig.logContent).
        registerGenerateTextRoutes(
            generationOrchestrator, customerProfileService, exchangeSideEffects,
            logContent = appConfig.logContent, enginePath = enginePath, engineRelay = engineRelay,
        )
        registerGenerateTextStreamRoutes(
            generationOrchestrator, customerProfileService, exchangeSideEffects,
            logContent = appConfig.logContent, enginePath = enginePath, engineRelay = engineRelay,
            conversationTitles = conversationManagementService,
        )
        registerCancelGenerationRoute(generationOrchestrator, customerProfileService, engineRelay)
        registerRunRoutes(runsClient, customerProfileService, conversationService, engineRelay, generationOrchestrator.replySaves, exchangeSideEffects)
        registerDesktopRunnerRoutes(codingJobsClient, customerProfileService, codingAudit, codingPreferenceService, desktopReleases)
        desktopReleases?.let { registerDesktopReleaseRoutes(it) }
        buildSync?.let { registerBuildSyncRoutes(it, customerProfileService, desktopReleases, conversationReads) }
        registerBlobSyncRoutes(attachmentService, customerProfileService, Duration.ofSeconds(appConfig.syncBlobUrlSeconds), desktopReleases)
        devices?.let { registerDeviceRoutes(it, customerProfileService, desktopReleases, deviceKeys, com.genflowly.repository.DeviceLimits.of(appConfig), com.genflowly.activity.desktop.DeviceAccess.of(appConfig)) }
        if (vectorSync != null && accountEmbeddingModel != null && readableItems != null) {
            registerVectorSyncRoutes(vectorSync, accountEmbeddingModel, customerProfileService, readableItems, appConfig.syncVectorsMaxRows, requireNotNull(embeddingPath), desktopReleases)
        }
        codingAudit?.let { registerCodingJobRecordRoutes(it, customerProfileService) }
        registerCodingPreferenceRoutes(codingPreferenceService, customerProfileService)
        localMcpServers?.let { registerLocalMcpServerRoutes(it, customerProfileService) }
        registerStoreApiKeyRoutes(customerCredentialsService, customerProfileService)
        registerEmbeddingKeyRoutes(customerCredentialsService, customerProfileService)
        registerStoreVectorDBConfigRoutes(customerCredentialsService, customerProfileService)
        registerOnboardCustomerRoutes(customerProfileService, appConfig, com.genflowly.providers.Auth0UserInfoClient.forDomain(appConfig.auth0Domain), conversationReads)
        registerGetTextGenerationModelsRoutes(aiModelsService, customerProfileService, vendorAllowlistService)
        registerSaveAIConfigPreferencesRoutes(customerProfileService, customerCredentialsService)
        registerGetConversationRoutes(customerProfileService, conversationService, conversationReads)
        registerGetConversationMetaRoutes(customerProfileService, conversationService)
        registerGetActivityDetailRoutes(customerProfileService, conversationService, activityDetails)
        registerCreateInstructionRoutes(instructionService, customerProfileService, versioningService)
        registerCreateInstructionShareRoutes(instructionService, customerProfileService)
        registerCreateConversationShareRoutes(customerProfileService, conversationManagementService)
        registerGetConversationSharedUsersRoutes(customerProfileService, conversationManagementService)
        registerDeleteInstructionRoutes(instructionService, customerProfileService)
        registerGetCustomerInstructionListRoutes(instructionService, customerProfileService, conversationReads)
        registerSearchInstructionsRoutes(instructionService, customerProfileService, conversationReads)
        registerGetRecentInstructionsRoutes(instructionService, customerProfileService, conversationReads)
        registerGetInstructionVersionRoutes(instructionService, customerProfileService)
        registerGetInstructionSharedUsersRoutes(instructionService, customerProfileService)
        registerGetInstructionUsageRoutes(instructionUsageService, customerProfileService)
        partService?.let { registerPartRoutes(it, versioningService, instructionService, customerProfileService, conversationReads) }
        registerCreateConversationTitleRoutes(
            conversationManagementService, customerProfileService,
            logContent = appConfig.logContent
        )
        registerGetAIUsageActivityRoutes(conversationService, customerProfileService)
        registerGetCustomerConversationsPaginatedRoutes(customerProfileService, conversationManagementService)
        registerDeleteConversationRoutes(customerProfileService, conversationManagementService)
        registerPinConversationRoutes(customerProfileService, conversationManagementService)
        registerMarkConversationReadRoutes(customerProfileService, conversationService)
        registerUnpinConversationRoutes(customerProfileService, conversationManagementService)
        registerForkConversationRoutes(customerProfileService, conversationManagementService)
        registerGetPinnedConversationsRoutes(customerProfileService, conversationManagementService)
        registerAssignConversationProjectRoutes(customerProfileService, conversationManagementService)
        registerProjectRoutes(projectService, customerProfileService, conversationManagementService)
        registerSearchRoutes(customerProfileService, unifiedSearchService)
        registerGetCustomerAgentsRoutes(graphService, customerProfileService, conversationReads)
        registerCreateAgentRoutes(graphService, customerProfileService)
        registerCreateGraphAgentRoutes(graphService, customerProfileService)
        registerGetAgentRoutes(graphService, customerProfileService)
        registerAgentSpecRoutes(agentSpecService, customerProfileService, conversationReads)
        registerProviderStatsRoutes(providerStatsService, customerProfileService)
        registerUpdateAgentRoutes(graphService, customerProfileService, adminGuard)
        registerVersioningRoutes(versioningService, customerProfileService)
        registerAgentTestRunRoutes(agentTestRuns, customerProfileService)
        registerForkAgentRoutes(graphService, customerProfileService)
        registerCustomerRequestAgentRoutes(customerRequestAgentMapService, customerProfileService)
        registerDeleteAgentRoutes(graphService, customerProfileService)
        registerToolCredentialsRoutes(customerCredentialsService, customerProfileService)
        registerCustomerToolsRoutes(customerToolsService, customerProfileService)
        registerConnectorsRoutes(connectorsService, customerProfileService)
        registerUsageRoutes(usageSummaryService, customerProfileService)

        registerCustomerProfileSettingsRoutes(customerProfileService)
        registerSearchRoutes(customerProfileService, blockService)
        registerModerationRoutes(contentReportService, blockService, customerProfileService)
        registerGetProfileRoutes(customerProfileService)
        registerAttachmentRoutes(attachmentService, customerProfileService)
        registerMemoryRoutes(memoryService, customerProfileService, conversationService, conversationReads)
        registerAccountRoutes(accountDeletionService, customerCredentialsService, customerProfileService)
        registerIndexingRoutes(conversationIndexingService, customerProfileService, olderItems)
        registerDeveloperApiKeysRoutes(developerApiKeyService, customerProfileService)
        registerSystemVendorApiKeysRoutes(systemApiKeyService, aiModelsService, modelCatalogService, adminGuard, cacheVersionService)
        registerRequestAgentMapRoutes(requestAgentMapAdminService, adminGuard, cacheVersionService)
        registerVendorAllowlistRoutes(vendorAllowlistService, aiModelsService, modelCatalogService, adminGuard, cacheVersionService)
        registerUsageRateCardRoutes(usageRateCardRepository, adminGuard, cacheVersionService)
        registerContentReportsAdminRoutes(contentReportService, adminGuard, cacheVersionService)
        registerDefaultGraphRoutes(graphService, adminGuard)
        registerSystemAgentVersionRoutes(versioningService, adminGuard)
        registerSystemHelperRoutes(helperService, adminGuard)
        registerHelperRoutes(helperService, customerProfileService)
        registerMemoryAdminRoutes(memoryService, adminGuard)
        adminGuard.audit?.let { registerAdminAuditRoutes(it, adminGuard) }
        customerAccounts?.let { registerCustomerAccountRoutes(it, adminGuard) }
        customerUsage?.let { registerCustomerUsageRoutes(it, adminGuard) }
        customerIndex?.let { registerCustomerIndexRoutes(it, adminGuard) }
        paygoCaps?.let { registerPaygoLimitsRoutes(it, adminGuard) }
        registerVoiceSessionRoutes(customerProfileService, voiceSessionService)
        registerGetVoiceModelsRoutes(aiModelsService, customerProfileService)
        registerVoiceClientSecretRoutes(customerProfileService, voiceSessionService)
        registerVoiceCallControlRoutes(customerProfileService, voiceSessionService)
    }
}

/**
 * Liveness probe. A proxy that signs its engine calls says so in
 * X-Engine-Calls-Signed: the deploy workflows keep the engine in report mode
 * until the live proxy does (UA-679). One whose stage has its index says in
 * X-Index-Saves whether that embeds what is saved, by which the deploys order
 * the switch of the engine's search.
 */
fun Route.registerHealthRoute(signsEngineCalls: Boolean, indexSaves: Boolean? = null) {
    get("/health") {
        if (signsEngineCalls) {
            call.response.header(com.genflowly.providers.EngineServiceAuth.SIGNS_HEADER, com.genflowly.providers.EngineServiceAuth.SIGNS_VERSION)
        }
        indexSaves?.let { call.response.header("X-Index-Saves", if (it) "on" else "off") }
        call.respondText("""{"status":"healthy"}""", ContentType.Application.Json)
    }
}
