package com.genflowly.service

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.AgentOutputFormat
import com.genflowly.models.CustomerAccount
import com.genflowly.models.ModelCatalogEntry
import com.genflowly.models.PrimaryAIProvider
import com.genflowly.models.RequestType
import com.genflowly.models.MissingModel
import com.genflowly.models.ResolvedAgent
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.models.retrieval.RetrievalResult
import com.genflowly.repository.CustomerProfileRepository
import io.mockk.MockKMatcherScope
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertFailsWith

/**
 * The single execution path for request agents: every candidate attempt runs
 * the published graph on the retrieval server. Pinned here:
 *
 *  * customer keys run on ONE provider, the primary, with its own key and the
 *    vendor's small default model: background content never reaches a
 *    vendor the customer didn't rank first, whatever the agent prefers
 *  * no failover to the customer's other keys: a failure, BLANK output (the
 *    defect that silently killed memory extraction) or a parse failure ends
 *    the attempt
 *  * the customer's own agent keeps its model on the primary vendor
 *  * customer-key candidates run durable; the admin-panel platform-key
 *    fallback runs plain (durable resolves creds from the customer's stored keys)
 *  * keyless non-admin customers degrade to empty output, never platform keys,
 *    unless their profile says PAYGO: then the pool's keys of their tier, a
 *    401 marking the key INVALID and a 429 cooling it down, the next key tried
 */
class GenerationAgentExecutorTest {

    private val credentials = mockk<CustomerCredentialsService>()
    private val keyTable = FakeSystemKeyTable()
    private val kms = mockk<com.genflowly.providers.KMSProvider> {
    }
    private val pool = PlatformKeyPool(keyTable.repository, com.genflowly.di.AppScope())
    private val keyUsage = mockk<PlatformKeyUsageRecorder>(relaxed = true)
    private val profiles = mockk<CustomerProfileRepository> {
        coEvery { getAccount(any()) } returns null
    }
    private val accounts = CustomerAccountCache(profiles, paygoEnabled = true)
    private val retrievalClient = mockk<com.genflowly.providers.RetrievalServerClient>()
    private val holds = BackgroundRunHolds()

    /** The catalog's input prices per million tokens. */
    private val prices = mapOf("gpt-5-nano" to 0.05, "gpt-5.4-nano" to 0.2, "gpt-4o" to 2.5, "gpt-5.6-sol" to 4.0, "gpt-4" to 30.0)
    private val catalog = mockk<ModelCatalogService> {
        coEvery { getCatalogEntry(any(), any()) } answers {
            prices[secondArg<String>()]?.let { ModelCatalogEntry(secondArg(), null, null, inputCostPerMTok = it) }
        }
    }
    private val missingModels = mockk<MissingModels>(relaxed = true)
    private val executor =
        GenerationAgentExecutor(
            credentials, RequestAgentSeeds(), pool, accounts, retrievalClient, keyUsage = keyUsage, holds = holds, catalog = catalog,
            missingModels = missingModels,
        )

    private fun agent(
        modelPreference: AIConfig? = AIConfig(AIVendor.OPENAI, "gpt-5"),
        customerOverride: Boolean = false
    ) = ResolvedAgent(
        requestType = RequestType.NOTE_TITLE,
        mapKey = "k",
        graphId = "GRP1",
        outputFormat = AgentOutputFormat.TEXT,
        modelPreference = modelPreference,
        maxTokens = 2000,
        customerOverride = customerOverride
    )

    private fun graphResult(text: String?) = RetrievalResult(
        text = text, inputTokens = 1, outputTokens = 2, totalTokens = 3, tokensReadFromCache = null
    )

    private fun primary(vendor: AIVendor, chatModel: String? = "chat-model") {
        coEvery { credentials.getPrimaryProvider("CU1") } returns PrimaryAIProvider(vendor, chatModel)
    }

    private suspend fun MockKMatcherScope.graphCalls() = retrievalClient.executeAgentGraph(
        any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any()
    )

