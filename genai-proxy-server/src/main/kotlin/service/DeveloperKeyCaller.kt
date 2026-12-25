package com.genflowly.service

import com.genflowly.utils.isDeveloperApiKey
import io.ktor.server.application.ApplicationCall
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.withContext

/**
 * Marks work done for a developer API key, for the checks a service makes
 * that the route can't: an agent's Coding steps run on the user's Mac, so a key
 * may not add or change one ([GraphService.planAgentCommit]).
 */
object DeveloperKeyCaller : CoroutineContext.Element, CoroutineContext.Key<DeveloperKeyCaller> {
    override val key: CoroutineContext.Key<*> get() = this
}

/** Runs [block] marked with [DeveloperKeyCaller] when a developer API key authenticated this call. */
suspend fun <T> ApplicationCall.asCaller(block: suspend () -> T): T =
    if (isDeveloperApiKey()) withContext(DeveloperKeyCaller) { block() } else block()
