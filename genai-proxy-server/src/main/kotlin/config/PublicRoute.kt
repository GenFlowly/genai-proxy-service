package com.genflowly.config

/**
 * Marks a route registration that answers callers without a credential (no
 * `authenticate`, or `authenticate(..., optional = true)`). [reason] says why
 * anyone may call it and what an anonymous caller gets. The semgrep rules
 * ktor-route-outside-authenticate and ktor-optional-auth-undocumented
 * (.semgrep/kotlin/ktor-auth.yaml) accept such a route only under this
 * annotation, and each one is listed in genai-proxy-server/AGENTS.md.
 */
@Target(AnnotationTarget.FUNCTION)
@Retention(AnnotationRetention.SOURCE)
annotation class PublicRoute(val reason: String)
