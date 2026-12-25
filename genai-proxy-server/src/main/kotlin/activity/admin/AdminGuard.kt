package com.genflowly.activity.admin

import com.genflowly.config.AppConfig
import com.genflowly.config.allowsAdminOrigin
import com.genflowly.config.isAdminPath
import com.genflowly.messages.AdminMessage
import com.genflowly.messages.ConflictException
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.KeyMessage
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.errorResponse
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.ErrorResponse
import com.genflowly.observability.Metrics
import com.genflowly.service.AdminAuditService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DEVELOPER_API_KEY_EXPIRED
import com.genflowly.utils.LogSanitize
import com.genflowly.utils.redactedForLog
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.auth.HttpAuthHeader
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.call
import io.ktor.server.application.Hook
import io.ktor.server.application.createRouteScopedPlugin
import io.ktor.server.application.hooks.ResponseSent
import io.ktor.server.auth.AuthenticationChecked
import io.ktor.server.auth.UnauthorizedResponse
import io.ktor.server.auth.authenticate
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.auth.principal
import io.ktor.server.plugins.BadRequestException
import io.ktor.server.plugins.ContentTransformationException
import io.ktor.server.plugins.callid.callId
import io.ktor.server.request.ApplicationReceivePipeline
import io.ktor.server.request.header
import io.ktor.server.request.httpMethod
import io.ktor.server.request.path
import io.ktor.server.response.ApplicationSendPipeline
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.routing.PathSegmentConstantRouteSelector
import io.ktor.server.routing.PathSegmentParameterRouteSelector
import io.ktor.server.routing.Route
import io.ktor.server.routing.RouteSelector
import io.ktor.server.routing.RouteSelectorEvaluation
import io.ktor.server.routing.RoutingCall
import io.ktor.server.routing.RoutingNode
import io.ktor.server.routing.RoutingPipelineCall
import io.ktor.server.routing.RoutingResolveContext
import io.ktor.util.AttributeKey
import io.ktor.utils.io.ByteReadChannel
import io.ktor.utils.io.toByteArray
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.SerializationException
import org.slf4j.Logger
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("AdminGuard")

/** What [AdminGuard] decided about one admin request. */
sealed interface AdminDecision {
    data class Allow(val adminCustomerId: String) : AdminDecision
    data class Deny(
        val status: HttpStatusCode,
        val message: ServerMessage,
        /** Metric status and log word: why the request was refused. */
        val reason: String,
        val retryAfterSeconds: Long? = null,
    ) : AdminDecision
}

/**
 * Who may call /api/v1/admin. Checked in order, before the route reads the
 * request body: an Origin header from a site outside ADMIN_PANEL_ORIGINS
 * (403), the Auth0 JWT (401 without one), its azp must be an admin-panel
 * client in AUTH0_ADMIN_PANEL_CLIENT_IDS (403), the admin-panel profile of
 * that login, from [CustomerProfileService.resolveIdentity] and its cache
 * (403 when absent), the admin allowlist (403), then the per-admin limit
 * (429 with Retry-After). Empty config refuses everyone.
 */
