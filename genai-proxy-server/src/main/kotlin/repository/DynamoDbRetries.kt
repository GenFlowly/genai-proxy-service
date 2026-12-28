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
 * How the DynamoDB client retries: the SDK's own rules for DynamoDB, and a write that met a
 * transaction on the same item. Every message checks its conversation's row in its transaction,
 * and the replies of one turn write to that row at the same moment.
 */
object DynamoDbRetries {
    private const val RETRIES = 8
    private val BASE_DELAY = Duration.ofMillis(25)
    private val MAX_BACKOFF = Duration.ofSeconds(20)
    private const val CONFLICT = "TransactionConflict"
    private const val NO_REASON = "None"

    val policy: RetryPolicy = AwsRetryPolicy.forRetryMode(RetryMode.defaultRetryMode()).toBuilder()
        .retryCondition(OrRetryCondition.create(AwsRetryPolicy.defaultRetryCondition(), RetryCondition { metConflict(it.exception()) }))
        .numRetries(RETRIES)
        .backoffStrategy(FullJitterBackoffStrategy.builder().baseDelay(BASE_DELAY).maxBackoffTime(MAX_BACKOFF).build())
        .build()

    /** A conflict only: a transaction also refused by a condition stays refused. */
    internal fun metConflict(e: Throwable?): Boolean = when (e) {
        is TransactionConflictException -> true
        is TransactionCanceledException -> e.cancellationReasons().map { it.code() }.let { codes ->
            CONFLICT in codes && codes.all { it == CONFLICT || it == NO_REASON }
        }
        else -> false
    }
}
