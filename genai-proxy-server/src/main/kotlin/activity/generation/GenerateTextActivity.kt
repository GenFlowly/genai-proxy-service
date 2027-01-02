package com.genflowly.activity.generation

import com.genflowly.Routes
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.TurnMessage
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ErrorResponse
import com.genflowly.utils.authenticatedAzp
import com.genflowly.utils.developerApiKeyId
import com.genflowly.utils.ensureAiDataConsent
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import com.genflowly.models.BatchGenerateTextResponse
import com.genflowly.models.GenerateTextRequest
import com.genflowly.models.GenerateTextResponse
import com.genflowly.models.Message
import com.genflowly.config.respondKeptOpen
import com.genflowly.di.AppScope
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.errorResponseOf
import com.genflowly.service.SentTurn
import com.genflowly.utils.redactedForLog
import io.ktor.serialization.kotlinx.json.DefaultJson
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.slf4j.LoggerFactory
import com.genflowly.service.EnginePathSwitch
import com.genflowly.providers.EngineIdentity
import com.genflowly.service.EngineTurnRelay
import com.genflowly.service.ExchangeSideEffects
import com.genflowly.service.GenerationOrchestrator
import com.genflowly.service.GenerationPath
import com.genflowly.service.CustomerProfileService

private val logger = LoggerFactory.getLogger("GenerateTextRoute")

fun Route.registerGenerateTextRoutes(
    generationOrchestrator: GenerationOrchestrator,
    customerProfileService: CustomerProfileService,
    exchangeSideEffects: ExchangeSideEffects,
    /** Log request payloads (user content) — off in production, see Routing.kt. */
    logContent: Boolean = false,
    enginePath: EnginePathSwitch = EnginePathSwitch.OFF,
    engineRelay: EngineTurnRelay? = null,
    appScope: AppScope = AppScope(),
) {
    val inTheMaking = AnswersInTheMaking(appScope)
    authenticate("auth0", "apiKey") {
        post(Routes.GENERATE_TEXT, {
            tags("Generation")
            summary = "Generate AI text responses"
            description = "Sends a prompt to one or more configured AI vendors and returns the " +
                    "generated responses. Creates a new conversation when conversationId is null, " +
                    "otherwise appends to the existing conversation. Image input: upload images " +
                    "via POST /attachments first, then reference them in prompt.attachments — " +
                    "they are passed to vision-capable models alongside the prompt text. " +
                    "Tool use: pass tools (name, description, JSON-Schema parameters) and the " +
                    "model may answer with toolCalls instead of text; execute them and send a " +
                    "follow-up request with toolResults (and selectedResponseId set to the " +
                    "tool-calling message's id) to get the final answer. Works across all vendors. " +
                    "Structured output: pass responseSchema (a JSON Schema object) and the " +
                    "response text is guaranteed-parseable JSON matching that schema, enforced " +
                    "by the vendor's native structured-output mechanism. Mutually exclusive with tools. " +
                    "Repeating: pass a generationId of your own (e.g. a new UUID) and, if the connection " +
                    "breaks, send the same request again: it is answered with the first one's replies. " +
                    "The body of a reply that takes long starts with spaces, which JSON allows."
            request {
                body<GenerateTextRequest> {
                    description = "Prompt, AI vendor configuration and conversation context"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "One result per requested AI configuration, in its order. When some fail and " +
                            "others answer, a failed one has `error` ({error, code, params}) and no messageId; " +
                            "the request fails only when all of them did, and within 15 seconds: after that " +
                            "the status is already sent, and each result has its `error`"
                    body<BatchGenerateTextResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Malformed request body, empty aiConfig list, or a message that takes more than can be stored (GENERATION_MESSAGE_TOO_LONG)"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.Forbidden) {
                    description = "Authenticated user has no customer profile (not onboarded), or can't write to the conversation (CONVERSATION_WRITE_FORBIDDEN)"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.ServiceUnavailable) {
                    description = "SERVER_BUSY: try again after Retry-After seconds"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error. TURN_CONNECTION_LOST: the turn was started and only its answer didn't arrive, so its " +
                            "models may have answered and used tokens. Before you send it again, look for the replies with GET /api/v1/chat and " +
                            "`params.conversationId`; one with `inFlight` is still being written"
                    body<ErrorResponse>()
                }
            }
        }) {
            call.handleGenerationErrors(logger, "GenerateText") {
                val request = call.receive<GenerateTextRequest>()

                // Extract customerId from JWT token
                val customerId = call.requireAuthenticatedCustomerId(
                    customerProfileService
                )
                if (!call.ensureAiDataConsent(customerProfileService)) return@post

                val client = request.client

                // Validate aiVendors list
                if (request.aiConfig.isEmpty()) {
                    logger.warn(
                        "Received GenerateText request with no AI " +
                                "config"
                    )
                    call.respondMessage(HttpStatusCode.BadRequest, GenerationMessage.GENERATION_NO_AI_VENDOR)
                    return@post
                }

                logger.info(
                    "Received GenerateText request from customerId {} — client={} conversationId={} " +
                            "agentic={} vendors={} tools={} toolResults={} attachments={} agentId={}",
                    customerId, request.client, request.conversationId, request.agentic,
                    request.aiConfig.map { it.aiVendor }, request.tools.size,
                    request.toolResults.size, request.prompt.attachments.size, request.agentId
                )
                if (logContent) {
                    logger.info("GenerateText request payload: {}", request)
                }

                val developerKeyId = call.developerApiKeyId()
                val adminPanel = customerProfileService.isAdminPanelToken(call.authenticatedAzp())
                val requestJson = engineJson.encodeToString(GenerateTextRequest.serializer(), request)
                val sent = SentTurn.of(customerId, request.generationId, requestJson)

                /** The replies, as the response's JSON. */
                suspend fun answer(): String {
                    // The engine path (UA-583); a request the engine doesn't take runs on the Kotlin path.
                    if (engineRelay != null && enginePath.pathFor(customerId) == GenerationPath.ENGINE &&
                        generationOrchestrator.validateCallerInput(
                            customerId, request.aiConfig, request.prompt.attachments, request.tools,
                            request.toolResults, request.responseSchema, request.agentId, request.conversationId,
                            request.prompt, request.selectedResponseId,
                        )
                    ) {
                        val answered = engineRelay.complete(EngineIdentity(customerId, client), requestJson, sent?.engineRunId(customerId))
                        if (answered != null) {
                            replies(answered).forEach { it.tellIndex(customerId, exchangeSideEffects) }
                            return answered
                        }
                    }

                    val responseMessageList = generationOrchestrator
                        .processTextGenerateRequest(
                            request.aiConfig,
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
                            developerKeyId = developerKeyId,
                            adminPanel = adminPanel,
                            sent = sent,
                        )

                    // A reply read from the store (it has its time) was learned from and indexed when it was made.
                    responseMessageList.firstOrNull { it.messageId.isNotEmpty() && it.createdAt == null }?.let { message ->
                        exchangeSideEffects.launchAsync(
                            customerId = customerId,
                            conversationId = message.conversationId,
                            responseMessageId = message.messageId,
                            learnFromConversation = request.learnFromConversation,
                            // Every vendor's response is saved before this point, so
                            // the turn is complete
                            turnMessageId = message.previousMessageId,
                            expectedResponses = 1,
                        )
                    }
                    return BATCH_JSON.encodeToString(
                        BatchGenerateTextResponse.serializer(), BatchGenerateTextResponse(results = responseMessageList.map(::createResponse)),
                    )
                }

                call.respondKeptOpen(inTheMaking.of(sent) { answer() }) { e ->
                    logger.error("GenerateText failed after its response had begun", e.redactedForLog())
                    BATCH_JSON.encodeToString(BatchGenerateTextResponse.serializer(), failedResponse(request, e))
                }
            }
        }
    }
}


