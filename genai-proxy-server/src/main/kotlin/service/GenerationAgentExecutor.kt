package com.genflowly.service

import com.genflowly.EmbeddingConstants
import com.genflowly.models.AIGenerateResult
import com.genflowly.models.AIVendor
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAIProviderConfig
import com.genflowly.models.MissingModel
import com.genflowly.models.ResolvedAgent
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyTier
import com.genflowly.models.toProviderString
import com.genflowly.models.retrieval.ModelUsage
import com.genflowly.providers.RetrievalServerClient
import kotlinx.coroutines.CancellationException
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/** Thrown when the customer has no valid AI vendor API key at all, nor a platform key to run on. */
open class NoCustomerAIKeyException(message: String) : RuntimeException(message)

/**
 * An agent-graph run that produced nothing; [keyFailure] is what that
 * says about the key it ran on, [modelGone] that the vendor has no such model for the account.
 */
class GraphRunFailedException(message: String, val keyFailure: KeyFailure, val modelGone: Boolean = false) : IllegalStateException(message)

/**
 * Thrown when every candidate customer provider failed for an operation.
 * [failures] holds one "VENDOR/model: reason" entry per attempted provider.
 */
class CustomerAIFailoverException(
    message: String,
    val failures: List<String>
) : RuntimeException(message)

/**
 * Executes a [ResolvedAgent] (a published request-agent graph) for internal
 * flows (titles, personas, memory extraction) — always through the retrieval
 * server's LangGraph runtime (the single execution path for request agents),
 * and on the CUSTOMER's stored vendor keys whenever they have one: customers
 * pay for their own activity. A customer with no key of their own runs on
 * the platform keys of the [platformKeys] pool when their profile says
 * PAYGO, on the keys of their tier (FREE or PAID) and ANY; ADMIN_PANEL
 * accounts run on every platform key, since admin operations are ours to
 * pay for. Anyone else (BYOK, or no class yet) never touches the pool. The
 * class comes from [accounts], the in-process cache the chat path reads.
 *
 * Customer keys run on ONE provider, the customer's primary (their priority-1
 * key, else the key they added first), so the content of a background task
 * never reaches a vendor the customer didn't rank first, and there is no
 * failover to their other keys. The model is the vendor's small default from
 * the request-agent manifest, unless the customer pointed this action at
 * their own agent on that vendor, which keeps its model. A stored model
 * outlives the vendor's: when the vendor says it has no such model, the run
 * goes on with that vendor's default and then the customer's chat model, and
 * the missing one isn't asked for again while [holds] remembers it.
 *
 * Platform keys are picked per vendor, the agent's preferred vendor first,
 * then the manifest's vendors, then any other vendor the pool holds; a key
 * locked to a model runs that model. A key the vendor rejects (401) is
 * marked INVALID and a rate-limited one (429) sits out a cool-down, and the
 * vendor's next key is tried; any other failure — including BLANK output
 * and a parse failure — moves on to the next vendor. A run on a platform
 * key is added to that key's usage in the background.
 * Customer-key candidates run durably (DBOS) when the retrieval server has
 * the durable runtime configured; platform-key candidates always run plain,
 * because the durable path resolves credentials server-side from the
 * customer's stored keys.
 */
