package com.genflowly.activity.agent

import com.genflowly.Routes
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.DeletedTestRunsResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.SavedTestRunDetail
import com.genflowly.models.api.SavedTestRunsResponse
import com.genflowly.repository.AgentTestRunRepository
import com.genflowly.service.CustomerProfileService
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.auth.authenticate
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("AgentTestRunsRoutes")

private val GRAPH_ID = Regex("^[A-Za-z0-9_-]{1,64}$")
private val RUN_ID = Regex("^[0-9TZ:.\\-]{10,40}#[A-Za-z0-9_-]{1,120}$")

/**
 * The caller's saved test runs of an agent, kept until deleted: the list,
 * one run with its response and activity log, and deleting one or all.
 */
fun Route.registerAgentTestRunRoutes(
    testRuns: AgentTestRunRepository,
    customerProfileService: CustomerProfileService,
) {
    authenticate("auth0", "apiKey") {
        get(Routes.AGENT_TEST_RUNS, {
            tags("Agents")
            summary = "Your saved test runs of an agent, newest first"
            response {
                code(HttpStatusCode.OK) { body<SavedTestRunsResponse>() }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
            }
        }) {
            call.withRun(customerProfileService) { customerId, graphId, _ -> call.respond(SavedTestRunsResponse(testRuns.list(customerId, graphId))) }
        }
        delete(Routes.AGENT_TEST_RUNS, {
            tags("Agents")
            summary = "Delete all your test runs of an agent"
            response { code(HttpStatusCode.OK) { body<DeletedTestRunsResponse>() } }
        }) {
            call.withRun(customerProfileService) { customerId, graphId, _ -> call.respond(DeletedTestRunsResponse(testRuns.deleteAll(customerId, graphId))) }
        }
        get(Routes.AGENT_TEST_RUN, {
            tags("Agents")
            summary = "One saved test run, with its response and activity log"
            response {
                code(HttpStatusCode.OK) { body<SavedTestRunDetail>() }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
            }
        }) {
            call.withRun(customerProfileService) { customerId, graphId, runId ->
                val run = testRuns.get(customerId, graphId, runId!!)
                if (run == null) call.respondMessage(HttpStatusCode.NotFound, AgentMessage.AGENT_TEST_RUN_NOT_FOUND)
                else call.respond(run)
            }
        }
        delete(Routes.AGENT_TEST_RUN, {
            tags("Agents")
            summary = "Delete one saved test run"
            response {
                code(HttpStatusCode.NoContent) { description = "Deleted" }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
            }
        }) {
            call.withRun(customerProfileService) { customerId, graphId, runId ->
                if (testRuns.delete(customerId, graphId, runId!!)) call.respond(HttpStatusCode.NoContent)
                else call.respondMessage(HttpStatusCode.NotFound, AgentMessage.AGENT_TEST_RUN_NOT_FOUND)
            }
        }
    }
}

/** Runs [block] with the caller, the agent and the run named in the path, refusing ones that can't be ids. */
private suspend fun ApplicationCall.withRun(
    customerProfileService: CustomerProfileService,
    block: suspend (customerId: String, graphId: String, runId: String?) -> Unit,
) {
    val graphId = parameters["graphId"]?.takeIf { GRAPH_ID.matches(it) }
        ?: return respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "graphId")
    val runId = parameters["runId"]
    if (runId != null && !RUN_ID.matches(runId)) return respondMessage(HttpStatusCode.NotFound, AgentMessage.AGENT_TEST_RUN_NOT_FOUND)
    try {
        block(requireAuthenticatedCustomerId(customerProfileService), graphId, runId)
    } catch (e: Exception) {
        logger.error("Test run request on agent $graphId failed", e)
        respondInternalError(e)
    }
}
