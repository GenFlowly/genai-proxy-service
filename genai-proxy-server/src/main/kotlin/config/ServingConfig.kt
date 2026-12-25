package com.genflowly.config

/**
 * How the API answers callers: the browser origins and request headers CORS lets through. Read
 * once at startup into [AppConfig.serving]; [fromEnv] holds every variable and its default.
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
) {
    companion object {
        fun fromEnv(env: (String) -> String? = System::getenv): ServingConfig {
            fun list(name: String): Set<String> =
                env(name)?.split(",")?.map { it.trim().lowercase() }?.filter { it.isNotEmpty() }?.toSet().orEmpty()
            return ServingConfig(
                corsAllowedOrigins = list("CORS_ALLOWED_ORIGINS").map { it.trimEnd('/') }.toSet(),
                corsExtraHeaders = list("CORS_ALLOWED_HEADERS_EXTRA"),
            )
        }
    }
}
