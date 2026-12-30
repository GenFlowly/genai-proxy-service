package com.genflowly.activity.generation

import com.genflowly.ResponseHeaders
import com.genflowly.Routes
import com.genflowly.service.CustomerProfileService
import com.genflowly.utils.authenticatedAzp
import com.genflowly.utils.bearerToken
import com.genflowly.utils.turnRunnerId
import com.genflowly.utils.developerApiKeyId
import com.genflowly.utils.ensureAiDataConsent
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondTextWriter
import io.ktor.server.routing.Route
import io.github.smiley4.ktoropenapi.post
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.GenerateTextStreamRequest
import org.slf4j.LoggerFactory
import com.genflowly.service.EnginePathSwitch
import com.genflowly.providers.EngineIdentity
import com.genflowly.service.EngineTurnRelay
import com.genflowly.service.ExchangeSideEffects
import com.genflowly.service.GenerationOrchestrator
import com.genflowly.service.GenerationPath
import io.ktor.server.application.ApplicationCall
import kotlinx.coroutines.flow.Flow

private val logger = LoggerFactory.getLogger("GenerateTextStreamRoute")

/** The web app's body as the engine's turn route reads it. */
internal val engineJson = kotlinx.serialization.json.Json { explicitNulls = false }

/** nginx's status for a client that went away before the response finished. */
private val CLIENT_CLOSED_REQUEST = HttpStatusCode(499, "Client Closed Request")

