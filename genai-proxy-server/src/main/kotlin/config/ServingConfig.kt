package com.genflowly.config

/**
 * How the API answers callers: the browser origins and request headers CORS lets through, and
 * the docs pages. Read once at startup into [AppConfig.serving]; [fromEnv] holds every variable
 * and its default.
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
) {
    companion object {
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
            return ServingConfig(
                corsAllowedOrigins = list("CORS_ALLOWED_ORIGINS").map { it.trimEnd('/') }.toSet(),
                corsExtraHeaders = list("CORS_ALLOWED_HEADERS_EXTRA"),
                apiDocsEnabled = flag("API_DOCS_ENABLED") ?: !production,
            )
        }

        private const val PRODUCTION = "production"
    }
}