    @Test
    fun `runs on the primary provider's small model with its own key, whatever the agent prefers`() = runTest {
        primary(AIVendor.CLAUDE, chatModel = "claude-opus-4-1")
        coEvery {
            retrievalClient.executeAgentGraph(
                graphId = "GRP1", customerId = "CU1", variables = any(),
                llmProvider = "anthropic", llmModel = "claude-haiku-4-5", llmMaxTokens = 2000,
                modelType = any(), modelName = any(), responseSchema = any(),
                requestSource = "note_title", durable = true
            )
        } returns graphResult("A Title")

        val out = executor.executeWithCustomerKey(
            agent = agent(AIConfig(AIVendor.OPENAI, "gpt-5")),
            variables = mapOf("noteContent" to "..."),
            customerId = "CU1",
            conversationId = "note-title-generation"
        )

        assertEquals("A Title", out.text)
        coVerify(exactly = 1) { graphCalls() }
    }

    @Test
    fun `a failing primary is not retried on another vendor`() = runTest {
        primary(AIVendor.CLAUDE)
        coEvery { graphCalls() } throws IllegalStateException("rate limited")

        val e = assertFailsWith<CustomerAIFailoverException> {
            executor.executeWithCustomerFailover(
                agent = agent(), variables = emptyMap(), customerId = "CU1",
                conversationId = "conv", operationName = "test-op"
            ) { it }
        }

        assertEquals(1, e.failures.size)
        coVerify(exactly = 1) { graphCalls() }
    }

    @Test
    fun `blank output counts as a failure and degrades to empty text`() = runTest {
        primary(AIVendor.OPENAI)
        coEvery { graphCalls() } returns graphResult("")

        val out = executor.executeWithCustomerKey(
            agent = agent(), variables = emptyMap(), customerId = "CU1", conversationId = "conv"
        )

        assertEquals("", out.text)
        coVerify(exactly = 1) { graphCalls() }
    }

    @Test
    fun `a parse failure counts as a provider failure`() = runTest {
        primary(AIVendor.OPENAI)
        coEvery { graphCalls() } returns graphResult("bad")

        assertFailsWith<CustomerAIFailoverException> {
            executor.executeWithCustomerFailover(
                agent = agent(), variables = emptyMap(), customerId = "CU1",
                conversationId = "conv", operationName = "test-op"
            ) { text -> if (text == "bad") throw IllegalStateException("unparseable") else text }
        }
    }

    @Test
    fun `the customer's own agent keeps its model on the primary vendor`() = runTest {
        primary(AIVendor.CLAUDE)
        coEvery {
            retrievalClient.executeAgentGraph(
                graphId = any(), customerId = any(), variables = any(), llmProvider = "anthropic", llmModel = "claude-sonnet-4-5", llmMaxTokens = any(),
                modelType = any(), modelName = any(), responseSchema = any(),
                requestSource = any(), durable = any()
            )
        } returns graphResult("ok")

        val out = executor.executeWithCustomerKey(
            agent = agent(AIConfig(AIVendor.CLAUDE, "claude-sonnet-4-5"), customerOverride = true),
            variables = emptyMap(), customerId = "CU1", conversationId = "conv"
        )

        assertEquals("ok", out.text)
    }

    @Test
    fun `the customer's own agent on another vendor still runs on the primary`() = runTest {
        primary(AIVendor.CLAUDE)
        coEvery {
            retrievalClient.executeAgentGraph(
                graphId = any(), customerId = any(), variables = any(), llmProvider = "anthropic", llmModel = "claude-haiku-4-5", llmMaxTokens = any(),
                modelType = any(), modelName = any(), responseSchema = any(),
                requestSource = any(), durable = any()
            )
        } returns graphResult("ok")

        val out = executor.executeWithCustomerKey(
            agent = agent(AIConfig(AIVendor.OPENAI, "gpt-5"), customerOverride = true),
            variables = emptyMap(), customerId = "CU1", conversationId = "conv"
        )

        assertEquals("ok", out.text)
    }

