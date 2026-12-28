package com.genflowly.repository

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import software.amazon.awssdk.awscore.exception.AwsErrorDetails
import software.amazon.awssdk.core.interceptor.ExecutionAttributes
import software.amazon.awssdk.core.retry.RetryPolicyContext
import software.amazon.awssdk.services.dynamodb.model.CancellationReason
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.TransactionConflictException

/** What the DynamoDB client writes again: what met another transaction, never what a condition refused. */
class DynamoDbRetriesTest {

    private fun details(code: String): AwsErrorDetails = AwsErrorDetails.builder().errorCode(code).build()

    private fun cancelled(vararg reasons: String) = TransactionCanceledException.builder()
        .cancellationReasons(reasons.map { CancellationReason.builder().code(it).build() })
        .awsErrorDetails(details("TransactionCanceledException")).build() as DynamoDbException

    private fun retried(e: DynamoDbException, attempts: Int = 0): Boolean = DynamoDbRetries.policy.aggregateRetryCondition().shouldRetry(
        RetryPolicyContext.builder().exception(e).retriesAttempted(attempts).httpStatusCode(400).executionAttributes(ExecutionAttributes()).build()
    )

    @Test
    fun `a conflict is tried again, up to the limit`() {
        val conflict = TransactionConflictException.builder().awsErrorDetails(details("TransactionConflictException")).build() as DynamoDbException
        assertTrue(retried(conflict))
        assertTrue(retried(cancelled("None", "TransactionConflict")))
        assertFalse(retried(conflict, attempts = DynamoDbRetries.policy.numRetries()))
    }

    @Test
    fun `a refusal is not`() {
        assertFalse(retried(cancelled("ConditionalCheckFailed", "None")))
        assertFalse(retried(cancelled("ConditionalCheckFailed", "TransactionConflict")))
        assertFalse(retried(ConditionalCheckFailedException.builder().awsErrorDetails(details("ConditionalCheckFailedException")).build() as DynamoDbException))
    }

    @Test
    fun `throttling still is, as often as the SDK does for DynamoDB`() {
        val throttled = DynamoDbException.builder()
            .awsErrorDetails(details("ProvisionedThroughputExceededException")).build() as DynamoDbException
        assertTrue(retried(throttled))
        assertEquals(8, DynamoDbRetries.policy.numRetries())
    }
}
