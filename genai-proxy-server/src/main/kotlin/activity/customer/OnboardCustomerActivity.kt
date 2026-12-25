package com.genflowly.activity.customer

import com.genflowly.Routes
import com.genflowly.config.AppConfig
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
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import io.ktor.http.HttpHeaders
import com.genflowly.models.OnboardCustomerRequest
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("OnboardCustomerRoute")

fun Route.registerOnboardCustomerRoutes(
    customerProfileService: CustomerProfileService,
    appConfig: AppConfig,
    userInfo: Auth0UserInfoClient,
) {
    authenticate("auth0") {
        post(Routes.ONBOARD_CUSTOMER, {
            tags("Customer")
            summary = "Onboard the authenticated user"
            description = "Creates (or returns) the customer profile for the authenticated Auth0 " +
                    "identity. Must be called once before any other endpoint; other endpoints " +
                    "return 403 for identities without a profile. Returns the full bootstrap state: " +
                    "preferences, API-key statuses, instructions and configuration statuses. " +
                    "The profile's email is the verified one Auth0's /userinfo returns for the token; " +
                    "the body's email is ignored, its name and picture are only display fallbacks. " +
                    "Web-app only: requires an Auth0 JWT; not accessible with a developer API key."
            request {
                body<OnboardCustomerRequest> {
                    description = "The token's sub, the app (client), and display fallbacks (name, picture)"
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
            val request = call.receive<OnboardCustomerRequest>()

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

            // When the token's azp maps to a known app, it decides which app's
            // account this is — the body's client is only a legacy fallback.
            val azpClient = appConfig.clientAppForAzp(call.authenticatedAzp())
            if (azpClient != null && azpClient != request.client) {
                logger.warn("Onboarding client mismatch: body client={} azp client={}", request.client, azpClient)
            }
            val client = azpClient ?: request.client

            logger.info("Onboarding user: sub={}, client={}", LogSanitize.sub(tokenSub), client)

            val authHeader = call.request.headers[HttpHeaders.Authorization]
            val accessToken = call.bearerToken()

            val response = try {
                customerProfileService.onboardAndBootstrap(
                    sub = tokenSub,
                    client = client,
                    displayName = request.name,
                    displayPicture = request.picture,
                    authHeader = authHeader,
                    userInfo = { userInfo.userInfo(accessToken) },
                )
            } catch (e: ForbiddenException) {
                logger.warn("Rejected {} onboarding for {}: {}", client, LogSanitize.sub(tokenSub), e.serverMessage.name)
                call.respond(HttpStatusCode.Forbidden, errorResponse(e.serverMessage, e.params))
                return@post
            }

            call.respond(response)
        }
    }
}
