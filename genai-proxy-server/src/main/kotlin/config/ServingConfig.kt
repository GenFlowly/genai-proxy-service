package com.genflowly.config

import kotlin.time.Duration.Companion.milliseconds

/**
 * How the API answers callers: the browser origins CORS lets through, the
 * docs pages, request size and rate limits, and whether user content may be logged. Read once at
 * startup into [AppConfig.serving]; [fromEnv] holds every variable and its default.
 */
data class ServingConfig(
    /**
     * CORS_ALLOWED_ORIGINS: the browser origins ("scheme://host[:port]", lowercase, no trailing
     * slash) that may call the API; ADMIN_PANEL_ORIGINS are allowed too. A call from any other
     * origin is refused. Empty: only callers that send no Origin (the apps, servers) and pages of
     * the API's own origin.
     */
    val corsAllowedOrigins: Set<String> = emptySet(),
    /** API_DOCS_ENABLED: whether /docs, /swagger and /api.json are served: only when set to "true", on any stage. */
    val apiDocsEnabled: Boolean = false,
    /** REQUEST_BODY_LIMIT_BYTES: the largest request body any route reads; a larger one is 413. */
    val requestBodyLimitBytes: Long = DEFAULT_REQUEST_BODY_LIMIT_BYTES,
    /** SYNC_VECTORS_BODY_LIMIT_BYTES: the largest body of a Mac's vector push, whose rows carry whole embeddings. */
    val syncVectorsBodyLimitBytes: Long = DEFAULT_SYNC_VECTORS_BODY_LIMIT_BYTES,
    /** RATE_LIMIT_PER_IP_PER_MINUTE: requests a minute one client IP (an IPv6 /64) may make; 0 turns the limit off. */
    val rateLimitPerIpPerMinute: Int = DEFAULT_RATE_LIMIT_PER_IP_PER_MINUTE,
    /**
     * REQUEST_BODY_BUDGET_BYTES: the request body bytes all calls in flight on this instance may
     * hold together; a call that would pass it is 503 SERVER_BUSY with Retry-After (RequestBodyLimits).
     */
    val requestBodyBudgetBytes: Long = DEFAULT_REQUEST_BODY_BUDGET_BYTES,
    /** REQUEST_BODY_CLIENT_BUDGET_BYTES: the share of that budget one client (account, else IP) may hold. */
    val requestBodyClientBudgetBytes: Long = DEFAULT_REQUEST_BODY_CLIENT_BUDGET_BYTES,
    /** REQUEST_BODY_IDLE_TIMEOUT_SECONDS: a body that sends no byte for this long is 408. */
    val requestBodyIdleTimeoutSeconds: Long = DEFAULT_REQUEST_BODY_IDLE_TIMEOUT_SECONDS,
    /** REQUEST_BODY_READ_TIMEOUT_SECONDS: a body not all there after this long is 408. */
    val requestBodyReadTimeoutSeconds: Long = DEFAULT_REQUEST_BODY_READ_TIMEOUT_SECONDS,
    /** What conversations may take of this instance, and how large one may grow; each field names its variable. */
    val conversations: ConversationLimits = ConversationLimits(),
    /** What item lists, the public items in them and the text caches may take: [ItemLimits] names their variables. */
    val items: ItemLimits = ItemLimits(),
    /** WEBSOCKET_MAX_FRAME_BYTES: the largest WebSocket frame a client may send (the voice relay). */
    val webSocketMaxFrameBytes: Long = DEFAULT_WEBSOCKET_MAX_FRAME_BYTES,
    /**
     * LOG_CONTENT: "true" logs request payloads and conversation text, outside production only.
     * Off unless set, and refused when APP_ENV is production ([contentLoggingAllowed]).
     */
    val logContent: Boolean = false,
) {
    companion object {
        const val DEFAULT_REQUEST_BODY_LIMIT_BYTES = 8L * 1024 * 1024
        const val DEFAULT_SYNC_VECTORS_BODY_LIMIT_BYTES = 16L * 1024 * 1024
        const val DEFAULT_RATE_LIMIT_PER_IP_PER_MINUTE = 1200
        const val DEFAULT_REQUEST_BODY_BUDGET_BYTES = 64L * 1024 * 1024
        const val DEFAULT_REQUEST_BODY_CLIENT_BUDGET_BYTES = 16L * 1024 * 1024
        const val DEFAULT_REQUEST_BODY_IDLE_TIMEOUT_SECONDS = 15L
        const val DEFAULT_REQUEST_BODY_READ_TIMEOUT_SECONDS = 120L
        const val DEFAULT_WEBSOCKET_MAX_FRAME_BYTES = 256L * 1024

        /** Whether user content may be logged: asked for with LOG_CONTENT=true, and never in production. */
        fun contentLoggingAllowed(environment: String, logContentEnv: String?): Boolean =
            environment != PRODUCTION && logContentEnv?.trim().equals("true", ignoreCase = true)

        /** [contentLoggingAllowed] for this process's APP_ENV and LOG_CONTENT, for the services Koin builds. */
        val contentLoggingFromEnv: Boolean by lazy {
            contentLoggingAllowed(environmentOf(System.getenv("APP_ENV")), System.getenv("LOG_CONTENT"))
        }

        /** APP_ENV as AppConfig reads it: lowercase, "development" when unset. */
        fun environmentOf(raw: String?): String = raw?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: "development"

        fun fromEnv(environment: String, env: (String) -> String? = System::getenv): ServingConfig {
            fun list(name: String): Set<String> =
                env(name)?.split(",")?.map { it.trim().lowercase() }?.filter { it.isNotEmpty() }?.toSet().orEmpty()
            fun positiveLong(name: String): Long? = env(name)?.trim()?.toLongOrNull()?.takeIf { it > 0 }
            return ServingConfig(
                corsAllowedOrigins = list("CORS_ALLOWED_ORIGINS").map { it.trimEnd('/') }.toSet(),
                apiDocsEnabled = env("API_DOCS_ENABLED")?.trim().equals("true", ignoreCase = true),
                requestBodyLimitBytes = positiveLong("REQUEST_BODY_LIMIT_BYTES") ?: DEFAULT_REQUEST_BODY_LIMIT_BYTES,
                syncVectorsBodyLimitBytes = positiveLong("SYNC_VECTORS_BODY_LIMIT_BYTES") ?: DEFAULT_SYNC_VECTORS_BODY_LIMIT_BYTES,
                rateLimitPerIpPerMinute = env("RATE_LIMIT_PER_IP_PER_MINUTE")?.trim()?.toIntOrNull()?.takeIf { it >= 0 }
                    ?: DEFAULT_RATE_LIMIT_PER_IP_PER_MINUTE,
                requestBodyBudgetBytes = positiveLong("REQUEST_BODY_BUDGET_BYTES") ?: DEFAULT_REQUEST_BODY_BUDGET_BYTES,
                requestBodyClientBudgetBytes = positiveLong("REQUEST_BODY_CLIENT_BUDGET_BYTES") ?: DEFAULT_REQUEST_BODY_CLIENT_BUDGET_BYTES,
                requestBodyIdleTimeoutSeconds = positiveLong("REQUEST_BODY_IDLE_TIMEOUT_SECONDS") ?: DEFAULT_REQUEST_BODY_IDLE_TIMEOUT_SECONDS,
                requestBodyReadTimeoutSeconds = positiveLong("REQUEST_BODY_READ_TIMEOUT_SECONDS") ?: DEFAULT_REQUEST_BODY_READ_TIMEOUT_SECONDS,
                conversations = ConversationLimits().let { default ->
                    default.copy(
                        readHeapBytes = positiveLong("CONVERSATION_READ_HEAP_BYTES") ?: default.readHeapBytes,
                        budgetBytes = positiveLong("CONVERSATION_READ_BUDGET_BYTES") ?: default.budgetBytes,
                        clientBudgetBytes = positiveLong("CONVERSATION_READ_CLIENT_BUDGET_BYTES") ?: default.clientBudgetBytes,
                        threadBudgetBytes = positiveLong("CONVERSATION_THREAD_BUDGET_BYTES") ?: default.threadBudgetBytes,
                        pullPageHeapBytes = positiveLong("SYNC_PULL_PAGE_HEAP_BYTES") ?: default.pullPageHeapBytes,
                        wait = positiveLong("CONVERSATION_READ_WAIT_MS")?.milliseconds ?: default.wait,
                        messages = positiveLong("CONVERSATION_MAX_MESSAGES")?.coerceAtMost(Int.MAX_VALUE.toLong())?.toInt() ?: default.messages,
                        pullPageReadBytes = positiveLong("SYNC_PULL_PAGE_READ_BYTES") ?: default.pullPageReadBytes,
                        forkBytesPerHour = positiveLong("CONVERSATION_FORK_BYTES_PER_HOUR") ?: default.forkBytesPerHour,
                    )
                },
                items = ItemLimits().let { default ->
                    default.copy(
                        publicHeapBytes = positiveLong("PUBLIC_ITEMS_HEAP_BYTES") ?: default.publicHeapBytes,
                        publicItems = positiveLong("PUBLIC_ITEMS_MAX")?.coerceAtMost(Int.MAX_VALUE.toLong())?.toInt() ?: default.publicItems,
                        textCacheBytes = positiveLong("TEXT_CACHE_BYTES") ?: default.textCacheBytes,
                    )
                },
                webSocketMaxFrameBytes = positiveLong("WEBSOCKET_MAX_FRAME_BYTES") ?: DEFAULT_WEBSOCKET_MAX_FRAME_BYTES,
                logContent = contentLoggingAllowed(environment, env("LOG_CONTENT")),
            )
        }

        private const val PRODUCTION = "production"
    }
}
