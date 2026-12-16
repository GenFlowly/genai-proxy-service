package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.di.AppScope
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.service.ProfileEmailLowerBackfill
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The one-time emailLower backfill against DynamoDB Local: what it writes, and that its marker stops a second run. */
@Tag("contract")
class ProfileEmailLowerBackfillContractTest {

    private val ddb = DynamoDbLocal.client
    private val repo = CustomerProfileRepository(ddb, KotlinLogging.logger("ProfileEmailLowerBackfillContractTest"))
    private val appScope = AppScope()
    private val backfill = ProfileEmailLowerBackfill(repo, appScope)

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_PROFILE_TABLE, CUSTOMER_PREFERENCES_TABLE)
    }

    @AfterTest
    fun tearDown() {
        appScope.shutdown()
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private fun putProfile(sub: String, email: String?, emailLower: String? = null) {
        ddb.putItem {
            it.tableName(CUSTOMER_PROFILE_TABLE).item(
                buildMap {
                    put("sub", s(sub))
                    put("client", s("REACT_APP"))
                    put("customerId", s("CU-$sub"))
                    email?.let { value -> put("email", s(value)) }
                    emailLower?.let { value -> put("emailLower", s(value)) }
                }
            )
        }
    }

    private fun emailLower(sub: String): String? =
        ddb.getItem { it.tableName(CUSTOMER_PROFILE_TABLE).key(mapOf("sub" to s(sub), "client" to s("REACT_APP"))) }
            .item()["emailLower"]?.s()

    @Test
    fun `rows with an email get emailLower, the rest are left alone, and lookups find them`() = runTest {
        putProfile("auth0|ada", " Ada@Example.COM")
        putProfile("auth0|empty", "")
        putProfile("auth0|none", null)
        putProfile("auth0|set", "Other@Example.com", emailLower = "kept@example.com")
        (1..450).forEach { putProfile("auth0|bulk-$it", "User$it@Example.com") }

        val result = backfill.run()

        assertEquals(452, result.scanned)
        assertEquals(451, result.updated)
        assertEquals("ada@example.com", emailLower("auth0|ada"))
        assertEquals("user450@example.com", emailLower("auth0|bulk-450"))
        assertNull(emailLower("auth0|empty"))
        assertNull(emailLower("auth0|none"))
        assertEquals("kept@example.com", emailLower("auth0|set"))
        assertEquals(listOf("CU-auth0|ada"), repo.findByEmail("ada@example.com").map { it.customerId })
        assertTrue(repo.isEmailLowerBackfillDone())
    }

    @Test
    fun `the marker stops a second run`() = runTest {
        putProfile("auth0|ada", "Ada@Example.com")
        backfill.run()
        putProfile("auth0|late", "Late@Example.com")

        val second = backfill.run()

        assertEquals(ProfileEmailLowerBackfill.Result(alreadyDone = true), second)
        assertNull(emailLower("auth0|late"))
    }

    @Test
    fun `two instances racing both finish and write each row once`() = runTest {
        (1..50).forEach { putProfile("auth0|u$it", "U$it@Example.com") }
        val other = ProfileEmailLowerBackfill(repo, appScope)

        val results = coroutineScope {
            listOf(async(Dispatchers.IO) { backfill.run() }, async(Dispatchers.IO) { other.run() }).awaitAll()
        }
        repo.markEmailLowerBackfillDone(0)

        assertEquals(50, results.sumOf { it.updated })
        assertTrue(repo.isEmailLowerBackfillDone())
        (1..50).forEach { assertEquals("u$it@example.com", emailLower("auth0|u$it")) }
    }
}
