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

/** CustomerProfile's emailIndex on DynamoDB Local, through [CustomerProfileRepository.findByEmail]. */
@Tag("contract")
class CustomerProfileEmailIndexContractTest {

    private val ddb = DynamoDbLocal.client
    private val repo = CustomerProfileRepository(ddb, KotlinLogging.logger("CustomerProfileEmailIndexContractTest"))

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_PROFILE_TABLE, USERNAME_LOOKUP_TABLE)
    }

    private suspend fun onboard(sub: String, client: String, customerId: String, email: String?) =
        repo.onboardCustomer(sub, client, customerId, email, name = "Ada Lovelace", picture = "https://example.com/a.png")

    @Test
    fun `every row with the email is found, with its id, username, app and sign-up time`() = runTest {
        val webUsername = onboard("auth0|ada", "REACT_APP", "CU-ada-web", "ada@example.com")
        val adminUsername = onboard("auth0|ada", "ADMIN_PANEL", "CU-ada-admin", "ada@example.com")
        onboard("google|grace", "REACT_APP", "CU-grace", "grace@example.com")
        onboard("apple|anon", "REACT_APP", "CU-anon", null)

        val matches = repo.findByEmail("ada@example.com").sortedBy { it.client }

        assertEquals(listOf("ADMIN_PANEL", "REACT_APP"), matches.map { it.client })
        assertEquals(listOf("CU-ada-admin", "CU-ada-web"), matches.map { it.customerId })
        assertEquals(listOf(adminUsername, webUsername), matches.map { it.username })
        matches.forEach { assertNotNull(it.createdAt) }
    }

    @Test
    fun `an unknown, differently cased or blank email matches nothing`() = runTest {
        onboard("auth0|ada", "REACT_APP", "CU-ada-web", "ada@example.com")

        assertEquals(emptyList(), repo.findByEmail("nobody@example.com"))
        assertEquals(emptyList(), repo.findByEmail("Ada@Example.com"))
        assertEquals(emptyList(), repo.findByEmail(""))
    }

    @Test
    fun `the index holds only the keys and the four projected attributes`() = runTest {
        onboard("auth0|ada", "REACT_APP", "CU-ada-web", "ada@example.com")

        val item = ddb.query {
            it.tableName(CUSTOMER_PROFILE_TABLE)
                .indexName(CUSTOMER_PROFILE_EMAIL_GSI)
                .keyConditionExpression("email = :email")
                .expressionAttributeValues(mapOf(":email" to AttributeValue.builder().s("ada@example.com").build()))
        }.items().single()

        assertEquals(setOf("email", "sub", "client", "customerId", "username", "createdAt"), item.keys)
    }

    @Test
    fun `a blank email is not stored, so onboarding still saves the profile`() = runTest {
        onboard("auth0|blank", "REACT_APP", "CU-blank", "")

        val profile = repo.getCustomerProfile("auth0|blank", "REACT_APP")
        assertEquals("CU-blank", profile?.get("customerId")?.s())
        assertNull(profile?.get("email"))
    }

    @Test
    fun `DynamoDB refuses an empty string for the email index key`() {
        assertFailsWith<DynamoDbException> {
            ddb.putItem {
                it.tableName(CUSTOMER_PROFILE_TABLE).item(
                    mapOf(
                        "sub" to AttributeValue.builder().s("auth0|empty").build(),
                        "client" to AttributeValue.builder().s("REACT_APP").build(),
                        "customerId" to AttributeValue.builder().s("CU-empty").build(),
                        "email" to AttributeValue.builder().s("").build()
                    )
                )
            }
        }
    }
}
