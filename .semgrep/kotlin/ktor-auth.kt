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

fun Route.exportRoutes(service: ThingService) {
    // ruleid: ktor-route-outside-authenticate
    get("/v1/export/all") {
        call.respond(service.listAll())
    }
    // ok: ktor-route-outside-authenticate
    val cached = cache.get(Routes.LIST_THINGS) { service.listAll() }
}

fun Route.registerNestedExportRoutes(service: ThingService) {
    route("/v1/export") {
        // ruleid: ktor-route-outside-authenticate
        get {
            call.respond(service.listAll())
        }
    }
}

// ruleid: ktor-route-outside-authenticate
fun Route.exportOneRoute(service: ThingService) = get("/v1/export/one") {
    call.respond(service.listAll())
}

fun Routing.debugRoutes(service: ThingService) {
    // ruleid: ktor-route-outside-authenticate
    get("/debug/things") {
        call.respond(service.listAll())
    }
}

fun Application.configureExport(service: ThingService) {
    routing {
        // ruleid: ktor-route-outside-authenticate
        post("/v1/export") {
            call.respond(service.listAll())
        }
    }
}

fun Route.authenticatedExportRoutes(service: ThingService) {
    authenticate("auth0") {
        // ok: ktor-route-outside-authenticate
        get("/v1/export/mine") {
            call.respond(service.get(call.requireAuthenticatedCustomerId(customerProfileService)))
        }
    }
}

fun Route.adminRoutes(guard: AdminGuard, build: Route.() -> Unit) {
    authenticate("auth0") {
        build()
    }
}

class ThingCache {
    fun lookup(key: String) {
        // ok: ktor-route-outside-authenticate
        get(key) { it.value }
    }
}
