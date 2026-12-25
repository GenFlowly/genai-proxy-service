package com.genflowly.utils

/**
 * Masks identifiers in log lines that survive in production (WARN/ERROR).
 * Auth0 subs are pseudonymous user ids: only the IdP prefix plus two
 * characters are shown, unless APP_ENV names a non-production stage
 * explicitly, so a deploy that lost its APP_ENV masks too. Reads APP_ENV
 * directly so leaf code — repositories, activities — can use it without
 * threading config through constructors. See development.md, "Logging policy".
 */
object LogSanitize {
    private val showsFullSubs: Boolean = showsFullSubs(System.getenv("APP_ENV"))

    /** Whether subs go out whole: only when [appEnv] is set to a stage other than production. */
    internal fun showsFullSubs(appEnv: String?): Boolean =
        appEnv?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }?.let { it != "production" } ?: false

    fun sub(sub: String?): String {
        if (sub == null) return "null"
        if (showsFullSubs) return sub
        val sep = sub.indexOf('|')
        return (if (sep >= 0) sub.take(sep + 3) else sub.take(3)) + "…"
    }
}