fun Route.registerGenerateTextStreamRoutes(
    generationOrchestrator: GenerationOrchestrator,
    customerProfileService: CustomerProfileService,
    exchangeSideEffects: ExchangeSideEffects,
    /** Log request payloads (user content) — off in production, see Routing.kt. */
    logContent: Boolean = false,
    enginePath: EnginePathSwitch = EnginePathSwitch.OFF,
    engineRelay: EngineTurnRelay? = null,
    /** Titles a new engine-path conversation, as the Kotlin path does, until the title agent moves (UA-587). */
    conversationTitles: com.genflowly.service.ConversationManagementService? = null,
) {
    authenticate("auth0", "apiKey") {
        post(Routes.GENERATE_TEXT_STREAM, {
            tags("Generation")
            summary = "Generate an AI text response as a stream"
            description = "Streams the generated text incrementally as plain-text chunks " +
                    "(Transfer-Encoding: chunked). Conversation and message metadata is returned " +
                    "in response headers, not the body. The first byte is a heartbeat space " +
                    "character sent before generation starts. Image input: upload images via " +
                    "POST /attachments first, then reference them in prompt.attachments — " +
                    "they are passed to vision-capable models alongside the prompt text. " +
                    "Tool use: pass tools and the model's tool calls arrive as a " +
                    "{\"t\":\"tc\",\"v\":[{id,name,args}]} stream event; execute them and send a " +
                    "follow-up request with toolResults (and selectedResponseId set to the " +
                    "X-Response-Message-Id header value) to get the final answer. " +
                    "Structured output: pass responseSchema (a JSON Schema object) and the " +
                    "response is guaranteed-parseable JSON matching that schema; because the " +
                    "JSON is only valid once complete, it arrives as one content chunk when " +
                    "generation finishes instead of token by token. Mutually exclusive with tools."
            request {
                body<GenerateTextStreamRequest> {
                    description = "Prompt, a single AI vendor configuration and conversation context"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Plain-text stream of generated text chunks"
                    body<String> { mediaTypes(ContentType.Text.Plain) }
                    header<String>(ResponseHeaders.CONVERSATION_ID) { description = "Conversation this exchange belongs to" }
                    header<String>(ResponseHeaders.MESSAGE_ID) { description = "ID of the stored user message" }
                    header<String>(ResponseHeaders.RESPONSE_MESSAGE_ID) { description = "ID of the stored assistant message" }
                    header<String>(ResponseHeaders.AI_VENDOR) { description = "AI vendor that served the request" }
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Malformed request body, or a message that takes more than can be stored (GENERATION_MESSAGE_TOO_LONG)"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.Forbidden) {
                    description = "Authenticated user has no customer profile (not onboarded), or can't write to the conversation (CONVERSATION_WRITE_FORBIDDEN)"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            call.handleGenerationErrors(logger, "GenerateTextStream") {
                val request = call.receive<GenerateTextStreamRequest>()

                val customerId = call.requireAuthenticatedCustomerId(
                    customerProfileService
                )
                if (!call.ensureAiDataConsent(customerProfileService)) return@post

                logger.info(
                    "Received GenerateTextStream request from customerId {} — client={} conversationId={} " +
                            "agentic={} vendor={} tools={} toolResults={} attachments={} agentId={} testRun={}",
                    customerId, request.client, request.conversationId, request.agentic,
                    request.aiConfig.aiVendor, request.tools.size,
                    request.toolResults.size, request.prompt.attachments.size, request.agentId, request.testRun
                )
                if (logContent) {
                    logger.info("GenerateTextStream request payload: {}", request)
                }

                val onEnginePath = engineRelay != null && enginePath.pathFor(customerId) == GenerationPath.ENGINE &&
                    generationOrchestrator.validateCallerInput(
                        customerId, listOf(request.aiConfig), request.prompt.attachments, request.tools,
                        request.toolResults, request.responseSchema, request.agentId, request.conversationId,
                        request.prompt, request.selectedResponseId, request.regenerateMessageId,
                    )

                call.response.header(HttpHeaders.CacheControl, "no-cache, no-transform")
                call.response.header(HttpHeaders.Connection, "keep-alive")
                call.response.header(ResponseHeaders.ACCEL_BUFFERING, "no")

                // The engine path (UA-583); a turn the engine doesn't take runs on the Kotlin path.
                val engineTurn = if (engineRelay != null && onEnginePath) {
                    engineRelay.start(
                        EngineIdentity(customerId, request.client, call.turnRunnerId()),
                        engineJson.encodeToString(GenerateTextStreamRequest.serializer(), request),
                        request.aiConfig, request.generationId,
                    )
                } else null
                if (engineTurn != null) {
                    call.response.header(ResponseHeaders.CONVERSATION_ID, engineTurn.conversationId)
                    call.response.header(ResponseHeaders.MESSAGE_ID, engineTurn.messageId)
                    call.response.header(ResponseHeaders.RESPONSE_MESSAGE_ID, engineTurn.responseMessageId)
                    call.response.header(ResponseHeaders.AI_VENDOR, request.aiConfig.aiVendor.toString())
                    engineTurn.instructionId?.takeIf { it.isNotBlank() }?.let { call.response.header(ResponseHeaders.INSTRUCTION_ID, it) }
                    engineTurn.instructionVersion?.takeIf { it.isNotBlank() }?.let { call.response.header(ResponseHeaders.INSTRUCTION_VERSION, it) }
                    if (!request.testRun && request.conversationId.isNullOrBlank() && request.prompt.prompt.isNotBlank() &&
                        request.client == com.genflowly.config.AppConfig.CLIENT_REACT_APP && engineTurn.conversationId.isNotBlank()
                    ) {
                        conversationTitles?.launchTitleGenerationAsync(engineTurn.conversationId, customerId, request.prompt.prompt)
                    }
                    val expected = if (request.testRun) null else exchangeSideEffects.expectReply(customerId, engineTurn.conversationId, engineTurn.responseMessageId)
                    // A client that left early leaves the reply in the making: the index looks for it by itself.
                    if (call.relayFrames(engineTurn.frames) && engineTurn.replyStored) expected?.let(exchangeSideEffects::replySaved)
                    // The engine wrote both messages; learning and indexing read them as the Kotlin path's.
                    if (!request.testRun && engineTurn.conversationId.isNotBlank()) exchangeSideEffects.launchAsync(
                        customerId = customerId,
                        conversationId = engineTurn.conversationId,
                        client = request.client,
                        userText = request.prompt.prompt,
                        responseMessageId = engineTurn.responseMessageId,
                        bearerToken = call.bearerToken(),
                        learnFromConversation = request.learnFromConversation,
                        turnMessageId = engineTurn.messageId.takeIf { it.isNotBlank() },
                        expectedResponses = request.turnResponseCount?.takeIf { it > 0 },
                    )
                    return@post
                }

                val streamResult = generationOrchestrator.processTextGenerateStreamRequest(
                    listOf(request.aiConfig),
                    request.prompt.instructionId,
                    request.prompt.instructionVersion,
                    request.prompt.prompt,
                    request.conversationId,
                    request.selectedResponseId,
                    request.client,
                    customerId,
                    request.agentic,
                    request.prompt.attachments,
                    request.tools,
                    request.toolChoice,
                    request.toolResults,
                    request.responseSchema,
                    request.useLearnedPreferences,
                    request.agentId,
                    request.projectId,
                    request.regenerateMessageId,
                    request.generationId,
                    developerKeyId = call.developerApiKeyId(),
                    testRun = request.testRun,
                    runnerId = call.turnRunnerId(),
                    adminPanel = customerProfileService.isAdminPanelToken(call.authenticatedAzp()),
                )

                call.response.header(ResponseHeaders.CONVERSATION_ID, streamResult.conversationId)
                call.response.header(ResponseHeaders.MESSAGE_ID, streamResult.messageId)
                call.response.header(ResponseHeaders.RESPONSE_MESSAGE_ID, streamResult.responseMessageId)
                call.response.header(ResponseHeaders.AI_VENDOR, request.aiConfig.aiVendor.toString())

                if (streamResult.appliedInstructionId.isNotBlank()) {
                    call.response.header(ResponseHeaders.INSTRUCTION_ID, streamResult.appliedInstructionId)
                    if (streamResult.appliedInstructionVersion.isNotBlank()) {
                        call.response.header(ResponseHeaders.INSTRUCTION_VERSION, streamResult.appliedInstructionVersion)
                    }
                }

                // A client disconnect (mobile browsers drop the stream when the
                // app is backgrounded) ends only this relay: generation runs on
                // and persists the reply. It surfaces as an IOException — from a
                // write/flush below, and again from Ktor closing the writer after
                // the block (the close flushes into the dead connection), which
                // escapes the inner catch.
                var clientDisconnected = false
                try {
                    call.respondTextWriter(contentType = ContentType.Text.Plain) {
                        try {
                            // Force flush headers and send a heartbeat byte (space) immediately
                            // to prevent client timeout (TTFB) while waiting for AI vendor
                            write(" ")
                            flush()

                            streamResult.flow.collect { chunk ->
                                write(chunk)
                                flush()
                            }
                        } catch (e: java.io.IOException) {
                            clientDisconnected = true
                            logger.warn("Stream closed by client: {}", e.message)
                        } catch (e: Exception) {
                            logger.error("Error during streaming response", e)
                        }
                    }
                } catch (e: java.io.IOException) {
                    if (!clientDisconnected) logger.warn("Stream closed by client: {}", e.message)
                    clientDisconnected = true
                }

                if (!request.testRun) exchangeSideEffects.launchAsync(
                    customerId = customerId,
                    conversationId = streamResult.conversationId,
                    client = request.client,
                    userText = request.prompt.prompt,
                    responseMessageId = streamResult.responseMessageId,
                    bearerToken = call.bearerToken(),
                    learnFromConversation = request.learnFromConversation,
                    turnMessageId = streamResult.messageId.takeIf { it.isNotBlank() },
                    expectedResponses = request.turnResponseCount?.takeIf { it > 0 },
                    afterStream = streamResult.flow.takeIf { clientDisconnected },
                )
                if (clientDisconnected) {
                    // The failed send never completed the response pipeline, so
                    // the request metrics (and their active-requests gauge) would
                    // never see this call. Responding again sends nothing — the
                    // engine skips an already-committed response — but completes
                    // the pipeline, recorded as a client-closed request rather
                    // than a 200 or a 500.
                    call.respond(CLIENT_CLOSED_REQUEST, "")
                }
            }
        }
    }
}


/**
 * Writes [frames] as the stream body: the heartbeat space first, then every
 * frame flushed as it comes. A client that goes away ends only the relay.
 * Answers whether the frames were relayed to their end.
 */
internal suspend fun ApplicationCall.relayFrames(frames: Flow<String>): Boolean {
    var clientDisconnected = false
    var ended = false
    try {
        respondTextWriter(contentType = ContentType.Text.Plain) {
            try {
                write(" ")
                flush()
                frames.collect { frame ->
                    write(frame)
                    flush()
                }
                ended = true
            } catch (e: java.io.IOException) {
                clientDisconnected = true
                logger.warn("Stream closed by client: {}", e.message)
            } catch (e: Exception) {
                logger.error("Error during streaming response", e)
            }
        }
    } catch (e: java.io.IOException) {
        if (!clientDisconnected) logger.warn("Stream closed by client: {}", e.message)
        clientDisconnected = true
    }
    if (clientDisconnected) respond(CLIENT_CLOSED_REQUEST, "")
    return ended
}
