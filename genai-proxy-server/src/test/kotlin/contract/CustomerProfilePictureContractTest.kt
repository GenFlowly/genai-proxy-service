package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.USERNAME_LOOKUP_TABLE
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.CustomerProfileRepository.Companion.PICTURE_FROM_USERINFO
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A profile picture Auth0's /userinfo gave is marked [PICTURE_FROM_USERINFO] on DynamoDB Local;
 * [CustomerProfileRepository.removePictureNotFromUserinfo] removes only an unmarked one, and other
 * people see only a marked one (UA-723).
 */
@Tag("contract")
class CustomerProfilePictureContractTest {

    private val ddb = DynamoDbLocal.client
    private val repo = CustomerProfileRepository(ddb, KotlinLogging.logger("CustomerProfilePictureContractTest"))

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_PROFILE_TABLE, USERNAME_LOOKUP_TABLE)
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private fun profile(sub: String) =
        ddb.getItem { it.tableName(CUSTOMER_PROFILE_TABLE).key(mapOf("sub" to s(sub), "client" to s("REACT_APP"))) }.item()

    private fun putLegacy(sub: String, picture: String) = ddb.putItem {
        it.tableName(CUSTOMER_PROFILE_TABLE).item(mapOf("sub" to s(sub), "client" to s("REACT_APP"), "customerId" to s("CU-$sub"), "picture" to s(picture)))
    }

    @Test
    fun `a picture an older app sent is removed once, and only it`() = runTest {
        putLegacy("auth0|old", "http://tracker.example/p.gif")

        assertTrue(repo.removePictureNotFromUserinfo("auth0|old", "REACT_APP"))
        assertNull(profile("auth0|old")["picture"])
        assertEquals("CU-auth0|old", profile("auth0|old")["customerId"]?.s())
        assertFalse(repo.removePictureNotFromUserinfo("auth0|old", "REACT_APP"))
        assertFalse(repo.removePictureNotFromUserinfo("auth0|nobody", "REACT_APP"))
    }

    @Test
    fun `a picture from userinfo, at sign-up or at a refresh, is marked and stays`() = runTest {
        repo.onboardCustomer("auth0|new", "REACT_APP", "CU-new", null, name = "Ada", picture = "https://cdn.example.com/a.png")
        assertEquals(true, profile("auth0|new")[PICTURE_FROM_USERINFO]?.bool())
        assertFalse(repo.removePictureNotFromUserinfo("auth0|new", "REACT_APP"))
        assertEquals("https://cdn.example.com/a.png", profile("auth0|new")["picture"]?.s())

        putLegacy("auth0|old", "http://tracker.example/p.gif")
        repo.refreshIdentity("auth0|old", "REACT_APP", null, "Ada", "https://cdn.example.com/b.png")
        assertEquals(true, profile("auth0|old")[PICTURE_FROM_USERINFO]?.bool())
        assertFalse(repo.removePictureNotFromUserinfo("auth0|old", "REACT_APP"))
        assertEquals("https://cdn.example.com/b.png", profile("auth0|old")["picture"]?.s())

        repo.refreshIdentity("auth0|old", "REACT_APP", null, "Ada", null)
        assertNull(profile("auth0|old")["picture"])
        assertNull(profile("auth0|old")[PICTURE_FROM_USERINFO])
    }

    @Test
    fun `whoever signs up with an email address is found by a username that doesn't spell it, and without a name (UA-808)`() = runTest {
        val username = repo.onboardCustomer("auth0|ivy", "REACT_APP", "CU-ivy", "ivy@example.com", name = "ivy@example.com", picture = null)
        assertTrue(username.startsWith("user-"), username)
        assertEquals("ivy@example.com", profile("auth0|ivy")["name"]?.s())
        repo.updateDiscoverability("auth0|ivy", "REACT_APP", true)

        val found = repo.searchByUsername(username).single()

        assertEquals("CU-ivy", found.customerId)
        assertNull(found.name)
    }

    @Test
    fun `user search shows a picture only when userinfo gave it`() = runTest {
        repo.onboardCustomer("auth0|ada", "REACT_APP", "CU-ada", null, name = "Ada", picture = "https://cdn.example.com/a.png")
        repo.onboardCustomer("auth0|old", "REACT_APP", "CU-old", null, name = "Old", picture = "https://tracker.example/p.gif")
        ddb.updateItem {
            it.tableName(CUSTOMER_PROFILE_TABLE).key(mapOf("sub" to s("auth0|old"), "client" to s("REACT_APP")))
                .updateExpression("REMOVE #fromUserinfo").expressionAttributeNames(mapOf("#fromUserinfo" to PICTURE_FROM_USERINFO))
        }
        listOf("auth0|ada", "auth0|old").forEach { repo.updateDiscoverability(it, "REACT_APP", true) }

        val found = listOf("auth0|ada", "auth0|old").flatMap { repo.searchByUsername(profile(it).getValue("username").s()) }

        assertEquals(mapOf("CU-ada" to "https://cdn.example.com/a.png", "CU-old" to null), found.associate { it.customerId to it.picture })
    }
}