/** The JSON of a response, as `call.respond` writes it. */
private val BATCH_JSON = DefaultJson

/** The requests that are being answered, each on [scope], so none ends with its caller's connection. */
private class AnswersInTheMaking(private val scope: AppScope) {
    private val answers = ConcurrentHashMap<SentTurn, Deferred<Result<String>>>()

    /** [make]'s answer; a request that is [sent] again meanwhile waits for the same. Later its replies are stored, and it gets those. */
    fun of(sent: SentTurn?, make: suspend () -> String): Deferred<Result<String>> {
        val answer = scope.async(start = CoroutineStart.LAZY) { runCatching { make() } }
        if (sent != null) {
            answers.putIfAbsent(sent, answer)?.let { first ->
                answer.cancel()
                return first
            }
            answer.invokeOnCompletion { answers.remove(sent, answer) }
        }
        answer.start()
        return answer
    }
}

/** A request that failed after its status went out: each of its models has the error, as one that fails beside others. */
private fun failedResponse(request: GenerateTextRequest, e: Throwable): BatchGenerateTextResponse {
    val error = errorResponseOf(e, GeneralMessage.INTERNAL_ERROR)
    return BatchGenerateTextResponse(
        request.aiConfig.map { config ->
            GenerateTextResponse(
                text = error.error, aiVendor = config.aiVendor.name, conversationId = error.params?.get("conversationId") ?: request.conversationId.orEmpty(),
                messageId = null,
                error = Json.encodeToJsonElement(ErrorResponse.serializer(), error),
            )
        }
    )
}

private val toolCallsJsonParser = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }

/** One reply of the engine's answer; [code] says when it isn't stored yet. */
@Serializable
private data class EngineReply(val conversationId: String? = null, val messageId: String? = null, val code: String? = null) {
    fun tellIndex(customerId: String, sideEffects: ExchangeSideEffects) {
        val (conversation, reply) = (conversationId ?: return) to (messageId ?: return)
        if (code == TurnMessage.TURN_REPLY_NOT_SAVED.name) sideEffects.expectReply(customerId, conversation, reply)
        else sideEffects.replySaved(customerId, conversation, reply)
    }
}

@Serializable
private data class EngineAnswer(val results: List<EngineReply> = emptyList())

/** The replies in the engine's [answer], whose rows it stores itself; none when it can't be read. */
private fun replies(answer: String): List<EngineReply> =
    runCatching { toolCallsJsonParser.decodeFromString(EngineAnswer.serializer(), answer) }.getOrNull()?.results.orEmpty()

private fun createResponse(message: Message): GenerateTextResponse {
    return GenerateTextResponse(
        text = message.text,
        aiVendor = message.aiConfig.first().aiVendor.name,
        conversationId = message.conversationId,
        messageId = message.messageId.takeIf { it.isNotEmpty() },
        error = message.errorJson?.let { runCatching { toolCallsJsonParser.parseToJsonElement(it) }.getOrNull() },
        inputTokens = message.inputTokens,
        outputTokens = message.outputTokens,
        totalTokens = message.totalTokens,
        tokensReadFromCache = message.tokensReadFromCache,
        costUsd = message.costUsd,
        usageByModel = message.costShares(),
        toolCalls = message.toolCallsJson?.let {
            runCatching { toolCallsJsonParser.parseToJsonElement(it) }.getOrNull()
        },
        generatedAttachments = message.attachments
    )
}