class AdminGuard(
    private val customerProfileService: CustomerProfileService,
    private val appConfig: AppConfig,
    private val rateLimiter: AdminRateLimiter = AdminRateLimiter(),
    /** Where every admin mutation the guard let through is recorded, after its response. */
    val audit: AdminAuditService? = null,
) {
    suspend fun decide(call: ApplicationCall): AdminDecision {
        val origin = call.request.header(HttpHeaders.Origin)
        if (origin != null && !allowsAdminOrigin(origin, appConfig.adminPanelOrigins)) {
            return deny(HttpStatusCode.Forbidden, AdminMessage.ADMIN_ORIGIN_NOT_ALLOWED, "origin")
        }
        val jwt = call.principal<JWTPrincipal>()
        val sub = jwt?.payload?.getClaim("sub")?.asString()
            ?: return deny(HttpStatusCode.Unauthorized, GeneralMessage.NOT_SIGNED_IN, "unauthenticated")
        val azp = jwt.payload.getClaim("azp").asString()
        if (appConfig.clientAppForAzp(azp) != AppConfig.CLIENT_ADMIN_PANEL) {
            return deny(HttpStatusCode.Forbidden, AdminMessage.ADMIN_CLIENT_NOT_ALLOWED, "wrong_client")
        }
        val identity = customerProfileService.resolveIdentity(sub, azp)
            ?: return deny(HttpStatusCode.Forbidden, GeneralMessage.CUSTOMER_PROFILE_NOT_FOUND, "no_profile")
        if (!identity.isAdmin) {
            logger.warn("Admin route {} refused for non-admin {}", call.request.path(), LogSanitize.sub(sub))
            return deny(HttpStatusCode.Forbidden, GeneralMessage.ADMIN_ACCESS_REQUIRED, "not_admin")
        }
        val waitSeconds = rateLimiter.tryAcquire(identity.customerId)
        if (waitSeconds > 0) {
            return AdminDecision.Deny(
                HttpStatusCode.TooManyRequests, AdminMessage.ADMIN_RATE_LIMITED, "rate_limited", waitSeconds
            )
        }
        return AdminDecision.Allow(identity.customerId)
    }

    private fun deny(status: HttpStatusCode, message: ServerMessage, reason: String) =
        AdminDecision.Deny(status, message, reason)
}

/** Installs an [AdminGuard] on a route: [guard] must be set. */
class AdminGuardConfig {
    var guard: AdminGuard? = null
}

private val ADMIN_CUSTOMER_ID = AttributeKey<String>("AdminCustomerId")
private val AUDIT_BODY_SHA256 = AttributeKey<String>("AdminAuditBodySha256")
private val AUDIT_OUTCOME = AttributeKey<String>("AdminAuditOutcome")
private val AUDIT_TARGET = AttributeKey<String>("AdminAuditTarget")
private val AUDIT_READ = AttributeKey<String>("AdminAuditRead")

private val MUTATIONS = setOf(HttpMethod.Post, HttpMethod.Put, HttpMethod.Patch, HttpMethod.Delete)

/** Well under DynamoDB's 2 KB limit on an index partition key. */
private const val MAX_TARGET_LENGTH = 256

/** Path parameters that name what an admin route changes, most specific first. */
private val TARGET_PARAMETERS = listOf("keyId", "customerId", "aiVendor", "vendor", "requestType", "entityId", "graphId", "helperId")

/** The raw request body, when a route handler receives it and before anything parses it. */
private object RequestBodyReceived : Hook<suspend (ApplicationCall, ByteReadChannel) -> ByteReadChannel> {
    override fun install(
        pipeline: ApplicationCallPipeline,
        handler: suspend (ApplicationCall, ByteReadChannel) -> ByteReadChannel,
    ) {
        pipeline.receivePipeline.intercept(ApplicationReceivePipeline.Before) { body ->
            if (body !is ByteReadChannel) return@intercept
            proceedWith(handler(call, body))
        }
    }
}

/** What a route responds with, before anything renders it. */
private object ResponseBodyPrepared : Hook<(ApplicationCall, Any) -> Unit> {
    override fun install(pipeline: ApplicationCallPipeline, handler: (ApplicationCall, Any) -> Unit) {
        pipeline.sendPipeline.intercept(ApplicationSendPipeline.Before) { body -> handler(call, body) }
    }
}

/**
 * Runs [AdminGuard] once authentication has run and before the route
 * handler, so a refused request is answered without its body being read.
 * With [AdminGuard.audit] set, every mutation the guard let through is
 * recorded after its response: the body is hashed with its secret fields
 * removed when the handler receives it, and nothing else of it is kept. A
 * read is recorded too when its handler called [auditRead].
 */
