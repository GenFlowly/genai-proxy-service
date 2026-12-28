package com.genflowly.repository

import software.amazon.awssdk.awscore.retry.AwsRetryPolicy
import software.amazon.awssdk.core.retry.RetryMode
import software.amazon.awssdk.core.retry.RetryPolicy
import software.amazon.awssdk.core.retry.backoff.FullJitterBackoffStrategy
import software.amazon.awssdk.core.retry.conditions.OrRetryCondition
import software.amazon.awssdk.core.retry.conditions.RetryCondition
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.TransactionConflictException
import java.time.Duration

/**
 * How the DynamoDB client retries: the SDK's own rules for DynamoDB, a write that met a transaction
 * on the same item, and a transaction its tables had no capacity for. Every message checks its
 * conversation's row in its transaction, and the replies of one turn write to that row at the same
 * moment. The SDK repeats a transaction with the client token of its first try, so one that was
 * made although its answer says otherwise is not made twice.
 */
object DynamoDbRetries {
    private const val RETRIES = 8
    private val BASE_DELAY = Duration.ofMillis(25)
    private val MAX_BACKOFF = Duration.ofSeconds(20)
    /** The reasons of a cancelled transaction that are over a moment later. */
    private val PASSING = setOf("TransactionConflict", "ThrottlingError", "ProvisionedThroughputExceeded")
    private const val NO_REASON = "None"

    val policy: RetryPolicy = AwsRetryPolicy.forRetryMode(RetryMode.defaultRetryMode()).toBuilder()
        .retryCondition(OrRetryCondition.create(AwsRetryPolicy.defaultRetryCondition(), RetryCondition { passes(it.exception()) }))
        .numRetries(RETRIES)
        .backoffStrategy(FullJitterBackoffStrategy.builder().baseDelay(BASE_DELAY).maxBackoffTime(MAX_BACKOFF).build())
        .build()

    /** Whether the same write may succeed a moment later. A transaction that anything else had a part in stays cancelled. */
    internal fun passes(e: Throwable?): Boolean = when (e) {
        is TransactionConflictException -> true
        is TransactionCanceledException -> e.cancellationReasons().map { it.code() }.filter { it != NO_REASON }.let { codes ->
            codes.isNotEmpty() && codes.all { it in PASSING }
        }
        else -> false
    }
}
