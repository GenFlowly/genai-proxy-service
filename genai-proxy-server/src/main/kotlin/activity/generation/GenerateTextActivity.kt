package com.genflowly.activity.generation

import com.genflowly.Routes
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ErrorResponse
import com.genflowly.utils.authenticatedAzp
import com.genflowly.utils.bearerToken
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
import org.slf4j.LoggerFactory
import com.genflowly.service.EnginePathSwitch
import com.genflowly.service.EngineTurn
import com.genflowly.service.EngineTurnRelay
import com.genflowly.service.ExchangeSideEffects
import com.genflowly.service.GenerationOrchestrator
import com.genflowly.service.GenerationPath
import com.genflowly.messages.TurnMessage
import com.genflowly.models.retrieval.StreamChunk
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
) {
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
                    "by the vendor's native structured-output mechanism. Mutually exclusive with tools."
            request {
                body<GenerateTextRequest> {
                    description = "Prompt, AI vendor configuration and conversation context"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "One generated result per requested AI configuration"
                    body<BatchGenerateTextResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Malformed request body or empty aiConfig list"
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

                // The engine path (UA-583). When the engine doesn't take the first
                // vendor's turn, the whole request runs on the Kotlin path; once it
                // took one, a later vendor it refuses answers with the error.
                if (engineRelay != null && enginePath.pathFor(customerId) == GenerationPath.ENGINE) {
                    fun turnOn(config: com.genflowly.models.AIConfig) = EngineTurn(
                        customerId = customerId,
                        client = client,
                        aiConfig = config,
                        prompt = request.prompt.prompt,
                        conversationId = request.conversationId,
                        agentic = request.agentic,
                        attachments = request.prompt.attachments,
                        tools = request.tools,
                        toolChoice = request.toolChoice,
                        toolResults = request.toolResults,
                        responseSchema = request.responseSchema,
                        agentId = request.agentId,
                    )
                    val first = engineRelay.complete(turnOn(request.aiConfig.first()))
                    if (first != null) {
                        val rest = request.aiConfig.drop(1).map { config ->
                            config to (engineRelay.complete(turnOn(config)) ?: EngineTurnRelay.Answer(
                                conversationId = request.conversationId.orEmpty(), messageId = "", text = "", usage = null,
                                toolCallsJson = null, error = StreamChunk.Error.of(TurnMessage.TURN_FAILED, "engine_unavailable"),
                            ))
                        }
                        val answers = listOf(request.aiConfig.first() to first) + rest
                        call.respond(BatchGenerateTextResponse(results = answers.map { (config, answer) -> engineResponse(config, answer) }))
                        return@post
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
                        developerKeyId = call.developerApiKeyId(),
                        adminPanel = customerProfileService.isAdminPanelToken(call.authenticatedAzp())
                    )

                val generateTextResponseList =
                    mutableListOf<GenerateTextResponse>()

                responseMessageList.forEach { message ->
                    generateTextResponseList.add(createResponse(message))
                }

                responseMessageList.firstOrNull()?.let { message ->
                    exchangeSideEffects.launchAsync(
                        customerId = customerId,
                        conversationId = message.conversationId,
                        client = client,
                        userText = request.prompt.prompt,
                        responseMessageId = message.messageId,
                        bearerToken = call.bearerToken(),
                        learnFromConversation = request.learnFromConversation,
                        // Every vendor's response is saved before this point, so
                        // the turn is complete
                        turnMessageId = message.previousMessageId,
                        expectedResponses = 1,
                    )
                }

                call.respond(BatchGenerateTextResponse(results = generateTextResponseList))
            }
        }
    }
}


private val toolCallsJsonParser = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }

private fun createResponse(message: Message): GenerateTextResponse {
    return GenerateTextResponse(
        text = message.text,
        aiVendor = message.aiConfig.first().aiVendor.name,
        conversationId = message.conversationId,
        messageId = message.messageId,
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

private fun engineResponse(config: com.genflowly.models.AIConfig, answer: EngineTurnRelay.Answer): GenerateTextResponse =
    GenerateTextResponse(
        text = answer.error?.takeIf { answer.text.isEmpty() }?.message ?: answer.text,
        aiVendor = config.aiVendor.name,
        conversationId = answer.conversationId,
        messageId = answer.messageId,
        inputTokens = answer.usage?.inputTokens,
        outputTokens = answer.usage?.outputTokens,
        totalTokens = answer.usage?.totalTokens,
        tokensReadFromCache = answer.usage?.tokensReadFromCache,
        toolCalls = answer.toolCallsJson?.let {
            runCatching { toolCallsJsonParser.parseToJsonElement(it) }.getOrNull()
        },
    )