val AdminGuardPlugin = createRouteScopedPlugin("AdminGuard", ::AdminGuardConfig) {
    val guard = requireNotNull(pluginConfig.guard) { "AdminGuardPlugin installed without a guard" }
    val audit = guard.audit
    if (audit != null) {
        on(RequestBodyReceived) { call, body ->
            if (call.request.httpMethod !in MUTATIONS || AUDIT_BODY_SHA256 in call.attributes) return@on body
            val bytes = body.toByteArray()
            AdminAuditService.redactedBodyHash(bytes)?.let { call.attributes.put(AUDIT_BODY_SHA256, it) }
            ByteReadChannel(bytes)
        }
        on(ResponseBodyPrepared) { call, body ->
            if (body is ErrorResponse) call.attributes.put(AUDIT_OUTCOME, body.code)
        }
        on(ResponseSent) { call ->
            if (call.request.httpMethod !in MUTATIONS && AUDIT_READ !in call.attributes) return@on
            val adminId = call.attributes.getOrNull(ADMIN_CUSTOMER_ID) ?: return@on
            runCatching { audit.record(auditEntry(call, adminId, audit.now())) }
                .onFailure { logger.error("Admin audit entry not built for {}", call.request.path(), it) }
        }
    }
    on(AuthenticationChecked) { call ->
        if (call.response.isCommitted) return@on
        when (val decision = guard.decide(call)) {
            is AdminDecision.Allow -> {
                call.attributes.put(ADMIN_CUSTOMER_ID, decision.adminCustomerId)
                Metrics.count("admin_guard_total", 1.0, "status" to "allowed")
            }
            is AdminDecision.Deny -> {
                Metrics.count("admin_guard_total", 1.0, "status" to decision.reason)
                logger.info("Admin route {} {} refused: {}", call.request.httpMethod.value, call.request.path(), decision.reason)
                decision.retryAfterSeconds?.let { call.response.header(HttpHeaders.RetryAfter, it.toString()) }
                val params = decision.retryAfterSeconds?.let { arrayOf<Pair<String, Any?>>("seconds" to it) } ?: emptyArray()
                call.respondMessage(decision.status, decision.message, *params)
            }
        }
    }
}

/**
 * The auth0 provider's answer to a missing or invalid token: Ktor's 401 with
 * its WWW-Authenticate challenge, and on an admin route the NOT_SIGNED_IN
 * code in the body, as every admin error carries one. A developer API key
 * past its expiry ([DEVELOPER_API_KEY_EXPIRED], on a route that takes keys)
 * gets KEY_DEVELOPER_EXPIRED in the body.
 */
suspend fun ApplicationCall.respondJwtChallenge(scheme: String, realm: String) {
    val challenge = HttpAuthHeader.Parameterized(scheme, mapOf(HttpAuthHeader.Parameters.Realm to realm))
    if (DEVELOPER_API_KEY_EXPIRED in attributes) {
        response.header(HttpHeaders.WWWAuthenticate, challenge.render())
        respondMessage(HttpStatusCode.Unauthorized, KeyMessage.KEY_DEVELOPER_EXPIRED)
    } else if (isAdminPath(request.path())) {
        response.header(HttpHeaders.WWWAuthenticate, challenge.render())
        respondMessage(HttpStatusCode.Unauthorized, GeneralMessage.NOT_SIGNED_IN)
    } else {
        respond(UnauthorizedResponse(challenge))
    }
}

/** The admin the guard let through. Only set on routes inside [adminRoutes]. */
val ApplicationCall.adminCustomerId: String
    get() = attributes[ADMIN_CUSTOMER_ID]

/**
 * Names what this admin request changes in its audit row, for a route whose
 * target is in the body rather than the path (a vendor, a rate-card key).
 */
fun ApplicationCall.auditTarget(targetId: String) {
    attributes.put(AUDIT_TARGET, targetId)
}

/**
 * Audits this read like a mutation, after its response, refused or not:
 * for a read that hands data out in bulk (a usage export). [detail] says
 * what it covered; a later call replaces an earlier one's values.
 */
fun ApplicationCall.auditRead(detail: String, targetId: String? = null) {
    targetId?.takeIf { it.isNotBlank() }?.let { attributes.put(AUDIT_TARGET, it) }
    attributes.put(AUDIT_READ, detail)
}

/**
 * Records an admin action that [AdminGuard.decide] let through on a route outside
 * [adminRoutes], after its response, as the row a guarded mutation gets. [bodySha256] is
 * [AdminAuditService.redactedBodyHash] of its body. False, recording nothing, without [AdminGuard.audit].
 */
