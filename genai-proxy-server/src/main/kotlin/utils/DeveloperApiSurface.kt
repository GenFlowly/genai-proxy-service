package com.genflowly.utils

import com.genflowly.models.ApiKeyPrincipal
import io.ktor.http.HttpHeaders
import io.ktor.server.auth.principal
import io.ktor.server.application.ApplicationCall
import io.ktor.server.request.httpMethod
import io.ktor.server.request.path
import io.ktor.server.routing.PathSegmentConstantRouteSelector
import io.ktor.server.routing.PathSegmentParameterRouteSelector
import io.ktor.server.routing.RoutingCall
import io.ktor.server.routing.RoutingNode
import io.ktor.server.routing.RoutingPipelineCall

/**
 * The routes a developer API key may call, as "METHOD /path template": the API's data plane,
 * which the API introduction documents (generation and its runs, conversations, projects,
 * instructions, parts, agents and their versions, helpers, search, attachments, models, voice).
 * Every other route takes a signed-in session only: storing credentials, tools and connectors,
 * account settings and preferences, sharing, the Mac app's routes, coding records, admin.
 * The "apiKey" provider refuses a key on a route not listed here, whatever the route declares,
 * and DeveloperApiSurfaceTest holds the route table's declarations to this list.
 */
val DEVELOPER_API_ROUTES: Set<String> = setOf(
    "DELETE /api/v1/agents/{graphId}",
    "DELETE /api/v1/agents/{graphId}/test-runs",
    "DELETE /api/v1/agents/{graphId}/test-runs/{runId}",
    "DELETE /api/v1/conversation/{conversationId}",
    "DELETE /api/v1/helpers/{helperId}",
    "DELETE /api/v1/instruction/{instructionId}",
    "DELETE /api/v1/parts/{partId}",
    "DELETE /api/v1/project",
    "DELETE /api/v1/versioning/{type}/{entityId}/draft",
    "GET /api/v1/agents",
    "GET /api/v1/agents/{graphId}",
    "GET /api/v1/agents/{graphId}/export",
    "GET /api/v1/agents/{graphId}/provider-stats",
    "GET /api/v1/agents/{graphId}/test-runs",
    "GET /api/v1/agents/{graphId}/test-runs/{runId}",
    "GET /api/v1/agents/{graphId}/validation",
    "GET /api/v1/attachments/url",
    "GET /api/v1/chat",
    "GET /api/v1/chat/meta",
    "GET /api/v1/conversation/{conversationId}/messages/{messageId}/activity-detail",
    "GET /api/v1/conversations",
    "GET /api/v1/conversations/pinned",
    "GET /api/v1/helpers",
    "GET /api/v1/helpers/{helperId}",
    "GET /api/v1/instruction/version",
    "GET /api/v1/instructions",
    "GET /api/v1/instructions/recent",
    "GET /api/v1/instructions/search",
    "GET /api/v1/instructions/templates",
    "GET /api/v1/message/usage",
    "GET /api/v1/models",
    "GET /api/v1/parts",
    "GET /api/v1/parts/search",
    "GET /api/v1/parts/{partId}",
    "GET /api/v1/parts/{partId}/followers",
    "GET /api/v1/parts/{partId}/version",
    "GET /api/v1/projects",
    "GET /api/v1/projects/conversations",
    "GET /api/v1/providers",
    "GET /api/v1/runs/{runId}/stream",
    "GET /api/v1/search",
    "GET /api/v1/versioning/{type}/{entityId}/draft",
    "GET /api/v1/versioning/{type}/{entityId}/versions",
    "GET /api/v1/versioning/{type}/{entityId}/versions/{version}",
    "GET /api/v1/voice/session",
    "POST /api/v1/agents",
    "POST /api/v1/agents/check",
    "POST /api/v1/agents/graph",
    "POST /api/v1/agents/import",
    "POST /api/v1/agents/spec",
    "POST /api/v1/agents/validate",
    "POST /api/v1/agents/{graphId}/fork",
    "POST /api/v1/attachments",
    "POST /api/v1/conversation/assign-project",
    "POST /api/v1/conversation/fork",
    "POST /api/v1/conversation/pin",
    "POST /api/v1/conversation/read",
    "POST /api/v1/conversation/title",
    "POST /api/v1/conversation/unassign-project",
    "POST /api/v1/conversation/unpin",
    "POST /api/v1/generate-text",
    "POST /api/v1/generate-text-stream",
    "POST /api/v1/generations/cancel",
    "POST /api/v1/helpers",
    "POST /api/v1/instruction",
    "POST /api/v1/instruction/draft",
    "POST /api/v1/models",
    "POST /api/v1/part",
    "POST /api/v1/part/draft",
    "POST /api/v1/project",
    "POST /api/v1/project/rename",
    "POST /api/v1/runs/{runId}/resume",
    "POST /api/v1/versioning/{type}/{entityId}/commit",
    "POST /api/v1/versioning/{type}/{entityId}/restore",
    "POST /api/v1/voice/calls/attach",
    "POST /api/v1/voice/calls/detach",
    "POST /api/v1/voice/calls/events",
    "POST /api/v1/voice/calls/status",
    "POST /api/v1/voice/client-secret",
    "POST /api/v1/voice/models",
    "PUT /api/v1/agents/{graphId}",
    "PUT /api/v1/helpers/{helperId}",
    "PUT /api/v1/versioning/{type}/{entityId}/draft",
)

/** The data types a developer API key's search may return: conversations, never notes, memories or emails. */
val DEVELOPER_SEARCH_TYPES: Set<String> = setOf("conversation")

/** Whether a developer API key, not a signed-in session, authenticated this call. */
fun ApplicationCall.isDeveloperApiKey(): Boolean = principal<ApiKeyPrincipal>() != null

/** Whether this call's route is one a developer API key may call ([DEVELOPER_API_ROUTES]). */
fun ApplicationCall.developerApiRouteAllowed(): Boolean =
    "${request.httpMethod.value} ${routeTemplateOf(this)}" in DEVELOPER_API_ROUTES

/** The path the request matched, with its parameters as `{name}`, e.g. /api/v1/agents/{graphId}. */
fun routeTemplateOf(call: ApplicationCall): String {
    val node = (call as? RoutingPipelineCall)?.route ?: (call as? RoutingCall)?.route ?: return call.request.path()
    val segments = generateSequence<RoutingNode>(node) { it.parent }
        .mapNotNull { route ->
            when (val selector = route.selector) {
                is PathSegmentConstantRouteSelector -> selector.value
                is PathSegmentParameterRouteSelector -> "{${selector.name}}"
                else -> null
            }
        }
        .toList()
        .asReversed()
    return "/" + segments.joinToString("/")
}

/**
 * The Mac a chat turn's coding steps may run on: the runner id in the Mac app's user agent, never
 * for a developer API key, which must not queue work on someone's Mac.
 */
fun ApplicationCall.turnRunnerId(): String? =
    if (isDeveloperApiKey()) null else desktopRunnerId(request.headers[HttpHeaders.UserAgent])
