package com.genflowly.fixture

fun Application.configureCors(origins: List<String>) {
    install(CORS) {
        // ruleid: cors-anyhost
        anyHost()
        // ruleid: cors-anyhost
        allowCredentials = true
    }
}

fun Application.configurePinnedCors(origins: List<String>) {
    install(CORS) {
        // ok: cors-anyhost
        origins.forEach { allowHost(it, schemes = listOf("https")) }
        allowHeader(HttpHeaders.Authorization)
        // ok: cors-anyhost
        allowHeaders { true }
        // ok: cors-anyhost
        allowCredentials = false
    }
}

fun AuthenticationConfig.configureJwt() {
    jwt("auth0") {
        authHeader { call ->
            call.request.parseAuthorizationHeader()
                // ruleid: access-token-query-param
                ?: call.request.queryParameters["access_token"]?.let { HttpAuthHeader.Single("Bearer", it) }
        }
    }
}

fun Route.registerSearch() {
    get(Routes.SEARCH) {
        // ok: access-token-query-param
        val query = call.request.queryParameters["q"]
        // ruleid: access-token-query-param
        val token = call.parameters["access_token"]
    }
}
