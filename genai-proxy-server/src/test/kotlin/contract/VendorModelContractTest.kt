package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_API_KEY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.di.AppScope
import com.genflowly.messages.refusal
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.service.CustomerCredentialsService
import io.mockk.every
import io.mockk.mockk
import io.mockk.spyk
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.core.exception.ApiCallTimeoutException
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest

/** Changing one provider's model on DynamoDB Local: the other providers' choices stay, whatever else goes wrong or on (UA-882). */
@Tag("contract")
class VendorModelContractTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("VendorModelContractTest")
    private val profiles = CustomerProfileRepository(ddb, logger)
    private val appScope = AppScope()
    private val chosen = listOf(AIConfig(AIVendor.OPENAI, "o-1", maxTokens = 900), AIConfig(AIVendor.GEMINI, "g-1", thinkingLevel = "low"))

    private fun service(client: DynamoDbClient = ddb) = CustomerCredentialsService(
        mockk(relaxed = true), CustomerCredentialsRepository(client, logger), CustomerProfileRepository(client, logger), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), appScope, mockk(relaxed = true), mockk(relaxed = true),
    )

    @BeforeTest
    fun setUp() = runBlocking {
        DynamoDbLocal.recreate(CUSTOMER_API_KEY_TABLE, CUSTOMER_PREFERENCES_TABLE)
        for (customer in listOf(ME, OTHER)) for (vendor in listOf("OPENAI", "GEMINI", "CLAUDE")) CustomerCredentialsRepository(ddb, logger).saveCustomerApiKey(customer, vendor, "enc")
        for (customer in listOf(ME, OTHER)) profiles.savePreferences(customer, chosen, null)
    }

    @AfterTest
    fun tearDown() = appScope.shutdown()

    private suspend fun models(customerId: String = ME) = profiles.getAIConfigPreferences(customerId, consistent = true)?.preferredModels.orEmpty().associateBy { it.aiVendor }

    private suspend fun keyRow() = CustomerCredentialsRepository(ddb, logger).getCustomerVendorItems(ME).single { it["aiVendor"]?.s() == "OPENAI" }

    @Test
    fun `one provider's model changes, and nothing else does`() = runBlocking {
        service().updateVendorConfig(ME, AIVendor.OPENAI, "o-2", 1, "high")
        assertEquals(mapOf(AIVendor.OPENAI to AIConfig(AIVendor.OPENAI, "o-2", 900, "high"), AIVendor.GEMINI to chosen[1]), models())
        assertEquals(chosen.associateBy { it.aiVendor }, models(OTHER), "another customer's stay")

        profiles.savePreferences("CU-new", null, null)
        CustomerCredentialsRepository(ddb, logger).saveCustomerApiKey("CU-new", "GEMINI", "enc")
        service().updateVendorConfig("CU-new", AIVendor.GEMINI, "g-2", 1)
        assertEquals(listOf(AIConfig(AIVendor.GEMINI, "g-2")), models("CU-new").values.toList(), "a first choice")
    }

    @Test
    fun `while the choices can't be read, the change is refused and nothing of it is stored`() = runBlocking {
        val silent = spyk(ddb)
        every { silent.getItem(any<GetItemRequest>()) } answers {
            if (firstArg<GetItemRequest>().tableName() == CUSTOMER_PREFERENCES_TABLE) throw ApiCallTimeoutException.create(1) else ddb.getItem(firstArg<GetItemRequest>())
        }
        every { silent.getItem(any<java.util.function.Consumer<GetItemRequest.Builder>>()) } throws ApiCallTimeoutException.create(1)
        val before = keyRow()

        val failure = assertFailsWith<ApiCallTimeoutException> { service(silent).updateVendorConfig(ME, AIVendor.OPENAI, "o-2", 1) }

        assertEquals("SERVER_BUSY", failure.refusal()?.serverMessage?.name)
        assertEquals(chosen.associateBy { it.aiVendor }, models())
        assertEquals(before, keyRow(), "the key's own row neither")
    }

    @Test
    fun `providers changed at the same time all keep their change`() = runBlocking {
        repeat(5) { round ->
            coroutineScope {
                listOf(AIVendor.OPENAI, AIVendor.GEMINI, AIVendor.CLAUDE).map { vendor ->
                    async(Dispatchers.IO) { service().updateVendorConfig(ME, vendor, "m-$round", 1) }
                }.awaitAll()
            }
            assertEquals(List(3) { "m-$round" }, models().values.map { it.model })
        }
    }

    @Test
    fun `a provider without a key gets no model`() = runBlocking<Unit> {
        assertFailsWith<ConditionalCheckFailedException> { service().updateVendorConfig("CU-none", AIVendor.OPENAI, "x", 1) }
        assertEquals(emptyMap(), models("CU-none"))
    }

    private companion object {
        const val ME = "CU-ada"
        const val OTHER = "CU-mallory"
    }
}