    /** The vendor has none of [gone]; every other model answers. Gives the models asked for, in order. */
    private fun vendorWithout(vararg gone: String): List<String> {
        val asked = mutableListOf<String>()
        coEvery { graphCalls() } coAnswers {
            val model = arg<String>(4).also(asked::add)
            if (model in gone) RetrievalResult(null, null, null, null, null, failure = "404", modelGone = true) else graphResult(model)
        }
        return asked
    }

    private suspend fun run(agent: ResolvedAgent, customerId: String = "CU1") = executor.executeWithCustomerKey(
        agent = agent, variables = emptyMap(), customerId = customerId, conversationId = "conv"
    ).text

    @Test
    fun `an own agent whose model the vendor retired runs on that vendor's default, and the retired one is asked for once`() = runTest {
        primary(AIVendor.OPENAI)
        val asked = vendorWithout("gpt-4")
        val forked = agent(AIConfig(AIVendor.OPENAI, "gpt-4"), customerOverride = true)

        assertEquals("gpt-5.6-sol", run(forked))
        assertEquals("gpt-5.6-sol", run(forked))

        assertEquals(listOf("gpt-4", "gpt-5.6-sol", "gpt-5.6-sol"), asked)
    }

    @Test
    fun `the customer is told which model their own agent misses and which runs, until it answers again`() = runTest {
        primary(AIVendor.OPENAI)
        vendorWithout("gpt-4")
        val forked = agent(AIConfig(AIVendor.OPENAI, "gpt-4"), customerOverride = true)
        val missing = MissingModel(AIVendor.OPENAI, "gpt-4", runsOn = "gpt-5.6-sol")

        run(forked)
        run(forked)
        coVerify(exactly = 2) { missingModels.note("CU1", forked, missing) }

        vendorWithout()
        holds.forget("CU1")
        run(forked)
        coVerify(exactly = 1) { missingModels.note("CU1", forked, null) }
    }

    @Test
    fun `nobody is told of a System agent's model, nor of a run that didn't try the agent's`() = runTest {
        primary(AIVendor.OPENAI)
        vendorWithout("gpt-5.6-sol")
        run(agent())
        primary(AIVendor.CLAUDE)
        run(agent(AIConfig(AIVendor.OPENAI, "gpt-4"), customerOverride = true))
        coVerify(exactly = 0) { missingModels.note(any(), any(), any()) }
    }

    @Test
    fun `when the default is gone too the customer's chat model answers, and with none left no vendor is asked again`() = runTest {
        primary(AIVendor.OPENAI, chatModel = "gpt-6-sol")
        assertEquals("gpt-6-sol", vendorWithout("gpt-5.6-sol").let { run(agent()) })

        val asked = vendorWithout("gpt-5.6-sol", "gpt-6-sol")
        assertEquals("", run(agent()))
        assertEquals("", run(agent()))
        assertEquals(listOf("gpt-6-sol"), asked)
    }

    @Test
    fun `a missing model is replaced by the vendor's model nearer to it in price`() = runTest {
        primary(AIVendor.OPENAI)
        fun forked(model: String) = agent(AIConfig(AIVendor.OPENAI, model), customerOverride = true)
        vendorWithout("gpt-5-nano", "gpt-4o", "gpt-4", "no-price")

        assertEquals("gpt-5.4-nano", run(forked("gpt-5-nano")))
        assertEquals("gpt-5.4-nano", run(forked("gpt-5-nano")), "also when it's known to be missing")
        assertEquals("gpt-5.6-sol", run(forked("gpt-4o")))
        assertEquals("gpt-5.6-sol", run(forked("gpt-4")))
        assertEquals("gpt-5.6-sol", run(forked("no-price")))
    }

