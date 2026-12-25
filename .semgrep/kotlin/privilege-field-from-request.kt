package com.genflowly.fixture

@Serializable
data class OnboardCustomerRequest(
    val sub: String,
    val client: String,
    // ruleid: request-dto-privilege-field
    val email: String? = null,
    val name: String? = null,
)

@Serializable
data class CreateConversationShareRequest(
    val conversationId: String,
    val targetCustomerId: String,
    // ruleid: request-dto-privilege-field
    val role: ShareRole = ShareRole.VIEW,
)

@Serializable
data class SaveLocalMcpServerRequest(
    val name: String,
    // ruleid: request-dto-privilege-field
    val command: String,
    val secretNames: List<String> = emptyList(),
)

@Serializable
data class RenameThingRequest(
    // ok: request-dto-privilege-field
    val thingId: String,
    val targetCustomerId: String,
)

@Serializable
data class ThingResponse(
    // ok: request-dto-privilege-field
    val customerId: String,
    val role: ShareRole,
)

fun Route.registerOnboardRoutes(customerProfileService: CustomerProfileService) {
    authenticate("auth0") {
        post(Routes.ONBOARD) {
            val request = call.receive<OnboardCustomerRequest>()
            val tokenSub = call.authenticatedSub()
            // ok: privilege-field-from-request
            if (tokenSub != request.sub) return@post
            val response = customerProfileService.onboardAndBootstrap(
                sub = request.sub,
                // ruleid: privilege-field-from-request
                email = request.email,
                name = request.name,
            )
            call.respond(response)
        }
    }
}

fun Route.registerShareRoutes(service: ConversationManagementService) {
    authenticate("auth0", "apiKey") {
        post(Routes.SHARE) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val request = call.receive<CreateConversationShareRequest>()
            // ruleid: privilege-field-from-request
            service.share(customerId, request.conversationId, request.targetCustomerId, request.role)
            call.respond(HttpStatusCode.OK)
        }
        post(Routes.BLOCK) {
            val me = call.requireAuthenticatedCustomerId(customerProfileService)
            val body: CreateBlockRequest = call.receive()
            // ruleid: privilege-field-from-request
            blockService.block(me, body.customerId)
            // ok: privilege-field-from-request
            blockService.note(me, body.reason)
        }
    }
}
