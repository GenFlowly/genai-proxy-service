package com.genflowly.service

import com.genflowly.models.Message
import com.genflowly.models.Prompt
import com.genflowly.models.GenerateTextResponse
import com.genflowly.models.api.InstructionRef
import com.genflowly.models.api.MessageSender
import com.genflowly.models.api.PromptAndResponse
import com.genflowly.models.api.VendorUsageTotals
import com.genflowly.utils.SharedMessageView
import com.genflowly.utils.StoredJson
import com.genflowly.utils.StoredTextScrub
import java.time.Instant
import kotlinx.serialization.json.Json

/**
 * The answer [ConversationService] gave for a chat before it knew pages, kept as it was: from every message at once, in one
 * loop. What the pages are compared with, so it shares nothing with the code that makes them but the redaction.
 */
class WholeChat(private val conversationId: String, stored: List<Message>, private val viewer: String) {
    private val messages = stored
        .sortedWith(compareBy({ it.sequence }, { runCatching { Instant.parse(it.createdAt) }.getOrDefault(Instant.MIN) }, { it.messageId }))
        .map(::opened)

    /** As an app reads them: a stored log is text until the answer is parsed. */
    val turns: List<PromptAndResponse> = inOneLoop().map { Json.decodeFromString(Json.encodeToString(PromptAndResponse.serializer(), it)) }

    private fun inOneLoop(): List<PromptAndResponse> = buildList {
        val aliases = SharedMessageView.aliases(messages.map { it.customerId })
        var currentTurnUserIds = mutableSetOf<String>()
        var currentTurnPrompt: String? = null
        var i = 0
        while (i < messages.size) {
            val msg = messages[i]
            if (msg.role == "user") {
                val isParallelDuplicate = isNotEmpty() && msg.text == currentTurnPrompt && currentTurnUserIds.contains(msg.previousMessageId)
                val responses = mutableListOf<GenerateTextResponse>()
                while (i + 1 < messages.size && messages[i + 1].role == "assistant") responses += reply(messages[++i])
                if (isParallelDuplicate) {
                    currentTurnUserIds.add(msg.messageId)
                    val last = removeAt(size - 1)
                    add(last.copy(responses = last.responses.orEmpty() + responses))
                } else {
                    val prompt = if (msg.customerId == viewer) {
                        Prompt(instructionId = msg.instructionId ?: "", instructionVersion = msg.instructionVersion ?: "", prompt = msg.text, attachments = msg.attachments)
                    } else {
                        Prompt(instructionId = "", instructionVersion = "", prompt = msg.text, attachments = SharedMessageView.withoutKeys(msg.attachments))
                    }
                    currentTurnUserIds = mutableSetOf(msg.messageId)
                    currentTurnPrompt = msg.text
                    val sender = MessageSender(customerId = if (msg.customerId == viewer) viewer else aliases.getValue(msg.customerId), name = null, picture = null)
                    add(PromptAndResponse(prompt, responses, msg.createdAt, sender, msg.messageId))
                }
            }
            i++
        }
    }

    val vendorTotals: List<VendorUsageTotals> = messages
        .filter { it.role == "assistant" && it.customerId == viewer }
        .groupBy { it.aiConfig.firstOrNull()?.aiVendor?.name ?: "UNKNOWN" }
        .map { (vendor, msgs) ->
            VendorUsageTotals(
                aiVendor = vendor,
                inputTokens = msgs.sumOf { (it.inputTokens ?: 0).toLong() },
                outputTokens = msgs.sumOf { (it.outputTokens ?: 0).toLong() },
                totalTokens = msgs.sumOf { (it.totalTokens ?: 0).toLong() },
                tokensReadFromCache = msgs.sumOf { (it.tokensReadFromCache ?: 0).toLong() },
                reasoningTokens = msgs.sumOf { (it.reasoningTokens ?: 0).toLong() },
                costUsd = msgs.mapNotNull { it.costUsd }.takeIf { it.isNotEmpty() }?.sum()?.let { Math.round(it * 1e10) / 1e10 },
                reasoningCostUsd = msgs.mapNotNull { it.reasoningCostUsd }.takeIf { it.isNotEmpty() }?.sum()?.let { Math.round(it * 1e10) / 1e10 },
            )
        }