    @Test
    fun `without the low-cost model too, the default answers`() = runTest {
        primary(AIVendor.OPENAI)
        val asked = vendorWithout("gpt-5-nano", "gpt-5.4-nano")

        assertEquals("gpt-5.6-sol", run(agent(AIConfig(AIVendor.OPENAI, "gpt-5-nano"), customerOverride = true)))
        assertEquals(listOf("gpt-5-nano", "gpt-5.4-nano", "gpt-5.6-sol"), asked)
    }

    @Test
    fun `a missing model is asked for again once the customer saved a key, by that customer only`() = runTest {
        primary(AIVendor.OPENAI)
        val forked = agent(AIConfig(AIVendor.OPENAI, "gpt-4"), customerOverride = true)
        vendorWithout("gpt-4")
        run(forked)

        vendorWithout()
        holds.forget("CU2")
        assertEquals("gpt-5.6-sol", run(forked))
        holds.forget("CU1")
        assertEquals("gpt-4", run(forked))
    }

    @Test
    fun `a model one account doesn't have is still asked for by another`() = runTest {
        primary(AIVendor.OPENAI)
        coEvery { credentials.getPrimaryProvider("CU2") } returns PrimaryAIProvider(AIVendor.OPENAI, null)
        val forked = agent(AIConfig(AIVendor.OPENAI, "gpt-4"), customerOverride = true)
        vendorWithout("gpt-4")
        run(forked)

        vendorWithout()
        assertEquals("gpt-4", run(forked, "CU2"))
        assertEquals("gpt-5.6-sol", run(forked))
    }

    @Test
    fun `an own agent's model that fails for another reason isn't replaced`() = runTest {
        primary(AIVendor.OPENAI)
        coEvery { graphCalls() } returns RetrievalResult(null, null, null, null, null, failure = "429 rate limit")

        assertEquals("", run(agent(AIConfig(AIVendor.OPENAI, "gpt-4"), customerOverride = true)))
        coVerify(exactly = 1) { graphCalls() }
    }

    @Test
    fun `a chosen model that is gone gives way to its own vendor's low-cost model, never to another vendor`() = runTest {
        coEvery { credentials.hasCustomerApiKey(AIVendor.OPENAI, "CU1") } returns true
        val asked = vendorWithout("gpt-4")

        val out = executor.executeDetailedOnModel(
            agent = agent(), variables = emptyMap(), customerId = "CU1", operationName = "op", responseSchema = null,
            model = AIConfig(AIVendor.OPENAI, "gpt-4"), maxTokens = 100,
        ) { it }

        assertEquals(AIVendor.OPENAI to "gpt-5.4-nano", out.vendor to out.model)
        assertEquals(listOf("gpt-4", "gpt-5.4-nano"), asked)
    }

    @Test
    fun `a vendor without a small default runs on the customer's chat model`() = runTest {
        primary(AIVendor.of("groq"), chatModel = "llama-3.3-70b-versatile")
        coEvery {
            retrievalClient.executeAgentGraph(
                graphId = any(), customerId = any(), variables = any(),
                llmProvider = "groq", llmModel = "llama-3.3-70b-versatile", llmMaxTokens = any(),
                modelType = any(), modelName = any(), responseSchema = any(),
                requestSource = any(), durable = any()
            )
        } returns graphResult("ok")

        val out = executor.executeWithCustomerKey(
            agent = agent(), variables = emptyMap(), customerId = "CU1", conversationId = "conv"
        )

        assertEquals("ok", out.text)
    }

