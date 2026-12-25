package com.genflowly.activity.customer

import com.genflowly.Routes
import com.genflowly.messages.AccountMessage
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.CustomerProfileResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.service.CustomerProfileService
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.auth.principal
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

fun Route.registerGetProfileRoutes(
    customerProfileService: CustomerProfileService
) {
    authenticate("auth0") {
        get(Routes.GET_PROFILE, {
            tags("Customer")
            summary = "Get the authenticated user's profile"
            description = "Web-app only: requires an Auth0 JWT; not accessible with a developer API key."
            response {
                code(HttpStatusCode.OK) {
                    description = "The customer profile"
                    body<CustomerProfileResponse>()
                }
                code(HttpStatusCode.NotFound) {
                    description = "Customer profile not found"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                }
            }
        }) {
            val principal = call.principal<JWTPrincipal>()
            val sub = principal?.payload?.subject ?: return@get call.respond(HttpStatusCode.Unauthorized)
            val client = call.profileClient(customerProfileService)
            
            try {
                val profile = customerProfileService.getProfile(sub, client)
                if (profile == null) {
                    call.respondMessage(HttpStatusCode.NotFound, AccountMessage.ACCOUNT_PROFILE_NOT_FOUND)
                    return@get
                }
                
                val response = CustomerProfileResponse(
                    customerId = profile["customerId"]?.s() ?: "",
                    name = profile["name"]?.s(),
                    email = profile["email"]?.s(),
                    username = profile["username"]?.s(),
                    picture = profile["picture"]?.s(),
                    isDiscoverable = profile["isDiscoverable"]?.bool() ?: false,
                    accountClass = profile[CustomerProfileRepository.ACCOUNT_CLASS]?.s()?.takeIf { customerProfileService.paygoEnabled },
                    tier = profile[CustomerProfileRepository.ACCOUNT_TIER]?.s()?.takeIf { customerProfileService.paygoEnabled }
                )
                call.respond(HttpStatusCode.OK, response)
            } catch (e: Exception) {
                logger.error("Failed to get profile", e)
                call.respond(HttpStatusCode.InternalServerError)
            }
        }
    }
}
