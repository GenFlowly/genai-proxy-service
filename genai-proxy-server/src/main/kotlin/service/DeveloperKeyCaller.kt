package com.genflowly.service

import com.genflowly.utils.isDeveloperApiKey
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.call
import io.ktor.server.routing.Route
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.withContext

/**
 * Marks work done for a developer API key, for the checks a service makes that the route can't:
 * what steers a Coding step, which runs on the user's Mac, is read-only to a key
 * ([GraphService.planAgentCommit], [DeveloperKeyWrites]).
 */
object DeveloperKeyCaller : CoroutineContext.Element, CoroutineContext.Key<DeveloperKeyCaller> {
    override val key: CoroutineContext.Key<*> get() = this
}

/**
 * Runs every call under this route that a developer API key authenticated marked with
 * [DeveloperKeyCaller]. Its interceptor runs in the Call phase, after authentication.
 */
fun Route.markDeveloperKeyCalls() {
    (this as ApplicationCallPipeline).intercept(ApplicationCallPipeline.Call) {
        if (call.isDeveloperApiKey()) withContext(DeveloperKeyCaller) { proceed() } else proceed()
    }
}