    @Test
    fun `an action on the customer's own model setting, left unset, runs on the primary vendor's low-cost model`() = runTest {
        primary(AIVendor.OPENAI, chatModel = "gpt-5.6-sol")
        coEvery {
            retrievalClient.executeAgentGraph(
                graphId = any(), customerId = any(), variables = any(),
                llmProvider = "openai", llmModel = "gpt-5.4-nano", llmMaxTokens = 900,
                modelType = any(), modelName = any(), responseSchema = any(),
                requestSource = any(), durable = any()
            )
        } returns graphResult("ok")

        val out = executor.executeDetailedOnModel(
            agent = agent(AIConfig(AIVendor.OPENAI, "gpt-5.6-sol")), variables = emptyMap(), customerId = "CU1",
            operationName = "context_snapshot", responseSchema = null, model = null, maxTokens = 900
        ) { it }

        assertEquals("gpt-5.4-nano", out.model)
        assertEquals("ok", out.value)
    }

    @Test
    fun `an action on the customer's own model setting runs on the chosen model with that vendor's key`() = runTest {
        primary(AIVendor.OPENAI)
        coEvery { credentials.hasCustomerApiKey(AIVendor.GEMINI, "CU1") } returns true
        coEvery {
            retrievalClient.executeAgentGraph(
                graphId = any(), customerId = any(), variables = any(),
                llmProvider = "gemini", llmModel = "gemini-2.5-flash", llmMaxTokens = any(),
                modelType = any(), modelName = any(), responseSchema = any(),
                requestSource = any(), durable = any()
            )
        } returns graphResult("ok")

        val out = executor.executeDetailedOnModel(
            agent = agent(), variables = emptyMap(), customerId = "CU1", operationName = "context_snapshot",
            responseSchema = null, model = AIConfig(AIVendor.GEMINI, "gemini-2.5-flash"), maxTokens = null
        ) { it }

        assertEquals(AIVendor.GEMINI, out.vendor)
        assertEquals("gemini-2.5-flash", out.model)
    }

    @Test
    fun `a primary with no known model degrades to empty output`() = runTest {
        primary(AIVendor.of("groq"), chatModel = null)

        val out = executor.executeWithCustomerKey(
            agent = agent(), variables = emptyMap(), customerId = "CU1", conversationId = "conv"
        )

        assertEquals("", out.text)
        coVerify(exactly = 0) { graphCalls() }
    }

    private fun paygo(customerId: String, tier: String?, accountClass: String = "PAYGO") {
        coEvery { credentials.getPrimaryProvider(customerId) } returns null
        coEvery { profiles.getAccount(customerId) } returns CustomerAccount.fromStored(accountClass, tier)
    }

    private fun graphFailure(failure: String) = RetrievalResult(
        text = null, inputTokens = null, outputTokens = null, totalTokens = null, tokensReadFromCache = null, failure = failure
    )

