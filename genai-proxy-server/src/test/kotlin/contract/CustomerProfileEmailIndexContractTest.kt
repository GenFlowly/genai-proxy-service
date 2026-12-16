package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_EMAIL_GSI
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.USERNAME_LOOKUP_TABLE
import com.genflowly.repository.CustomerProfileRepository
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull

/**
 * CustomerProfile's emailIndex (PK emailLower) on DynamoDB Local, through
 * [CustomerProfileRepository.onboardCustomer] and [CustomerProfileRepository.findByEmail].
 */
@Tag("contract")
class CustomerProfileEmailIndexContractTest {

    private val ddb = DynamoDbLocal.client
    private val repo = CustomerProfileRepository(ddb, KotlinLogging.logger("CustomerProfileEmailIndexContractTest"))

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_PROFILE_TABLE, USERNAME_LOOKUP_TABLE)
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private suspend fun onboard(sub: String, client: String, customerId: String, email: String?) =
        repo.onboardCustomer(sub, client, customerId, email, name = "Ada Lovelace", picture = "https://example.com/a.png")

    private fun profile(sub: String, client: String = "REACT_APP") =
        ddb.getItem { it.tableName(CUSTOMER_PROFILE_TABLE).key(mapOf("sub" to s(sub), "client" to s(client))) }.item()

    @Test
    fun `every row with the email is found, with its id, username, app and sign-up time`() = runTest {
        val webUsername = onboard("auth0|ada", "REACT_APP", "CU-ada-web", "Ada@Example.com")
        val adminUsername = onboard("auth0|ada", "ADMIN_PANEL", "CU-ada-admin", "ada@example.com ")
        onboard("google|grace", "REACT_APP", "CU-grace", "grace@example.com")
        onboard("apple|anon", "REACT_APP", "CU-anon", null)

        val matches = repo.findByEmail("ada@example.com").sortedBy { it.client }

        assertEquals(listOf("ADMIN_PANEL", "REACT_APP"), matches.map { it.client })
        assertEquals(listOf("CU-ada-admin", "CU-ada-web"), matches.map { it.customerId })
        assertEquals(listOf(adminUsername, webUsername), matches.map { it.username })
        matches.forEach { assertNotNull(it.createdAt) }
    }

    @Test
    fun `onboarding keeps the email as given and adds its lowercase form`() = runTest {
        onboard("auth0|ada", "REACT_APP", "CU-ada-web", " Ada@Example.com")

        val item = profile("auth0|ada")
        assertEquals(" Ada@Example.com", item["email"]?.s())
        assertEquals("ada@example.com", item["emailLower"]?.s())
    }

    @Test
    fun `the lookup ignores case and surrounding spaces, and a blank or unknown email matches nothing`() = runTest {
        onboard("auth0|ada", "REACT_APP", "CU-ada-web", "ada@example.com")

        assertEquals(listOf("CU-ada-web"), repo.findByEmail("  ADA@Example.COM ").map { it.customerId })
        assertEquals(emptyList(), repo.findByEmail("nobody@example.com"))
        assertEquals(emptyList(), repo.findByEmail(""))
        assertEquals(emptyList(), repo.findByEmail("   "))
    }

    @Test
    fun `the index holds only the keys and the four projected attributes`() = runTest {
        onboard("auth0|ada", "REACT_APP", "CU-ada-web", "ada@example.com")

        val item = ddb.query {
            it.tableName(CUSTOMER_PROFILE_TABLE)
                .indexName(CUSTOMER_PROFILE_EMAIL_GSI)
                .keyConditionExpression("emailLower = :email")
                .expressionAttributeValues(mapOf(":email" to s("ada@example.com")))
        }.items().single()

        assertEquals(setOf("emailLower", "sub", "client", "customerId", "username", "createdAt"), item.keys)
    }

    @Test
    fun `a blank email is not stored, so onboarding still saves the profile`() = runTest {
        onboard("auth0|blank", "REACT_APP", "CU-blank", "  ")

        val item = profile("auth0|blank")
        assertEquals("CU-blank", item["customerId"]?.s())
        assertNull(item["email"])
        assertNull(item["emailLower"])
    }

    @Test
    fun `a legacy row with an empty email and no emailLower still takes writes`() = runTest {
        ddb.putItem {
            it.tableName(CUSTOMER_PROFILE_TABLE).item(
                mapOf("sub" to s("auth0|legacy"), "client" to s("REACT_APP"), "customerId" to s("CU-legacy"), "email" to s(""))
            )
        }

        repo.markOnboardingCompleted("auth0|legacy", "REACT_APP")

        assertEquals(true, profile("auth0|legacy")["onboardingCompleted"]?.bool())
        assertEquals(emptyList(), repo.findByEmail(""))
    }

    @Test
    fun `DynamoDB refuses an empty string for the email index key`() {
        assertFailsWith<DynamoDbException> {
            ddb.putItem {
                it.tableName(CUSTOMER_PROFILE_TABLE).item(
                    mapOf("sub" to s("auth0|empty"), "client" to s("REACT_APP"), "customerId" to s("CU-empty"), "emailLower" to s(""))
                )
            }
        }
    }
}
