package com.genflowly.config

import io.ktor.http.HttpHeaders
import io.ktor.server.application.Application
import io.ktor.server.application.install
import io.ktor.server.plugins.callid.CallId
import java.util.UUID

private val ACCEPTED_REQUEST_ID = Regex("[A-Za-z0-9._-]{1,64}")

/**
 * X-Request-Id on every request and every response, errors included: the
 * caller's own id when it is a short token, else a new 16-hex id. It keys
 * the request's log lines (MDC request_id), its audit row and the admin
 * panel's error toast. An id that is too long or carries other characters
 * is replaced, so a caller can't put line breaks or kilobytes into logs and
 * keys.
 */
fun Application.configureRequestIds() {
    install(CallId) {
        retrieveFromHeader(HttpHeaders.XRequestId)
        generate { UUID.randomUUID().toString().replace("-", "").take(16) }
        verify { ACCEPTED_REQUEST_ID.matches(it) }
        replyToHeader(HttpHeaders.XRequestId)
    }
}