    /** The platform key the last run was on, by id; null for the customer's own key. No key travels (UA-508). */
    private suspend fun keyUsed(): String? {
        val keyIds = mutableListOf<String?>()
        coVerify { retrievalClient.executeAgentGraph(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), captureNullable(keyIds)) }
        return keyIds.lastOrNull()
    }

    private suspend fun platformKey(
        keyId: String,
        vendor: String = "openai",
        tier: SystemKeyTier = SystemKeyTier.ANY,
        lockedModel: String? = null,
    ) {
        keyTable.rows[keyId] = SystemApiKey(
            keyId = keyId, kind = SystemKeyKind.LLM, aiVendor = vendor, label = keyId, keyLast4 = "-key",
            encryptedKey = "cipher:$keyId-key", tier = tier, status = SystemKeyStatus.ACTIVE, lockedModel = lockedModel,
        )
        pool.refresh()
    }

    @Test
    fun `keyless non-admin customers degrade to empty output, never platform keys`() = runTest {
        platformKey("SAK1")
        coEvery { credentials.getPrimaryProvider("CU1") } returns null

        val out = executor.executeWithCustomerKey(
            agent = agent(), variables = emptyMap(), customerId = "CU1", conversationId = "conv"
        )

        assertEquals("", out.text)
        coVerify(exactly = 0) { graphCalls() }
    }

    @Test
    fun `admin-panel accounts fall back to platform keys and run NON-durable`() = runTest {
        platformKey("SAK1")
        coEvery { credentials.getPrimaryProvider("ADM1") } returns null
        coEvery { profiles.getAccount("ADM1") } returns CustomerAccount(null, null, adminPanel = true)
        coEvery {
            retrievalClient.executeAgentGraph(
                any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), durable = false, platformKeyId = any()
            )
        } returns graphResult("system ok")

        val out = executor.executeWithCustomerKey(
            agent = agent(), variables = emptyMap(), customerId = "ADM1", conversationId = "conv"
        )

        assertEquals("system ok", out.text)
        coVerify {
            retrievalClient.executeAgentGraph(
                any(), any(), any(), any(), llmModel = "gpt-5.6-sol",
                any(), any(), any(), any(), any(), durable = false, platformKeyId = "SAK1"
            )
        }
    }

    @Test
    fun `a platform key locked to a model runs that model, and other vendors are tried after a failure`() = runTest {
        platformKey("SAK1", lockedModel = "gpt-5-nano")
        platformKey("SAK2", vendor = "anthropic")
        coEvery { credentials.getPrimaryProvider("ADM1") } returns null
        coEvery { profiles.getAccount("ADM1") } returns CustomerAccount(null, null, adminPanel = true)
        coEvery { graphCalls() } returns graphResult("")
        coEvery {
            retrievalClient.executeAgentGraph(
                any(), any(), any(), llmProvider = "anthropic", llmModel = "claude-haiku-4-5",
                any(), any(), any(), any(), any(), durable = false, platformKeyId = any()
            )
        } returns graphResult("from claude")

        val out = executor.executeWithCustomerKey(
            agent = agent(), variables = emptyMap(), customerId = "ADM1", conversationId = "conv"
        )

        assertEquals("from claude", out.text)
        coVerify {
            retrievalClient.executeAgentGraph(
                any(), any(), any(), "openai", "gpt-5-nano",
                any(), any(), any(), any(), any(), durable = false, platformKeyId = "SAK1"
            )
        }
    }

    @Test
    fun `a PAYGO FREE customer runs on FREE or ANY keys, a PAID one on PAID or ANY, and the run is added to the key`() = runTest {
        platformKey("SAKF", tier = SystemKeyTier.FREE)
        platformKey("SAKP", tier = SystemKeyTier.PAID)
        coEvery { graphCalls() } returns graphResult("ok")

        paygo("CU-FREE", "FREE")
        executor.executeWithCustomerKey(agent(), emptyMap(), "CU-FREE", "conv")
        assertEquals("SAKF", keyUsed())

        paygo("CU-PAID", "PAID")
        executor.executeWithCustomerKey(agent(), emptyMap(), "CU-PAID", "conv")
        assertEquals("SAKP", keyUsed())

        paygo("CU-NOTIER", null)
        executor.executeWithCustomerKey(agent(), emptyMap(), "CU-NOTIER", "conv")
        assertEquals("SAKF", keyUsed())

        coVerify { keyUsage.record("SAKF", AIVendor.OPENAI, "gpt-5.6-sol", 1, 2, null, null) }
        coVerify { keyUsage.record("SAKP", AIVendor.OPENAI, "gpt-5.6-sol", 1, 2, null, null) }
    }

    @Test
    fun `the tier comes from the account cache, so two generations of a PAYGO customer read the profile once`() = runTest {
        platformKey("SAKF", tier = SystemKeyTier.FREE)
        paygo("CU-FREE", "FREE")
        coEvery { graphCalls() } returns graphResult("ok")

        executor.executeWithCustomerKey(agent(), emptyMap(), "CU-FREE", "conv")
        executor.executeWithCustomerKey(agent(), emptyMap(), "CU-FREE", "conv")

        coVerify(exactly = 1) { profiles.getAccount("CU-FREE") }
        coVerify(exactly = 0) { profiles.getCustomerProfileByCustomerId(any()) }
        assertEquals("SAKF", keyUsed())
    }

    @Test
    fun `an account the auth path remembered costs no read, and an admin class change is read again`() = runTest {
        platformKey("SAKF", tier = SystemKeyTier.FREE)
        platformKey("SAKP", tier = SystemKeyTier.PAID)
        coEvery { credentials.getPrimaryProvider("CU-SIGNED-IN") } returns null
        coEvery { graphCalls() } returns graphResult("ok")
        accounts.remember("CU-SIGNED-IN", CustomerAccount(AccountClass.PAYGO, AccountTier.FREE))

        executor.executeWithCustomerKey(agent(), emptyMap(), "CU-SIGNED-IN", "conv")
        assertEquals("SAKF", keyUsed())
        coVerify(exactly = 0) { profiles.getAccount(any()) }

        coEvery { profiles.getAccount("CU-SIGNED-IN") } returns CustomerAccount(AccountClass.PAYGO, AccountTier.PAID)
        accounts.forget("CU-SIGNED-IN")
        executor.executeWithCustomerKey(agent(), emptyMap(), "CU-SIGNED-IN", "conv")
        assertEquals("SAKP", keyUsed())
        coVerify(exactly = 1) { profiles.getAccount("CU-SIGNED-IN") }
    }

    @Test
    fun `a helper on a key the retrieval server picked stays off the run's key`() = runTest {
        platformKey("SAKF", tier = SystemKeyTier.FREE)
        coEvery { graphCalls() } returns RetrievalResult(
            text = "ok", inputTokens = 900, outputTokens = 120, totalTokens = 1020,
            tokensReadFromCache = 300, tokensWrittenToCache = 20,
            onOtherKeys = listOf(com.genflowly.models.retrieval.ModelUsage("xai", "grok-4.3", 400, 20, 100, 20)),
        )
        paygo("CU-FREE", "FREE")

        executor.executeWithCustomerKey(agent(), emptyMap(), "CU-FREE", "conv")

        coVerify { keyUsage.record("SAKF", AIVendor.OPENAI, "gpt-5.6-sol", 500, 100, 200, 0) }
    }

    @Test
    fun `with PAYGO off a PAYGO profile runs as BYOK, and the admin panel's own account keeps the pool`() = runTest {
        platformKey("SAKF", tier = SystemKeyTier.FREE)
        platformKey("SAKA", tier = SystemKeyTier.ANY)
        coEvery { graphCalls() } returns graphResult("ok")
        val off = GenerationAgentExecutor(credentials, RequestAgentSeeds(), pool, CustomerAccountCache(profiles), retrievalClient, keyUsage = keyUsage)
        paygo("CU-FREE", "FREE")
        paygo("CU-PAID", "PAID")

        assertEquals("", off.executeWithCustomerKey(agent(), emptyMap(), "CU-FREE", "conv").text)
        assertEquals("", off.executeWithCustomerKey(agent(), emptyMap(), "CU-PAID", "conv").text)
        coVerify(exactly = 0) { graphCalls() }

        coEvery { credentials.getPrimaryProvider("ADM1") } returns null
        coEvery { profiles.getAccount("ADM1") } returns CustomerAccount(AccountClass.PAYGO, AccountTier.PAID, adminPanel = true)
        assertEquals("ok", off.executeWithCustomerKey(agent(), emptyMap(), "ADM1", "conv").text)
        assertEquals("SAKA", keyUsed())
    }

    @Test
    fun `BYOK customers and profiles without a class never touch the pool`() = runTest {
        platformKey("SAK1")
        paygo("CU-BYOK", "FREE", accountClass = "BYOK")
        coEvery { profiles.getAccount("CU-NONE") } returns CustomerAccount.UNCLASSIFIED
        coEvery { credentials.getPrimaryProvider("CU-NONE") } returns null

        assertEquals("", executor.executeWithCustomerKey(agent(), emptyMap(), "CU-BYOK", "conv").text)
        assertEquals("", executor.executeWithCustomerKey(agent(), emptyMap(), "CU-NONE", "conv").text)
        coVerify(exactly = 0) { graphCalls() }
    }

    @Test
    fun `a PAYGO customer's own key still wins`() = runTest {
        platformKey("SAK1")
        primary(AIVendor.OPENAI)
        coEvery { profiles.getAccount("CU1") } returns CustomerAccount(AccountClass.PAYGO, null)
        coEvery { graphCalls() } returns graphResult("ok")

        executor.executeWithCustomerKey(agent(), emptyMap(), "CU1", "conv")

        assertNull(keyUsed())
        coVerify(exactly = 0) { keyUsage.record(any(), any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `after a rejected key the vendor's next key answers, and the first is not marked, since a step may have run on another`() = runTest {
        platformKey("SAKA", tier = SystemKeyTier.FREE)
        platformKey("SAKB", tier = SystemKeyTier.FREE)
        paygo("CU1", "FREE")
        coEvery { graphCalls() } returns graphFailure("500 Graph error: AuthenticationError: Error code: 401 - invalid api key")
        coEvery {
            retrievalClient.executeAgentGraph(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), "SAKB")
        } returns graphResult("from B")

        assertEquals("from B", executor.executeWithCustomerKey(agent(), emptyMap(), "CU1", "conv").text)
        kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) { kotlinx.coroutines.delay(200) }

        assertEquals(SystemKeyStatus.ACTIVE, keyTable.rows.getValue("SAKA").status)
        assertEquals("SAKB", pool.select(SystemKeyKind.LLM, "openai", SystemKeyTier.FREE, "gpt-5")?.keyId, "it sits out a cool-down")
        assertEquals(SystemKeyStatus.ACTIVE, keyTable.rows.getValue("SAKB").status)
    }

    @Test
    fun `the engine's word about the key decides, not only an error text`() = runTest {
        for (said in listOf(KeyFailure.REJECTED, KeyFailure.RATE_LIMITED)) {
            platformKey("SAKA", tier = SystemKeyTier.FREE)
            platformKey("SAKB", tier = SystemKeyTier.FREE)
            paygo("CU1", "FREE")
            coEvery { graphCalls() } returns graphFailure("500 ENGINE_GRAPH_FAILED").copy(keyFailure = said)
            coEvery {
                retrievalClient.executeAgentGraph(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), "SAKB")
            } returns graphResult("from B")

            assertEquals("from B", executor.executeWithCustomerKey(agent(), emptyMap(), "CU1", "conv").text, "$said")
            kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) { kotlinx.coroutines.delay(200) }
            assertEquals(SystemKeyStatus.ACTIVE, keyTable.rows.getValue("SAKA").status, "$said")
        }
    }

    @Test
    fun `a rate-limited key is skipped for this call and the next, and no key at all degrades to empty`() = runTest {
        platformKey("SAKA")
        platformKey("SAKB")
        paygo("CU1", "PAID")
        coEvery {
            retrievalClient.executeAgentGraph(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), "SAKA")
        } returns graphFailure("RateLimitError: Error code: 429")
        coEvery {
            retrievalClient.executeAgentGraph(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), "SAKB")
        } returns graphResult("from B")

        assertEquals("from B", executor.executeWithCustomerKey(agent(), emptyMap(), "CU1", "conv").text)
        assertEquals("from B", executor.executeWithCustomerKey(agent(), emptyMap(), "CU1", "conv").text)
        coVerify(exactly = 1) {
            retrievalClient.executeAgentGraph(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), "SAKA")
        }
        assertEquals(SystemKeyStatus.ACTIVE, keyTable.rows.getValue("SAKA").status)

        paygo("CU2", "FREE")
        keyTable.rows.clear()
        pool.refresh()
        assertFailsWith<NoCustomerAIKeyException> {
            executor.executeWithCustomerFailover(agent(), emptyMap(), "CU2", "conv", "memory_extraction") { it }
        }
    }
}
