package com.genflowly.config

import com.genflowly.observability.Metrics
import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationCallPipeline
import kotlinx.coroutines.asContextElement
import kotlinx.coroutines.withContext
import mu.KotlinLogging
import software.amazon.awssdk.awscore.AwsRequestOverrideConfiguration
import software.amazon.awssdk.awscore.retry.AwsRetryPolicy
import software.amazon.awssdk.core.SdkRequest
import software.amazon.awssdk.core.exception.ApiCallAttemptTimeoutException
import software.amazon.awssdk.core.exception.ApiCallTimeoutException
import software.amazon.awssdk.core.interceptor.Context
import software.amazon.awssdk.core.interceptor.ExecutionAttributes
import software.amazon.awssdk.core.interceptor.ExecutionInterceptor
import software.amazon.awssdk.core.interceptor.SdkExecutionAttribute
import software.amazon.awssdk.core.retry.RetryMode
import software.amazon.awssdk.core.retry.RetryPolicy
import software.amazon.awssdk.core.retry.backoff.FullJitterBackoffStrategy
import software.amazon.awssdk.core.retry.conditions.TokenBucketExceptionCostFunction
import software.amazon.awssdk.core.retry.conditions.TokenBucketRetryCondition
import software.amazon.awssdk.services.dynamodb.DynamoDbClientBuilder
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DynamoDbRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.TransactGetItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.time.toJavaDuration

private val logger = KotlinLogging.logger {}

/**
 * How long a database call may wait for a server that took it and doesn't answer. The SDK alone
 * waits 30 seconds for each of its nine tries.
 */
data class DatabaseTimeLimits(
    /**
     * DATABASE_TRY_TIMEOUT_SECONDS: a try with no answer by then is given up and the SDK sends the
     * call again, at most eight times. It holds for every read, and for the writes that end the
     * same sent twice ([endsTheSameTwice]): one that got no answer may have been done.
     */
    val tryLimit: Duration = 5.seconds,
    /**
     * DATABASE_READ_TIMEOUT_SECONDS: one read, all its tries together, for a request that has
     * stored nothing yet ([configureDatabaseTimeLimits]); past it the request is 503 SERVER_BUSY
     * with Retry-After.
     */
    val readLimit: Duration = 15.seconds,
) {
    companion object {
        fun fromEnv(env: (String) -> String? = System::getenv): DatabaseTimeLimits {
            fun seconds(name: String): Duration? = env(name)?.trim()?.toLongOrNull()?.takeIf { it > 0 }?.seconds
            val default = DatabaseTimeLimits()
            val tryLimit = seconds("DATABASE_TRY_TIMEOUT_SECONDS") ?: default.tryLimit
            val readLimit = seconds("DATABASE_READ_TIMEOUT_SECONDS") ?: default.readLimit
            // A read out of tries before its limit would be an error of the server's, not "try again".
            return DatabaseTimeLimits(tryLimit, readLimit.coerceAtMost(tryLimit * RETRIES))
        }
    }
}

/** Whether the request being answered has stored something, or may have. */
private class RequestWrites {
    @Volatile
    var any = false
}

private val requestWrites = ThreadLocal<RequestWrites?>()

/**
 * Gives every request [DatabaseTimeLimits.readLimit] until its first write. The apps send a
 * refused request again by themselves, so one that wrote is never refused for time: that would
 * store it twice. Work outside a request (sweeps, a reply being saved) has only the tries' limit,
 * since nobody asks for it again.
 */
fun Application.configureDatabaseTimeLimits() {
    intercept(ApplicationCallPipeline.Setup) {
        withContext(requestWrites.asContextElement(RequestWrites())) { proceed() }
    }
}

/** How often the SDK sends a DynamoDB call again, and its first pause before that. */
private const val RETRIES = 8
private val FIRST_PAUSE = 25.milliseconds

/** Holds every call of this client to [limits]. */
fun DynamoDbClientBuilder.timeLimited(limits: DatabaseTimeLimits): DynamoDbClientBuilder =
    overrideConfiguration { it.addExecutionInterceptor(TimeLimiter(limits)).retryPolicy(retryPolicy()) }

/**
 * DynamoDB's own policy, but a try without an answer costs nothing of the budget all calls share.
 * A hundred of them would use it up, and from then on each call would have a single try: a failure
 * after [DatabaseTimeLimits.tryLimit], also for a request that stored something. They can't pile
 * up without it, for each holds its caller for the whole of the limit.
 */
private fun retryPolicy(): RetryPolicy {
    val costs = TokenBucketExceptionCostFunction.builder().defaultExceptionCost(5).throttlingExceptionCost(0).build()
    val budget = TokenBucketRetryCondition.builder().tokenBucketSize(500)
        .exceptionCostFunction { if (it is ApiCallAttemptTimeoutException) 0 else costs.apply(it) }.build()
    return AwsRetryPolicy.forRetryMode(RetryMode.defaultRetryMode()).toBuilder()
        .numRetries(RETRIES)
        .backoffStrategy(FullJitterBackoffStrategy.builder().baseDelay(FIRST_PAUSE.toJavaDuration()).maxBackoffTime(20.seconds.toJavaDuration()).build())
        .retryCapacityCondition(budget)
        .build()
}