class GenerationAgentExecutor(
    private val customerCredentialsService: CustomerCredentialsService,
    private val requestAgentSeeds: RequestAgentSeeds,
    private val platformKeys: PlatformKeyPool,
    private val accounts: CustomerAccountCache,
    private val retrievalServerClient: RetrievalServerClient,
    /** Skips the generation of a PAYGO FREE customer at a FREE cap. */
    private val paygoCaps: PaygoCapService? = null,
    private val keyUsage: PlatformKeyUsageRecorder? = null,
    private val holds: BackgroundRunHolds = BackgroundRunHolds(),
    /** The price a missing model had. */
    private val catalog: ModelCatalogService? = null,
    private val missingModels: MissingModels? = null,
) {

    /**
     * Generate and give back the raw result, degrading gracefully: failures
     * yield empty text (never an error message as text), so callers treat
     * blank output as "no result". Each failure mode is logged distinctly —
     * no-key vs all-providers-failed — never silently.
     */
    suspend fun executeWithCustomerKey(
        agent: ResolvedAgent,
        variables: Map<String, String>,
        customerId: String,
        conversationId: String
    ): AIGenerateResult {
        return try {
            runWithFailover(agent, variables, customerId, agent.requestType.name) { result, _ -> result }
        } catch (e: NoCustomerAIKeyException) {
            logger.warn { "${agent.requestType}: skipped for customer $customerId — ${e.message}" }
            emptyResult()
        } catch (e: CustomerAIFailoverException) {
            logger.warn { "${agent.requestType}: all providers failed for customer $customerId — ${e.failures}" }
            emptyResult()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn(e) { "${agent.requestType}: generation failed for customer $customerId" }
            emptyResult()
        }
    }

    /**
     * Generate and [parse] the response text on the customer's primary
     * provider. A parse failure (e.g. unparseable persona or
     * memory-operations JSON) counts as a provider failure. THROWS ([NoCustomerAIKeyException] /
     * [CustomerAIFailoverException]) when no candidate succeeds, so callers
     * can react.
     */
    suspend fun <T> executeWithCustomerFailover(
        agent: ResolvedAgent,
        variables: Map<String, String>,
        customerId: String,
        conversationId: String,
        operationName: String,
        /** JSON Schema for vendor-enforced structured output — makes [parse] failures near-impossible */
        responseSchema: kotlinx.serialization.json.JsonObject? = null,
        parse: (String) -> T
    ): T = runWithFailover(agent, variables, customerId, operationName, responseSchema) { result, _ -> parse(result.text) }

    /** The provider that answered and what the call used, beside the parsed value. */
    data class FailoverOutcome<T>(
        val value: T,
        val vendor: AIVendor,
        val model: String,
        val inputTokens: Int?,
        val outputTokens: Int?,
        val tokensReadFromCache: Int?,
    )

    /** [executeWithCustomerFailover] that also reports the provider and usage of the successful call. */
    suspend fun <T> executeWithCustomerFailoverDetailed(
        agent: ResolvedAgent,
        variables: Map<String, String>,
        customerId: String,
        conversationId: String,
        operationName: String,
        responseSchema: kotlinx.serialization.json.JsonObject? = null,
        parse: (String) -> T
    ): FailoverOutcome<T> = runWithFailover(agent, variables, customerId, operationName, responseSchema) { result, candidate ->
        FailoverOutcome(
            parse(result.text), candidate.aiVendor, candidate.model,
            result.inputTokens, result.outputTokens, result.tokensReadFromCache
        )
    }

    /**
     * [executeWithCustomerFailoverDetailed] for an action whose model is the
     * customer's own setting: it runs on [model] when the customer holds a
     * key for its vendor (else on their primary provider, as any background
     * task), with the output capped at [maxTokens] instead of the agent's cap.
     * With no [model] it runs on the vendor's low-cost model, since such an
     * action repeats every few turns.
     */
    suspend fun <T> executeDetailedOnModel(
        agent: ResolvedAgent,
        variables: Map<String, String>,
        customerId: String,
        operationName: String,
        responseSchema: kotlinx.serialization.json.JsonObject?,
        model: com.genflowly.models.AIConfig?,
        maxTokens: Int?,
        parse: (String) -> T
    ): FailoverOutcome<T> = runWithFailover(
        agent, variables, customerId, operationName, responseSchema, model, maxTokens,
        defaults = requestAgentSeeds.vendorLowCostModels,
    ) { result, candidate ->
        FailoverOutcome(
            parse(result.text), candidate.aiVendor, candidate.model,
            result.inputTokens, result.outputTokens, result.tokensReadFromCache
        )
    }

    private suspend fun <T> runWithFailover(
        agent: ResolvedAgent,
        variables: Map<String, String>,
        customerId: String,
        operationName: String,
        responseSchema: kotlinx.serialization.json.JsonObject? = null,
        model: com.genflowly.models.AIConfig? = null,
        maxTokens: Int? = null,
        defaults: Map<AIVendor, String> = requestAgentSeeds.vendorDefaultModels,
        transform: (AIGenerateResult, CustomerAIProviderConfig) -> T
    ): T {
        paygoCaps?.requireWithinCaps(customerId)
        val failures = mutableListOf<String>()
        val own = model?.let { chosenModelCandidates(it, customerId, defaults) }
            ?: buildOwnKeyCandidates(agent, customerId, defaults)
        val left = ArrayDeque(own)
        val gone = mutableSetOf<Pair<AIVendor, String>>()
        while (left.isNotEmpty()) {
            val candidate = left.removeFirst()
            if (holds.isModelGone(customerId, candidate.aiVendor, candidate.model)) {
                failures.add("${candidate.aiVendor}/${candidate.model}: the vendor has no such model")
                gone += candidate.aiVendor to candidate.model
            } else {
                when (val outcome = attempt(agent, variables, customerId, operationName, candidate, responseSchema, failures, transform, maxTokens)) {
                    is Outcome.Success -> {
                        noteOwnModel(agent, customerId, candidate, gone)
                        return outcome.value
                    }
                    is Outcome.Failed -> {
                        if (!outcome.modelGone) break
                        gone += candidate.aiVendor to candidate.model
                        holds.modelGone(customerId, candidate.aiVendor, candidate.model)
                    }
                }
            }
            lowCostInsteadOf(candidate, defaults)?.let { left.addFirst(it) }
        }
        if (own.isEmpty()) {
            val tier = platformTier(customerId)
                ?: throw NoCustomerAIKeyException("no valid AI vendor API key stored (operation: $operationName)")
            var attempts = 0
            vendors@ for (vendor in platformVendors(agent, tier)) {
                val tried = mutableSetOf<String>()
                while (attempts < MAX_PLATFORM_ATTEMPTS) {
                    val selection = platformKeys.select(
                        SystemKeyKind.LLM, vendor.toProviderString(), tier, platformModel(agent, vendor, defaults), exclude = tried
                    ) ?: continue@vendors
                    tried += selection.keyId
                    attempts++
                    val candidate = CustomerAIProviderConfig(
                        vendor, selection.model!!, priority = attempts,
                        systemKey = true, platformKeyId = selection.keyId
                    )
                    when (val outcome = attempt(agent, variables, customerId, operationName, candidate, responseSchema, failures, transform, maxTokens)) {
                        is Outcome.Success -> return outcome.value
                        is Outcome.Failed -> when (outcome.keyFailure) {
                            // A step may have run on another key than this one, so a rejected one only sits out a cool-down too.
                            KeyFailure.REJECTED, KeyFailure.RATE_LIMITED -> platformKeys.coolDown(selection.keyId)
                            KeyFailure.OTHER -> continue@vendors
                        }
                    }
                }
            }
            if (attempts == 0) {
                throw NoCustomerAIKeyException("no platform key available (operation: $operationName)")
            }
        }

        throw CustomerAIFailoverException(
            "All ${failures.size} AI provider(s) failed for $operationName: " +
                    failures.joinToString("; "),
            failures = failures
        )
    }

    /** Tells the customer what became of the model that their own [agent] names, when the run that [answered] found out. */
    private suspend fun noteOwnModel(agent: ResolvedAgent, customerId: String, answered: CustomerAIProviderConfig, gone: Set<Pair<AIVendor, String>>) {
        val named = agent.modelPreference?.takeIf { agent.customerOverride } ?: return
        val missing = when {
            named.aiVendor to named.model in gone -> MissingModel(named.aiVendor, named.model, runsOn = answered.model)
            named.aiVendor == answered.aiVendor && named.model == answered.model -> null
            else -> return
        }
        missingModels?.note(customerId, agent, missing)
    }

    private sealed interface Outcome<out T> {
        class Success<T>(val value: T) : Outcome<T>

        class Failed(val keyFailure: KeyFailure, val modelGone: Boolean) : Outcome<Nothing>
    }

    /** One generation on [candidate]; [Outcome.Failed] (with the reason added to [failures]) when it failed. */
    private suspend fun <T> attempt(
        agent: ResolvedAgent,
        variables: Map<String, String>,
        customerId: String,
        operationName: String,
        candidate: CustomerAIProviderConfig,
        responseSchema: kotlinx.serialization.json.JsonObject?,
        failures: MutableList<String>,
        transform: (AIGenerateResult, CustomerAIProviderConfig) -> T,
        maxTokens: Int? = null,
    ): Outcome<T> {
        return try {
            logger.info {
                "[$operationName] Trying provider ${candidate.aiVendor}/${candidate.model} " +
                        "(priority ${candidate.priority}, graph=${agent.graphId}, platformKey=${candidate.platformKeyId})"
            }
            val result = executeGraph(agent, variables, customerId, candidate, responseSchema, maxTokens)
            Outcome.Success(transform(result, candidate))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn(e) {
                "[$operationName] Provider ${candidate.aiVendor}/${candidate.model} failed — trying next"
            }
            failures.add("${candidate.aiVendor}/${candidate.model}: ${e.message}")
            val run = e as? GraphRunFailedException
            Outcome.Failed(run?.keyFailure ?: KeyFailure.OTHER, run?.modelGone == true)
        }
    }

    /**
     * Runs the agent's graph through the retrieval server's LangGraph runtime
     * — the same engine that serves customer chat — so every node (single
     * GENERATION agents included) actually executes there: one template
     * dialect, node-level thinking control, and DBOS durability all apply.
     * A blank response counts as a provider failure and advances failover.
     */
    private suspend fun executeGraph(
        agent: ResolvedAgent,
        variables: Map<String, String>,
        customerId: String,
        candidate: CustomerAIProviderConfig,
        responseSchema: kotlinx.serialization.json.JsonObject?,
        maxTokens: Int? = null,
    ): AIGenerateResult {
        val result = retrievalServerClient.executeAgentGraph(
            graphId = agent.graphId,
            customerId = customerId,
            variables = variables,
            llmProvider = candidate.aiVendor.toProviderString(),
            llmModel = candidate.model,
            llmMaxTokens = maxTokens ?: agent.maxTokens ?: 4096,
            modelType = EmbeddingConstants.MODEL_TYPE,
            modelName = EmbeddingConstants.MODEL_NAME,
            responseSchema = responseSchema,
            requestSource = agent.requestType.name.lowercase(),
            // Durable execution resolves credentials from the customer's
            // stored keys server-side — meaningless for a system key.
            durable = !candidate.systemKey,
            // The retrieval server resolves a platform key by its id (UA-506).
            platformKeyId = candidate.platformKeyId,
        )
        candidate.platformKeyId?.let { keyId ->
            // Calls the retrieval server ran on keys its own pool picked are on those keys already.
            val other = result.onOtherKeys
            fun share(total: Int?, elsewhere: (ModelUsage) -> Int) = total?.let { (it - other.sumOf(elsewhere)).coerceAtLeast(0) }
            val input = share(result.inputTokens) { it.inputTokens }
            val output = share(result.outputTokens) { it.outputTokens }
            if ((input ?: 0) > 0 || (output ?: 0) > 0) {
                keyUsage?.record(
                    keyId, candidate.aiVendor, candidate.model, input, output,
                    share(result.tokensReadFromCache) { it.tokensReadFromCache },
                    share(result.tokensWrittenToCache) { it.tokensWrittenToCache },
                )
            }
        }
        val text = result.text
        if (text.isNullOrBlank()) {
            throw GraphRunFailedException("agent graph ${agent.graphId} produced no response", result.keyFailure, result.modelGone)
        }
        return AIGenerateResult(
            text = text,
            inputTokens = result.inputTokens,
            outputTokens = result.outputTokens,
            totalTokens = result.totalTokens,
            tokensReadFromCache = result.tokensReadFromCache
        )
    }

    /** [model] on the customer's own key for its vendor, then that vendor's default; null when they hold none. */
    private suspend fun chosenModelCandidates(
        model: com.genflowly.models.AIConfig, customerId: String, defaults: Map<AIVendor, String>,
    ): List<CustomerAIProviderConfig>? {
        if (!customerCredentialsService.hasCustomerApiKey(model.aiVendor, customerId)) {
            logger.warn { "No ${model.aiVendor} key for customer $customerId — the chosen model gives way to the primary provider" }
            return null
        }
        return candidatesOn(model.aiVendor, model.model, defaults[model.aiVendor])
    }

    /** [models] of one [vendor] in the order they're tried: each only when the vendor doesn't have the one before. */
    private fun candidatesOn(vendor: AIVendor, vararg models: String?): List<CustomerAIProviderConfig> =
        models.filterNotNull().distinct().mapIndexed { i, model -> CustomerAIProviderConfig(vendor, model, priority = i + 1) }

    /**
     * The vendor's low-cost model when [gone], by the catalog, cost nearer to it than to the vendor's default
     * (by ratio, input price): a cheap model isn't replaced by one many times its price, nor a strong one by
     * the cheapest. Null otherwise, and when a price is unknown.
     */
    private suspend fun lowCostInsteadOf(gone: CustomerAIProviderConfig, defaults: Map<AIVendor, String>): CustomerAIProviderConfig? {
        val vendor = gone.aiVendor
        val default = defaults[vendor] ?: return null
        val lowCost = requestAgentSeeds.vendorLowCostModels[vendor]?.takeIf { it != default && it != gone.model } ?: return null
        suspend fun price(model: String) = catalog?.getCatalogEntry(vendor, model)?.inputCostPerMTok
        val was = price(gone.model) ?: return null
        val near = was * was < (price(lowCost) ?: return null) * (price(default) ?: return null)
        return if (near) CustomerAIProviderConfig(vendor, lowCost, priority = gone.priority) else null
    }

    private suspend fun buildOwnKeyCandidates(
        agent: ResolvedAgent,
        customerId: String,
        defaults: Map<AIVendor, String>
    ): List<CustomerAIProviderConfig> {
        val primary = customerCredentialsService.getPrimaryProvider(customerId) ?: return emptyList()
        // A SYSTEM agent's model preference names a vendor the customer never
        // chose, so only the customer's own agent can pick the model.
        val ownAgentModel = agent.modelPreference
            ?.takeIf { agent.customerOverride && it.aiVendor == primary.aiVendor }
            ?.model
        val candidates = candidatesOn(primary.aiVendor, ownAgentModel, defaults[primary.aiVendor], primary.chatModel)
        if (candidates.isEmpty()) {
            logger.warn { "${agent.requestType}: primary vendor ${primary.aiVendor} has no model for customer $customerId" }
        }
        return candidates
    }

    /**
     * The platform-key tier a keyless customer runs on, from [accounts] (no
     * read while the cached entry lives): ADMIN_PANEL accounts every key
     * (ANY), PAYGO customers their tier (PAID, else FREE). Null for everyone
     * else — BYOK, no class yet, no profile — so they never run on platform
     * keys.
     */
    private suspend fun platformTier(customerId: String): SystemKeyTier? {
        val account = accounts.accountOf(customerId)
        if (account.adminPanel) return SystemKeyTier.ANY
        if (account.accountClass != AccountClass.PAYGO) return null
        return if (account.tier == AccountTier.PAID) SystemKeyTier.PAID else SystemKeyTier.FREE
    }

    /**
     * The vendors a platform-key run tries, in order: the agent's preferred
     * vendor, the manifest's vendors, then any other vendor the pool holds
     * keys of for [tier].
     */
    private fun platformVendors(agent: ResolvedAgent, tier: SystemKeyTier): List<AIVendor> {
        val pooled = platformKeys.vendors(SystemKeyKind.LLM, tier).toSet()
        return (listOfNotNull(agent.modelPreference?.aiVendor) +
                requestAgentSeeds.vendorDefaultModels.keys +
                pooled.map(AIVendor::of))
            .distinct()
            .filter { it.toProviderString() in pooled }
    }

    /** The model a platform key of [vendor] runs, unless the key is locked to another. */
    private fun platformModel(agent: ResolvedAgent, vendor: AIVendor, defaults: Map<AIVendor, String>): String? =
        agent.modelPreference?.takeIf { agent.customerOverride && it.aiVendor == vendor }?.model
            ?: defaults[vendor]
            ?: agent.modelPreference?.takeIf { it.aiVendor == vendor }?.model

    private companion object {
        /** Keys tried across vendors for one generation on platform keys. */
        const val MAX_PLATFORM_ATTEMPTS = 5
    }

    private fun emptyResult() = AIGenerateResult(
        text = "", inputTokens = null, outputTokens = null, totalTokens = null, tokensReadFromCache = null
    )
}
