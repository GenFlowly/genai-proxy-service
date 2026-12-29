package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_API_KEY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE
import com.genflowly.DynamoDBConstants.USERNAME_LOOKUP_TABLE
import com.genflowly.config.AppConfig
import com.genflowly.di.AppScope
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAccount
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.KeySave
import com.genflowly.service.CustomerAccountAdminService
import com.genflowly.service.CustomerClassBackfill
import com.genflowly.service.CustomerProfileService
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.core.exception.ApiCallTimeoutException
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsResponse
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Customer class and tier on DynamoDB Local: what onboarding writes, the
 * admin change across every profile row of a customer, the lookups behind
 * the Customers page, and the one-time class migration.
 */
@Tag("contract")
class CustomerClassContractTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("CustomerClassContractTest")
    private val profiles = CustomerProfileRepository(ddb, logger)
    private val credentials = CustomerCredentialsRepository(ddb, logger)
    private val appScope = AppScope()
    private val profileService = CustomerProfileService(
        profiles, mockk(relaxed = true), mockk(relaxed = true),
        mockk<AppConfig>(relaxed = true) { every { paygoEnabled } returns true }, mockk(relaxed = true)
    )
    private val admin = CustomerAccountAdminService(profiles, profileService)

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(
            CUSTOMER_PROFILE_TABLE, CUSTOMER_PREFERENCES_TABLE, USERNAME_LOOKUP_TABLE,
            CUSTOMER_API_KEY_TABLE, CUSTOMER_VECTOR_DB_CONFIG_TABLE, CUSTOMER_TOOL_CREDENTIALS_TABLE
        )
    }

    @AfterTest
    fun tearDown() {
        appScope.shutdown()
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private fun putProfile(sub: String, customerId: String, client: String = "REACT_APP", accountClass: String? = null, tier: String? = null) {
        ddb.putItem {
            it.tableName(CUSTOMER_PROFILE_TABLE).item(
                buildMap {
                    put("sub", s(sub))
                    put("client", s(client))
                    put("customerId", s(customerId))
                    accountClass?.let { value -> put("accountClass", s(value)) }
                    tier?.let { value -> put("tier", s(value)) }
                }
            )
        }
    }

    private fun row(sub: String, client: String = "REACT_APP"): Map<String, AttributeValue> =
        ddb.getItem { it.tableName(CUSTOMER_PROFILE_TABLE).key(mapOf("sub" to s(sub), "client" to s(client))) }.item()

    private fun classOf(sub: String, client: String = "REACT_APP") = row(sub, client)["accountClass"]?.s()
    private fun tierOf(sub: String, client: String = "REACT_APP") = row(sub, client)["tier"]?.s()

    /** The row onboarding writes for every vendor before the customer pastes a key: no apiKey. */
    private fun putKeyPlaceholder(customerId: String, vendor: String) {
        ddb.putItem {
            it.tableName(CUSTOMER_API_KEY_TABLE).item(
                mapOf("customerId" to s(customerId), "aiVendor" to s(vendor), "isAPIKeyValid" to AttributeValue.builder().bool(false).build())
            )
        }
    }

    private suspend fun storeKey(customerId: String, vendor: String) =
        credentials.saveCustomerApiKey(customerId, vendor, "ciphertext-$vendor")

    @Test
    fun `onboarding writes PAYGO FREE and the class reads back by customer id`() = runTest {
        profiles.onboardCustomer("auth0|new", "REACT_APP", "CU-new", "new@example.com", "New", null, AccountClass.PAYGO, AccountTier.FREE)
        profiles.onboardCustomer(
            "auth0|staff", "ADMIN_PANEL", "CU-staff", "staff@genflowly.com", "Staff", null,
            AccountClass.PAYGO, AccountTier.PAID
        )

        assertEquals("PAYGO", classOf("auth0|new"))
        assertEquals("FREE", tierOf("auth0|new"))
        assertEquals(CustomerAccount(AccountClass.PAYGO, AccountTier.FREE), profiles.getAccount("CU-new"))
        assertEquals(CustomerAccount(AccountClass.PAYGO, AccountTier.PAID, adminPanel = true), profiles.getAccount("CU-staff"))
        assertNull(profiles.getAccount("CU-nobody"))
    }

    @Test
    fun `onboarding without a class writes neither class nor tier, and reads back unclassified`() = runTest {
        profiles.onboardCustomer("auth0|plain", "REACT_APP", "CU-plain", "plain@example.com", "Plain", null)

        assertTrue(row("auth0|plain").isNotEmpty())
        assertNull(classOf("auth0|plain"))
        assertNull(tierOf("auth0|plain"))
        assertEquals(CustomerAccount.UNCLASSIFIED, profiles.getAccount("CU-plain"))
    }

    @Test
    fun `an admin change reaches every profile row of the customer and no one else's`() = runTest {
        putProfile("auth0|ada", "CU-ada", accountClass = "BYOK")
        putProfile("google|ada", "CU-ada", accountClass = "BYOK")
        putProfile("auth0|grace", "CU-grace", accountClass = "BYOK")

        val paid = admin.setClass("CU-ada", "paygo", "PAID")

        assertEquals(2, paid.updatedRows)
        assertEquals("PAYGO" to "PAID", paid.accountClass to paid.tier)
        listOf("auth0|ada", "google|ada").forEach {
            assertEquals("PAYGO", classOf(it))
            assertEquals("PAID", tierOf(it))
        }
        assertEquals("BYOK", classOf("auth0|grace"))
        assertNull(tierOf("auth0|grace"))

        val byok = admin.setClass("CU-ada", "BYOK", null)
        assertEquals("BYOK" to "PAID", byok.accountClass to byok.tier)
        assertEquals("PAID", tierOf("auth0|ada"))
    }

    @Test
    fun `PAYGO without a tier starts a tierless row on FREE and keeps a stored tier`() = runTest {
        putProfile("auth0|ada", "CU-ada", accountClass = "BYOK")
        putProfile("auth0|grace", "CU-grace", accountClass = "BYOK", tier = "PAID")

        assertEquals("FREE", admin.setClass("CU-ada", "PAYGO", null).tier)
        admin.setClass("CU-grace", "PAYGO", null)

        assertEquals("FREE", tierOf("auth0|ada"))
        assertEquals("PAID", tierOf("auth0|grace"))
    }

    @Test
    fun `a row that holds another customer id is never written`() = runTest {
        putProfile("auth0|ada", "CU-ada", accountClass = "BYOK")

        assertFalse(profiles.setAccountClass("auth0|ada", "REACT_APP", "CU-someone-else", AccountClass.PAYGO, AccountTier.FREE))
        assertFalse(profiles.setAccountClass("auth0|gone", "REACT_APP", "CU-ada", AccountClass.PAYGO, AccountTier.FREE))

        assertEquals("BYOK", classOf("auth0|ada"))
        assertTrue(row("auth0|gone").isEmpty(), "the update created a row")
    }

    @Test
    fun `lookup finds a customer by email, username and id on the real indexes`() = runTest {
        val username = profiles.onboardCustomer(
            "auth0|ada", "REACT_APP", "CUABCDEF012345", "Ada@Example.com", "Ada", null, AccountClass.PAYGO, AccountTier.FREE
        )
        profiles.onboardCustomer("auth0|ada", "ADMIN_PANEL", "CUFEDCBA543210", "ada@example.com", "Ada", null, AccountClass.PAYGO, AccountTier.PAID)

        val byEmail = admin.lookup(" ADA@example.com ").sortedBy { it.customerId }
        val byUsername = admin.lookup(username).single()
        val byId = admin.lookup("cuabcdef012345").single()

        assertEquals(listOf("CUABCDEF012345", "CUFEDCBA543210"), byEmail.map { it.customerId })
        assertEquals(listOf("FREE", "PAID"), byEmail.map { it.tier })
        assertEquals(listOf("REACT_APP"), byEmail.first().clients)
        assertEquals("email", byEmail.first().matchedBy)
        assertEquals("CUABCDEF012345" to "username", byUsername.customerId to byUsername.matchedBy)
        assertEquals("CUABCDEF012345" to "customerId", byId.customerId to byId.matchedBy)
        assertEquals("PAYGO", byId.accountClass)
        assertEquals(emptyList(), admin.lookup("nobody-here"))
    }

    @Test
    fun `a stored key reads as a key and an onboarding placeholder does not`() = runTest {
        AIVENDORS.forEach { putKeyPlaceholder("CU-placeholder", it) }
        AIVENDORS.forEach { putKeyPlaceholder("CU-keyed", it) }
        storeKey("CU-keyed", "XAI")
        storeKey("CU-voyage", "VOYAGE")

        assertFalse(credentials.hasStoredVendorKey("CU-placeholder"))
        assertTrue(credentials.hasStoredVendorKey("CU-keyed"))
        assertTrue(credentials.hasStoredVendorKey("CU-voyage"))
        assertFalse(credentials.hasStoredVendorKey("CU-none"))
    }

    @Test
    fun `a staged key is no key until it is promoted, and the staging item then goes`() = runTest {
        // UA-507: the key sits in `<vendor>#PENDING` while the vendor checks it.
        credentials.saveStagedApiKey("CU-staging", "OPENAI", "ciphertext-new")

        assertFalse(credentials.hasStoredVendorKey("CU-staging"))
        assertTrue(credentials.getCustomerVendorItems("CU-staging").none { it["aiVendor"]?.s()?.endsWith("#PENDING") == true })
        assertNull(credentials.getCustomerApiKey("OPENAI", "CU-staging"))

        assertNull(credentials.promoteStagedApiKey("CU-staging", "OPENAI", "ciphertext-of-another-save"))
        assertFalse(credentials.hasStoredVendorKey("CU-staging"))
        assertTrue(credentials.promoteStagedApiKey("CU-staging", "OPENAI", "ciphertext-new") is KeySave.Saved)

        assertTrue(credentials.hasStoredVendorKey("CU-staging"))
        assertEquals("ciphertext-new", credentials.getCustomerApiKey("OPENAI", "CU-staging"))
        val staged = ddb.getItem {
            it.tableName(CUSTOMER_API_KEY_TABLE).key(mapOf("customerId" to s("CU-staging"), "aiVendor" to s("OPENAI#PENDING")))
        }.item()
        assertTrue(staged.isNullOrEmpty())
        assertNull(credentials.promoteStagedApiKey("CU-staging", "OPENAI", "ciphertext-new"))

        // A refused key's staging item is removed and leaves no key behind.
        credentials.saveStagedApiKey("CU-refused", "VOYAGE", "ciphertext-bad")
        assertFalse(credentials.deleteStagedApiKey("CU-refused", "VOYAGE", "ciphertext-of-another-save"))
        assertTrue(credentials.deleteStagedApiKey("CU-refused", "VOYAGE", "ciphertext-bad"))
        assertFalse(credentials.hasStoredVendorKey("CU-refused"))
    }

    @Test
    fun `a key that is being checked when it is removed is never stored, alone or with all others`() = runTest {
        for (customerId in listOf("CU-all", "CU-one")) {
            credentials.saveCustomerApiKey(customerId, "OPENAI", "ciphertext-old")
            // One takes the place of a stored key, the other is that vendor's first.
            for (vendor in listOf("OPENAI", "HUGGINGFACE")) {
                credentials.saveStagedApiKey(customerId, vendor, "ciphertext-new")
                credentials.saveStagedApiKey("$customerId-other", vendor, "ciphertext-new")
            }

            if (customerId == "CU-all") {
                assertEquals(1, credentials.deleteAllCustomerApiKeys(customerId))
            } else {
                for (vendor in listOf("OPENAI", "HUGGINGFACE")) credentials.deleteCustomerApiKey(customerId, vendor)
            }

            for (vendor in listOf("OPENAI", "HUGGINGFACE")) {
                assertNull(credentials.promoteStagedApiKey(customerId, vendor, "ciphertext-new"), "$customerId $vendor")
                assertTrue(credentials.promoteStagedApiKey("$customerId-other", vendor, "ciphertext-new") is KeySave.Saved, "another account's")
            }
            assertFalse(credentials.hasStoredVendorKey(customerId))
        }
    }

    @Test
    fun `a key that is removed while it is being stored is gone, whichever comes first`() = runTest {
        val removals = mapOf<String, suspend (String) -> Unit>(
            "alone" to { credentials.deleteCustomerApiKey(it, "OPENAI") },
            "with all others" to { credentials.deleteAllCustomerApiKeys(it) },
        )
        for ((how, remove) in removals) for (stored in listOf(null, "ciphertext-old")) for (moment in 0..5) {
            val customerId = "CU-$how-$stored-$moment"
            stored?.let { credentials.saveCustomerApiKey(customerId, "OPENAI", it) }
            credentials.saveStagedApiKey(customerId, "OPENAI", "ciphertext-new")
            var call = 0
            fun atItsMoment() { if (call++ == moment) runBlocking { remove(customerId) } }
            // Between any two calls of the promotion, whatever calls it makes.
            val server = object : DynamoDbClient by ddb {
                override fun getItem(request: GetItemRequest) = ddb.getItem(request).also { atItsMoment() }
                override fun updateItem(request: UpdateItemRequest) = ddb.updateItem(request).also { atItsMoment() }
                override fun deleteItem(request: DeleteItemRequest) = ddb.deleteItem(request).also { atItsMoment() }
                override fun transactWriteItems(request: TransactWriteItemsRequest) = ddb.transactWriteItems(request).also { atItsMoment() }
            }
            CustomerCredentialsRepository(server, logger).promoteStagedApiKey(customerId, "OPENAI", "ciphertext-new")
            if (call <= moment) break
            assertFalse(credentials.hasStoredVendorKey(customerId), "$customerId")
            assertNull(credentials.promoteStagedApiKey(customerId, "OPENAI", "ciphertext-new"), "$customerId")
        }
    }

    @Test
    fun `a checked key that can't be stored doesn't stay behind`() = runTest {
        credentials.saveCustomerApiKey("CU-kept", "OPENAI", "ciphertext-old")
        credentials.saveStagedApiKey("CU-kept", "OPENAI", "ciphertext-new")
        assertEquals(KeySave.AnotherKey, credentials.promoteStagedApiKey("CU-kept", "OPENAI", "ciphertext-new", known = "none"))
        assertEquals("ciphertext-old", credentials.getCustomerApiKey("OPENAI", "CU-kept"))
        assertFalse(credentials.deleteStagedApiKey("CU-kept", "OPENAI", "ciphertext-new"))

        // The write is given up on, and arrives afterwards.
        credentials.saveStagedApiKey("CU-kept", "OPENAI", "ciphertext-new")
        lateinit var late: TransactWriteItemsRequest
        val silent = object : DynamoDbClient by ddb {
            override fun getItem(request: GetItemRequest) = ddb.getItem(request)
            override fun deleteItem(request: DeleteItemRequest) = ddb.deleteItem(request)
            override fun transactWriteItems(request: TransactWriteItemsRequest): TransactWriteItemsResponse {
                late = request
                throw ApiCallTimeoutException.create(1)
            }
        }
        assertFailsWith<ApiCallTimeoutException> { CustomerCredentialsRepository(silent, logger).promoteStagedApiKey("CU-kept", "OPENAI", "ciphertext-new") }
        assertFailsWith<TransactionCanceledException> { ddb.transactWriteItems(late) }
        assertEquals("ciphertext-old", credentials.getCustomerApiKey("OPENAI", "CU-kept"))
    }

    @Test
    fun `the migration makes keyed customers BYOK, the rest PAYGO, and leaves classed rows alone`() = runTest {
        // Keyless: only the placeholders onboarding writes.
        putProfile("auth0|free", "CU-free")
        AIVENDORS.forEach { putKeyPlaceholder("CU-free", it) }
        // One LLM key among placeholders, on two profile rows.
        putProfile("auth0|keyed", "CU-keyed")
        putProfile("google|keyed", "CU-keyed")
        AIVENDORS.forEach { putKeyPlaceholder("CU-keyed", it) }
        storeKey("CU-keyed", "CLAUDE")
        // An embedding key only.
        putProfile("auth0|voyage", "CU-voyage")
        storeKey("CU-voyage", "VOYAGE")
        // Their own vector DB only.
        putProfile("auth0|zilliz", "CU-zilliz")
        credentials.saveCustomerVectorDBConfig("CU-zilliz", "Zilliz", "endpoint-ciphertext", "token-ciphertext")
        // Their own web search key, and someone with web search settings but no key.
        putProfile("auth0|search", "CU-search")
        credentials.saveCustomerToolCredentials("CU-search", "WEB_SEARCH", "api_key", "credentials-ciphertext")
        putProfile("auth0|settings", "CU-settings")
        credentials.saveCustomerToolCredentials("CU-settings", "WEB_SEARCH", "api_key", null, settingsJson = """{"max":3}""")
        // A keyless admin-panel account.
        putProfile("auth0|staff", "CU-staff", client = "ADMIN_PANEL")
        // Already classed: an admin made a keyed customer PAYGO PAID; never touched.
        putProfile("auth0|chosen", "CU-chosen", accountClass = "PAYGO", tier = "PAID")
        storeKey("CU-chosen", "OPENAI")

        val result = CustomerClassBackfill(profiles, credentials, appScope, CustomerClassBackfill.Mode.APPLY).run()

        assertEquals(CustomerClassBackfill.Result(alreadyDone = false, scanned = 8, byok = 5, paygo = 3, skipped = 0), result)
        listOf("auth0|keyed", "google|keyed", "auth0|voyage", "auth0|zilliz", "auth0|search").forEach {
            assertEquals("BYOK", classOf(it), it)
            assertNull(tierOf(it), it)
        }
        assertEquals("PAYGO" to "FREE", classOf("auth0|free") to tierOf("auth0|free"))
        assertEquals("PAYGO" to "FREE", classOf("auth0|settings") to tierOf("auth0|settings"))
        assertEquals("PAYGO" to "PAID", classOf("auth0|staff", "ADMIN_PANEL") to tierOf("auth0|staff", "ADMIN_PANEL"))
        assertEquals("PAYGO" to "PAID", classOf("auth0|chosen") to tierOf("auth0|chosen"))
        assertTrue(profiles.isCustomerClassBackfillDone())

        putProfile("auth0|late", "CU-late")
        assertEquals(CustomerClassBackfill.Result(alreadyDone = true), CustomerClassBackfill(profiles, credentials, appScope, CustomerClassBackfill.Mode.APPLY).run())
        assertNull(classOf("auth0|late"))
    }

    @Test
    fun `a dry run counts what it would write and writes nothing`() = runTest {
        putProfile("auth0|free", "CU-free")
        putProfile("auth0|keyed", "CU-keyed")
        storeKey("CU-keyed", "OPENAI")

        val result = CustomerClassBackfill(profiles, credentials, appScope, CustomerClassBackfill.Mode.DRY_RUN).run()

        assertEquals(CustomerClassBackfill.Result(alreadyDone = false, scanned = 2, byok = 1, paygo = 1), result)
        assertNull(classOf("auth0|free"))
        assertNull(classOf("auth0|keyed"))
        assertFalse(profiles.isCustomerClassBackfillDone())
    }

    @Test
    fun `the first class is never written over one set meanwhile`() = runTest {
        putProfile("auth0|ada", "CU-ada", accountClass = "BYOK")

        assertFalse(profiles.setInitialAccountClass("auth0|ada", "REACT_APP", AccountClass.PAYGO, AccountTier.FREE))
        assertFalse(profiles.setInitialAccountClass("auth0|gone", "REACT_APP", AccountClass.PAYGO, AccountTier.FREE))

        assertEquals("BYOK", classOf("auth0|ada"))
        assertTrue(row("auth0|gone").isEmpty())
    }

    private companion object {
        val AIVENDORS = listOf("OPENAI", "CLAUDE", "GEMINI", "XAI", "DEEPSEEK", "MISTRAL")
    }
}