/** Sets each call's limits, except those the call set itself. */
private class TimeLimiter(private val limits: DatabaseTimeLimits) : ExecutionInterceptor {

    override fun modifyRequest(context: Context.ModifyRequest, executionAttributes: ExecutionAttributes): SdkRequest {
        val request = context.request() as? DynamoDbRequest ?: return context.request()
        val writes = requestWrites.get()
        val reads = request.reads()
        if (!reads) writes?.any = true
        if (!reads && !request.endsTheSameTwice()) return request
        val own = request.overrideConfiguration().map { it.toBuilder() }.orElseGet { AwsRequestOverrideConfiguration.builder() }
        if (own.apiCallAttemptTimeout() == null) own.apiCallAttemptTimeout(limits.tryLimit.toJavaDuration())
        if (reads && writes?.any == false && own.apiCallTimeout() == null) own.apiCallTimeout(limits.readLimit.toJavaDuration())
        return request.toBuilder().overrideConfiguration(own.build()).build()
    }

    override fun onExecutionFailure(context: Context.FailedExecution, executionAttributes: ExecutionAttributes) {
        if (context.exception() !is ApiCallTimeoutException) return
        val operation = executionAttributes.getAttribute(SdkExecutionAttribute.OPERATION_NAME) ?: "unknown"
        val table = context.request().getValueForField("TableName", String::class.java).orElse("several tables")
        logger.warn { "$operation on $table had no answer in time; its request is refused" }
        Metrics.count("database_read_timeout_total", 1.0, "operation" to operation)
    }
}

private fun DynamoDbRequest.reads(): Boolean =
    this is GetItemRequest || this is BatchGetItemRequest || this is QueryRequest || this is ScanRequest || this is TransactGetItemsRequest

/**
 * Whether this write leaves the same rows, and answers the same, when the SDK sends it again after
 * a first try that was done unseen. A transaction carries a token the database knows it by. A
 * condition can fail on what the first try wrote, a sum or an appended list grows twice, and an old
 * row's value is gone: any write not recognised here counts as one of those.
 */
internal fun DynamoDbRequest.endsTheSameTwice(): Boolean = when (this) {
    is TransactWriteItemsRequest, is BatchWriteItemRequest -> true
    is PutItemRequest -> conditionExpression() == null && !hasExpected() && returnValues().sameTwice()
    is DeleteItemRequest -> conditionExpression() == null && !hasExpected() && returnValues().sameTwice()
    is UpdateItemRequest -> !hasExpected() && returnValues().sameTwice() && onlyNeedsItsRow() && setsWholeValues()
    else -> false
}

private fun ReturnValue?.sameTwice(): Boolean =
    this == null || this == ReturnValue.NONE || this == ReturnValue.ALL_NEW || this == ReturnValue.UPDATED_NEW

private val ROW_EXISTS = Regex("""\s*attribute_exists\s*\(\s*([#\w]+)\s*\)\s*""")

/** No condition, or only that the row is there. */
private fun UpdateItemRequest.onlyNeedsItsRow(): Boolean {
    val condition = conditionExpression() ?: return true
    return condition.split(Regex("""\sAND\s""", RegexOption.IGNORE_CASE)).all { part ->
        val name = ROW_EXISTS.matchEntire(part)?.groupValues?.get(1) ?: return@all false
        (expressionAttributeNames()[name] ?: name) in key()
    }
}

private val CLAUSE = Regex("""(?<![:#\w])(SET|REMOVE|ADD|DELETE)\s""", RegexOption.IGNORE_CASE)
private val OUTSIDE_PARENTHESES = Regex(""",(?![^(]*\))""")
private val SET_VALUE = Regex("""([#\w.]+)\s*=\s*(?::\w+|if_not_exists\s*\(\s*\1\s*,\s*:\w+\s*\))""")
private val ATTRIBUTE = Regex("""[#\w.]+""")
private val ATTRIBUTE_AND_VALUE = Regex("""[#\w.]+\s+(:\w+)""")

/** Every change puts a value of the request's own in place, takes an attribute away, or changes a set's members. */
private fun UpdateItemRequest.setsWholeValues(): Boolean {
    val expression = updateExpression()?.trim() ?: return false
    val clauses = CLAUSE.findAll(expression).toList()
    if (clauses.firstOrNull()?.range?.first != 0) return false
    return clauses.withIndex().all { (index, clause) ->
        val end = clauses.getOrNull(index + 1)?.range?.first ?: expression.length
        val changes = expression.substring(clause.range.last + 1, end).split(OUTSIDE_PARENTHESES).map { it.trim() }
        when (clause.groupValues[1].uppercase()) {
            "SET" -> changes.all(SET_VALUE::matches)
            "REMOVE" -> changes.all(ATTRIBUTE::matches)
            else -> changes.all { change ->
                val value = ATTRIBUTE_AND_VALUE.matchEntire(change)?.groupValues?.get(1)
                expressionAttributeValues()[value]?.isSet() == true
            }
        }
    }
}

private fun AttributeValue.isSet(): Boolean = hasSs() || hasNs() || hasBs()
