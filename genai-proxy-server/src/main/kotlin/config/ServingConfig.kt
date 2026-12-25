package com.genflowly.config

/**
 * How the API answers callers: the browser origins and request headers CORS lets through, the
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
    /** CORS_ALLOWED_HEADERS_EXTRA: request headers a preflight may name besides the clients' own (Cors.kt). */
    val corsExtraHeaders: Set<String> = emptySet(),
    /** API_DOCS_ENABLED: whether /docs, /swagger and /api.json are served. Off in production unless set to "true". */
    val apiDocsEnabled: Boolean = false,
    /** REQUEST_BODY_LIMIT_BYTES: the largest request body any route reads; a larger one is 413. */
    val requestBodyLimitBytes: Long = DEFAULT_REQUEST_BODY_LIMIT_BYTES,
    /** SYNC_VECTORS_BODY_LIMIT_BYTES: the largest body of a Mac's vector push, whose rows carry whole embeddings. */
    val syncVectorsBodyLimitBytes: Long = DEFAULT_SYNC_VECTORS_BODY_LIMIT_BYTES,
    /** RATE_LIMIT_PER_IP_PER_MINUTE: requests a minute one client IP may make; 0 turns the limit off. */
    val rateLimitPerIpPerMinute: Int = DEFAULT_RATE_LIMIT_PER_IP_PER_MINUTE,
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
            val production = environment == PRODUCTION
            fun list(name: String): Set<String> =
                env(name)?.split(",")?.map { it.trim().lowercase() }?.filter { it.isNotEmpty() }?.toSet().orEmpty()
            fun flag(name: String): Boolean? = when (env(name)?.trim()?.lowercase()) {
                "true" -> true
                "false" -> false
                else -> null
            }
            fun positiveLong(name: String): Long? = env(name)?.trim()?.toLongOrNull()?.takeIf { it > 0 }
            return ServingConfig(
                corsAllowedOrigins = list("CORS_ALLOWED_ORIGINS").map { it.trimEnd('/') }.toSet(),
                corsExtraHeaders = list("CORS_ALLOWED_HEADERS_EXTRA"),
                apiDocsEnabled = flag("API_DOCS_ENABLED") ?: !production,
                requestBodyLimitBytes = positiveLong("REQUEST_BODY_LIMIT_BYTES") ?: DEFAULT_REQUEST_BODY_LIMIT_BYTES,
                syncVectorsBodyLimitBytes = positiveLong("SYNC_VECTORS_BODY_LIMIT_BYTES") ?: DEFAULT_SYNC_VECTORS_BODY_LIMIT_BYTES,
                rateLimitPerIpPerMinute = env("RATE_LIMIT_PER_IP_PER_MINUTE")?.trim()?.toIntOrNull()?.takeIf { it >= 0 }
                    ?: DEFAULT_RATE_LIMIT_PER_IP_PER_MINUTE,
                logContent = contentLoggingAllowed(environment, env("LOG_CONTENT")),
            )
        }

        private const val PRODUCTION = "production"
    }
}