    /** What the apps' Tokens card counts for the first [count] turns when it holds them: input, output, total, cached and cost by vendor. */
    fun counted(count: Int): Map<String, List<Double>> = buildMap<String, MutableList<Double>> {
        fun count(vendor: String?, vararg numbers: Number?) {
            val sums = getOrPut(vendor ?: "UNKNOWN") { MutableList(numbers.size) { 0.0 } }
            numbers.forEachIndexed { i, n -> sums[i] += n?.toDouble() ?: 0.0 }
        }
        for (reply in turns.take(count).flatMap { it.responses.orEmpty() }) {
            if (listOf(reply.inputTokens, reply.outputTokens, reply.totalTokens, reply.costUsd).all { it == null }) continue
            val shares = reply.usageByModel
            if (shares.isNullOrEmpty()) count(reply.aiVendor, reply.inputTokens, reply.outputTokens, reply.totalTokens, reply.tokensReadFromCache, reply.costUsd)
            else shares.forEach { count(it.aiVendor, it.inputTokens, it.outputTokens, it.inputTokens + it.outputTokens, it.tokensReadFromCache, it.costUsd) }
        }
    }

    /** The instruction the composer goes on with after the first [count] turns: the last one the viewer used. */
    fun instruction(count: Int): InstructionRef? =
        turns.take(count).lastOrNull { it.prompt.instructionId.isNotEmpty() }?.prompt?.let { InstructionRef(it.instructionId, it.instructionVersion) }

    private fun reply(message: Message): GenerateTextResponse {
        val config = message.aiConfig.firstOrNull()
        val viewerIsAuthor = message.customerId == viewer
        return GenerateTextResponse(
            text = message.text,
            aiVendor = config?.aiVendor?.name,
            model = config?.model,
            conversationId = conversationId,
            messageId = message.messageId,
            inputTokens = message.inputTokens.takeIf { viewerIsAuthor },
            outputTokens = message.outputTokens.takeIf { viewerIsAuthor },
            totalTokens = message.totalTokens.takeIf { viewerIsAuthor },
            tokensReadFromCache = message.tokensReadFromCache.takeIf { viewerIsAuthor },
            reasoningTokens = message.reasoningTokens.takeIf { viewerIsAuthor },
            costUsd = message.costUsd.takeIf { viewerIsAuthor },
            reasoningCostUsd = message.reasoningCostUsd.takeIf { viewerIsAuthor },
            usageByModel = message.costShares().takeIf { viewerIsAuthor },
            stopReason = message.stopReason,
            error = message.errorJson?.let(StoredJson::verbatim),
            activity = message.activityJson?.let(StoredJson::verbatim),
            learnedFacts = message.learnedFactsJson?.let(StoredJson::verbatim),
            webSources = message.webSourcesJson?.let(StoredJson::verbatim),
            generatedAttachments = if (viewerIsAuthor) message.attachments else SharedMessageView.withoutKeys(message.attachments),
        )
    }

    private fun opened(message: Message): Message {
        val viewerIsAuthor = message.customerId == viewer
        return message.copy(
            errorJson = message.errorJson?.let { StoredJson.rewritten(it, StoredTextScrub::error) },
            activityJson = message.activityJson?.let { if (viewerIsAuthor) StoredJson.rewritten(it, StoredTextScrub::activity) else SharedMessageView.activityJson(it) },
            learnedFactsJson = message.learnedFactsJson?.takeIf { viewerIsAuthor }?.let { StoredJson.rewritten(it) { fact -> fact } },
            webSourcesJson = message.webSourcesJson?.let { if (viewerIsAuthor) StoredJson.rewritten(it) { source -> source } else SharedMessageView.sourcesJson(it) },
        )
    }
}
