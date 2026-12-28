package com.genflowly.repository

import software.amazon.awssdk.awscore.retry.AwsRetryPolicy
import software.amazon.awssdk.core.exception.ApiCallAttemptTimeoutException
import software.amazon.awssdk.core.interceptor.ExecutionAttribute
import software.amazon.awssdk.core.retry.RetryMode
import software.amazon.awssdk.core.retry.RetryPolicy
import software.amazon.awssdk.core.retry.RetryPolicyContext
import software.amazon.awssdk.core.retry.backoff.FullJitterBackoffStrategy
import software.amazon.awssdk.core.retry.conditions.OrRetryCondition
import software.amazon.awssdk.core.retry.conditions.RetryCondition
import software.amazon.awssdk.core.retry.conditions.TokenBucketExceptionCostFunction
import software.amazon.awssdk.core.retry.conditions.TokenBucketRetryCondition
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.TransactionConflictException
import java.time.Duration

/**
 * How the DynamoDB client retries: the SDK's own rules for DynamoDB, a write that met a transaction
 * on the same item, and a transaction its tables had no capacity for. Every message checks its
 * conversation's row in its transaction, and the replies of one turn write to that row at the same
 * moment. The SDK repeats a transaction with the client token of its first try, so one that was
 * made although its answer says otherwise is not made twice.
 *
 * Whatever the reasons, a call is sent at most [RETRIES] times again.
 */
object DynamoDbRetries {
    const val RETRIES = 8
    private val BASE_DELAY = Duration.ofMillis(25)
    private val MAX_BACKOFF = Duration.ofSeconds(20)
    /** The reasons of a cancelled transaction that are over a moment later. */
    internal val PASSING = setOf("TransactionConflict", "ThrottlingError", "ProvisionedThroughputExceeded")
    private const val NO_REASON = "None"

    /** On a request whose caller makes a cancelled transaction again itself ([cancelledForItsCaller]). */
    private val CALLER_REPEATS = ExecutionAttribute<Boolean>("GenflowlyCallerRepeatsCancelled")

    /** The policy of one client. Its calls share the budget, so no two clients may share the policy. */
    fun policy(): RetryPolicy = AwsRetryPolicy.forRetryMode(RetryMode.defaultRetryMode()).toBuilder()
        .retryCondition(OrRetryCondition.create(AwsRetryPolicy.defaultRetryCondition(), RetryCondition(::passesForTheClient)))
        .numRetries(RETRIES)
        .backoffStrategy(FullJitterBackoffStrategy.builder().baseDelay(BASE_DELAY).maxBackoffTime(MAX_BACKOFF).build())
        .retryCapacityCondition(budget())
        .build()

    /**
     * What all calls of a client together may spend on repeats: a hundred at once, as in the SDK. A
     * hundred tries that got no answer, or that met a busy table or another transaction, would use it
     * up, and every call after them would have a single try. So those cost nothing, like throttling:
     * each is one of its own call's few tries.
     */
    private fun budget(): TokenBucketRetryCondition {
        val costs = TokenBucketExceptionCostFunction.builder().defaultExceptionCost(5).throttlingExceptionCost(0).build()
        return TokenBucketRetryCondition.builder().tokenBucketSize(500)
            .exceptionCostFunction { if (it is ApiCallAttemptTimeoutException || passes(it)) 0 else costs.apply(it) }
            .build()
    }

    private fun passesForTheClient(tried: RetryPolicyContext): Boolean =
        passes(tried.exception()) && tried.executionAttributes().getAttribute(CALLER_REPEATS) != true

    /** Whether the same write may succeed a moment later. A transaction that anything else had a part in stays cancelled. */
    internal fun passes(e: Throwable?): Boolean = when (e) {
        is TransactionConflictException -> true
        is TransactionCanceledException -> e.cancellationReasons().map { it.code() }.filter { it != NO_REASON }.let { codes ->
            codes.isNotEmpty() && codes.all { it in PASSING }
        }
        else -> false
    }

    /**
     * A cancelled transaction comes back to its caller at once, for one that makes it again with other
     * items: the client's repeats inside the caller's would multiply. A try without an answer is still
     * the client's to repeat, under the same token.
     */
    fun TransactWriteItemsRequest.Builder.cancelledForItsCaller(): TransactWriteItemsRequest.Builder =
        overrideConfiguration { it.putExecutionAttribute(CALLER_REPEATS, true) }
}
