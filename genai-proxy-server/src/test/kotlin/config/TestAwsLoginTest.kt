package com.genflowly.config

import kotlin.test.Test
import kotlin.test.assertTrue
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient

class TestAwsLoginTest {

    /** The answer isn't shown when it is another: it would be the login of whoever runs the tests. */
    @Test
    fun `a client that a test builds without a login has nobody's`() {
        val login = DynamoDbClient.builder().region(Region.US_EAST_1).build().use {
            it.serviceClientConfiguration().credentialsProvider().resolveIdentity().get()
        }
        assertTrue(login == AwsBasicCredentials.create("test", "test"), "the tests have another AWS login than build.gradle.kts gives them")
    }
}