fun AdminGuard.recordAdminAction(call: ApplicationCall, adminCustomerId: String, bodySha256: String?): Boolean {
    val audit = audit ?: return false
    bodySha256?.let { call.attributes.put(AUDIT_BODY_SHA256, it) }
    runCatching { audit.record(auditEntry(call, adminCustomerId, audit.now())) }
        .onFailure { logger.error("Admin audit entry not built for {}", call.request.path(), it) }
    return true
}

private fun auditEntry(call: ApplicationCall, adminId: String, ts: String): AdminAuditEntry {
    val status = call.response.status()?.value ?: HttpStatusCode.OK.value
    return AdminAuditEntry(
        adminCustomerId = adminId,
        ts = ts,
        requestId = call.callId ?: UUID.randomUUID().toString().replace("-", "").take(16),
        route = routeTemplate(call),
        method = call.request.httpMethod.value,
        targetId = (call.attributes.getOrNull(AUDIT_TARGET)
            ?: TARGET_PARAMETERS.firstNotNullOfOrNull { call.parameters[it]?.takeIf(String::isNotBlank) })
            ?.take(MAX_TARGET_LENGTH),
        bodySha256 = call.attributes.getOrNull(AUDIT_BODY_SHA256),
        status = status,
        outcome = if (status < 400) "ok" else call.attributes.getOrNull(AUDIT_OUTCOME) ?: "error",
        detail = call.attributes.getOrNull(AUDIT_READ)?.take(MAX_TARGET_LENGTH),
    )
}

/** The path the request matched, with its parameters as `{name}`, e.g. /api/v1/admin/system-api-keys/{aiVendor}. */
private fun routeTemplate(call: ApplicationCall): String {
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

/** The transparent route [adminRoutes] installs the guard on. */
internal class AdminRouteSelector : RouteSelector() {
    override suspend fun evaluate(context: RoutingResolveContext, segmentIndex: Int) =
        RouteSelectorEvaluation.Transparent

    override fun toString(): String = "(admin)"
}

/**
 * The only way to declare an /api/v1/admin route: Auth0 JWT only (a
 * developer API key never reaches an admin route), then [AdminGuardPlugin].
 * Handlers read the admin's id from [adminCustomerId].
 */
fun Route.adminRoutes(guard: AdminGuard, build: Route.() -> Unit) {
    authenticate("auth0") {
        val admin = createChild(AdminRouteSelector())
        admin.install(AdminGuardPlugin) { this.guard = guard }
        admin.build()
    }
}

/**
 * Runs an admin route's handler and answers every failure with a server
 * message code. No exception text goes out, and a malformed body is never
 * logged: a parse error quotes the body, and admin bodies can carry keys.
 * A 500 carries the request id (in the body and X-Request-Id), which finds
 * its log line; that line's messages are redacted.
 */
suspend inline fun ApplicationCall.respondingAdminErrors(
    logger: Logger,
    failure: String,
    block: () -> Unit,
) {
    try {
        block()
    } catch (e: CancellationException) {
        throw e
    } catch (e: BadRequestException) {
        respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
    } catch (e: ContentTransformationException) {
        respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
    } catch (e: SerializationException) {
        respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
    } catch (e: InvalidInputException) {
        respond(HttpStatusCode.BadRequest, errorResponse(e.serverMessage, e.params))
    } catch (e: NotFoundException) {
        respond(HttpStatusCode.NotFound, errorResponse(e.serverMessage, e.params))
    } catch (e: ConflictException) {
        respond(HttpStatusCode.Conflict, errorResponse(e.serverMessage, e.params))
    } catch (e: ForbiddenException) {
        respond(HttpStatusCode.Forbidden, errorResponse(e.serverMessage, e.params))
    } catch (e: Exception) {
        logger.error(failure, e.redactedForLog())
        respondMessage(HttpStatusCode.InternalServerError, GeneralMessage.INTERNAL_ERROR)
    }
}

/**
 * A copy of this throwable, and of its causes, with [secret] masked in every
 * message and the stack traces kept: for logging a failure that may quote a
 * key the request carried.
 */
fun Throwable.redacting(secret: String): Throwable {
    if (secret.isEmpty()) return this
    val masked = RuntimeException(
        "${javaClass.name}: ${message?.replace(secret, "***")}",
        cause?.takeIf { it !== this }?.redacting(secret)
    )
    masked.stackTrace = stackTrace
    return masked
}
