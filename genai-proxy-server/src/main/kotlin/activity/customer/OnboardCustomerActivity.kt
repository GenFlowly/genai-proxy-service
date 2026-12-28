package com.genflowly.activity.customer

import com.genflowly.Routes
import com.genflowly.config.AppConfig
import com.genflowly.config.ConversationReads
import com.genflowly.config.respondLeased
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.OnboardCustomerResponse
import com.genflowly.service.CustomerProfileService
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.errorResponse
import com.genflowly.providers.Auth0UserInfoClient
import com.genflowly.utils.LogSanitize
import com.genflowly.utils.authenticatedAzp
import com.genflowly.utils.authenticatedSub
import com.genflowly.utils.bearerToken
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receiveText
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import io.ktor.http.HttpHeaders
import com.genflowly.models.OnboardCustomerRequest
import kotlinx.serialization.json.Json
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("OnboardCustomerRoute")

/** Clients send the Auth0 user and more; only the request's own fields are read. */
private val onboardJson = Json { ignoreUnknownKeys = true }

fun Route.registerOnboardCustomerRoutes(
    customerProfileService: CustomerProfileService,
    appConfig: AppConfig,
    userInfo: Auth0UserInfoClient,
    reads: ConversationReads = ConversationReads(),
) {
    authenticate("auth0") {
        post(Routes.ONBOARD_CUSTOMER, {
            tags("Customer")
            summary = "Onboard the authenticated user"
            description = "Creates (or returns) the customer profile for the authenticated Auth0 " +
                    "identity. Must be called once before any other endpoint; other endpoints " +
                    "return 403 for identities without a profile. Returns the full bootstrap state: " +
                    "preferences, API-key statuses, instructions and configuration statuses. " +
                    "The profile's email, name and picture are Auth0's (/userinfo for the token), its app " +
                    "account the token's azp; the body's name is only a display fallback, anything else in it is ignored. " +
                    "Web-app only: requires an Auth0 JWT; not accessible with a developer API key."
            request {
                body<OnboardCustomerRequest> {
                    description = "The token's sub and a display name fallback"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Customer profile and bootstrap state"
                    body<OnboardCustomerResponse>()
                }
            }
        }) {
            val request = runCatching { onboardJson.decodeFromString(OnboardCustomerRequest.serializer(), call.receiveText()) }
                .getOrElse { return@post call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT) }

            // The profile identity comes from the token, never the body — a
            // caller must not be able to onboard (or read) another sub's profile.
            val tokenSub = call.authenticatedSub()
            if (tokenSub == null || tokenSub != request.sub) {
                logger.warn(
                    "Onboarding sub mismatch: body sub={} token sub={}",
                    LogSanitize.sub(request.sub), LogSanitize.sub(tokenSub)
                )
                call.respondMessage(HttpStatusCode.Forbidden, GeneralMessage.TOKEN_SUBJECT_MISMATCH)
                return@post
            }

            // The token's azp decides which app's account this is; an azp no list names
            // (the iOS app's, today) is the web app's, as every other route resolves it.
            val client = appConfig.clientAppForAzp(call.authenticatedAzp()) ?: AppConfig.CLIENT_REACT_APP

            logger.info("Onboarding user: sub={}, client={}", LogSanitize.sub(tokenSub), client)

            val authHeader = call.request.headers[HttpHeaders.Authorization]
            val accessToken = call.bearerToken()

            val customer = try {
                customerProfileService.onboardCustomer(
                    sub = tokenSub,
                    client = client,
                    displayName = request.name,
                    authHeader = authHeader,
                    userInfo = { userInfo.userInfo(accessToken) },
                )
            } catch (e: ForbiddenException) {
                logger.warn("Rejected {} onboarding for {}: {}", client, LogSanitize.sub(tokenSub), e.serverMessage.name)
                call.respond(HttpStatusCode.Forbidden, errorResponse(e.serverMessage, e.params))
                return@post
            }

            call.respondLeased(reads, customer.customerId, OnboardCustomerResponse.serializer()) { customerProfileService.bootstrap(customer, client) }
        }
    }
}
