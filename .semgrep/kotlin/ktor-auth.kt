package com.genflowly.activity.fixture

fun Application.module() {
    val service = get<Service>()
    routing {
        // ok: ktor-route-outside-authenticate
        get("/metrics") {
            call.respondText("scrape")
        }
        // ruleid: ktor-route-outside-authenticate
        get("/debug/state") {
            call.respondText(service.dump())
        }
    }
}

fun Application.configureRouting() {
    routing {
        // ok: ktor-route-outside-authenticate
        get(Routes.API_ROOT) {
            call.respondText("Hello World!")
        }
        // ok: ktor-route-outside-authenticate
        get("/health") {
            call.respondText("""{"status":"healthy"}""")
        }
        route("/internal") {
            // ruleid: ktor-route-outside-authenticate
            post {
                call.respond(HttpStatusCode.OK)
            }
        }
    }
}

fun Route.registerGetThingRoutes(service: ThingService) {
    authenticate("auth0", "apiKey") {
        // ok: ktor-route-outside-authenticate
        get(Routes.GET_THING, {
            tags("Things")
            summary = "Get a thing"
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            call.respond(service.get(customerId))
        }
    }
}

fun Route.registerLeakyRoutes(service: ThingService) {
    // ruleid: ktor-route-outside-authenticate
    get(Routes.LIST_THINGS, {
        tags("Things")
    }) {
        call.respond(service.listAll())
    }
    // ruleid: ktor-route-outside-authenticate
    webSocket(Routes.THING_STREAM) {
        send("hello")
    }
}

fun Route.registerThingAdminRoutes(service: ThingService, adminGuard: AdminGuard) {
    adminRoutes(adminGuard) {
        // ok: ktor-route-outside-authenticate
        delete(Routes.ADMIN_THING) {
            call.respond(service.delete(call.adminCustomerId))
        }
    }
}

fun Route.registerThingSyncRoutes(releases: DesktopReleaseService?) {
    desktopRunnerRoutes(releases) {
        // ok: ktor-route-outside-authenticate
        post(Routes.SYNC_THINGS) {
            call.respond(HttpStatusCode.OK)
        }
    }
}

@PublicRoute("The Mac app reads its update feed before anyone signs in.")
fun Route.registerThingFeedRoutes(releases: DesktopReleaseService) {
    // ok: ktor-route-outside-authenticate
    get(Routes.THING_FEED) {
        call.respondText(releases.feed().toString())
    }
}

fun Route.registerSharedThingRoutes(service: ThingService) {
    // ruleid: ktor-optional-auth-undocumented
    authenticate("auth0", "apiKey", optional = true) {
        // ok: ktor-route-outside-authenticate
        get(Routes.GET_SHARED_THING) {
            val customerId = call.getAuthenticatedCustomerId(customerProfileService) ?: "PUBLIC"
            call.respond(service.get(customerId))
        }
    }
}

@PublicRoute("A PUBLIC share is readable by anyone holding the link; anonymous callers get the redacted view.")
fun Route.registerPublicShareRoutes(service: ThingService) {
    // ok: ktor-optional-auth-undocumented
    authenticate("auth0", "apiKey", optional = true) {
        get(Routes.GET_PUBLIC_THING) {
            call.respond(service.publicView(call.getAuthenticatedCustomerId(customerProfileService)))
        }
    }
}

class ThingCache {
    fun lookup(key: String) {
        // ok: ktor-route-outside-authenticate
        get(key) { it.value }
    }
}
