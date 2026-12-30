package com.genflowly.config

import com.genflowly.DynamoDBConstants.ARCHIVED_AT_KEY
import com.genflowly.messages.DatabaseBusyException
import com.genflowly.observability.Metrics
import com.genflowly.repository.DynamoDbRetries
import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationCallPipeline
import kotlinx.coroutines.asContextElement
import kotlinx.coroutines.withContext
import mu.KotlinLogging
import software.amazon.awssdk.awscore.AwsRequestOverrideConfiguration
import software.amazon.awssdk.core.SdkRequest
import software.amazon.awssdk.core.exception.ApiCallTimeoutException
import software.amazon.awssdk.core.exception.SdkClientException
import software.amazon.awssdk.core.interceptor.Context
import software.amazon.awssdk.core.interceptor.ExecutionAttributes
import software.amazon.awssdk.core.interceptor.ExecutionInterceptor
import software.amazon.awssdk.core.interceptor.SdkExecutionAttribute
import software.amazon.awssdk.services.dynamodb.DynamoDbClientBuilder
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DescribeTableRequest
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
            return DatabaseTimeLimits(tryLimit, readLimit.coerceAtMost(tryLimit * DynamoDbRetries.RETRIES))
        }
    }
}

/** Whether the request being answered has stored something, or may have. */
private class RequestWrites {
    @Volatile
    var any = false
}

private val requestWrites = ThreadLocal<RequestWrites?>()

/** Whether the request being answered has stored something, or may have; false outside one. */
internal fun requestHasStored(): Boolean = requestWrites.get()?.any == true

/**
 * The failure of a call the database only kept refusing for now. "Try again" ([DatabaseBusyException]) tells the apps that
 * nothing was done, and they send the request again by themselves, so for a request that has [stored] something it is an
 * ordinary failure of the database: nobody can say what of it was done.
 */
internal fun databaseBusy(stored: Boolean = requestHasStored()): Exception =
    if (stored) SdkClientException.create("The database refused a part of a call for now, after the request had stored something") else DatabaseBusyException()

/**
 * Gives every request [DatabaseTimeLimits.readLimit] until its first write. The apps send a
 * refused request again by themselves, so one that wrote is never refused for time or load: that
 * would store it twice. Work outside a request (sweeps, a reply being saved) has only the tries' limit,
 * since nobody asks for it again.
 */
fun Application.configureDatabaseTimeLimits() {
    intercept(ApplicationCallPipeline.Setup) {
        withContext(requestWrites.asContextElement(RequestWrites())) { proceed() }
    }
}

/**
 * Holds every call of this client to [limits], has it repeat what [DynamoDbRetries] says, and shows its
 * writes to [writes]. All are set in one place: a builder's next overrideConfiguration replaces the one before it.
 */
fun DynamoDbClientBuilder.timeLimited(limits: DatabaseTimeLimits, writes: IndexedWrites? = null): DynamoDbClientBuilder =
    overrideConfiguration {
        it.addExecutionInterceptor(TimeLimiter(limits)).retryPolicy(DynamoDbRetries.policy())
        writes?.let(it::addExecutionInterceptor)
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

    /** A read that began before the request's first write and is given up after it. */
    override fun modifyException(context: Context.FailedExecution, executionAttributes: ExecutionAttributes): Throwable =
        if (context.exception() is ApiCallTimeoutException && requestHasStored()) databaseBusy() else context.exception()

    override fun onExecutionFailure(context: Context.FailedExecution, executionAttributes: ExecutionAttributes) {
        if (context.exception() !is ApiCallTimeoutException) return
        val operation = executionAttributes.getAttribute(SdkExecutionAttribute.OPERATION_NAME) ?: "unknown"
        val table = context.request().getValueForField("TableName", String::class.java).orElse("several tables")
        logger.warn { "$operation on $table had no answer in time; its request is refused" }
        Metrics.count("database_read_timeout_total", 1.0, "operation" to operation)
    }
}

private fun DynamoDbRequest.reads(): Boolean =
    this is GetItemRequest || this is BatchGetItemRequest || this is QueryRequest || this is ScanRequest || this is TransactGetItemsRequest ||
        this is DescribeTableRequest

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
private val ATTRIBUTE_MISSING = Regex("""\s*attribute_not_exists\s*\(\s*([#\w]+)\s*\)\s*""")
private val NAME = Regex("""[#\w]+""")

/**
 * No condition, or only that the row is there and isn't marked deleted. Both refuse a second time only
 * a row that was deleted since the first, unless the update sets the mark itself.
 */
private fun UpdateItemRequest.onlyNeedsItsRow(): Boolean {
    val condition = conditionExpression() ?: return true
    fun attribute(name: String) = expressionAttributeNames()[name] ?: name
    val marksDeleted = NAME.findAll(updateExpression().orEmpty()).any { attribute(it.value) == ARCHIVED_AT_KEY }
    return condition.split(Regex("""\sAND\s""", RegexOption.IGNORE_CASE)).all { part ->
        ROW_EXISTS.matchEntire(part)?.let { attribute(it.groupValues[1]) in key() }
            ?: ATTRIBUTE_MISSING.matchEntire(part)?.let { attribute(it.groupValues[1]) == ARCHIVED_AT_KEY && !marksDeleted }
            ?: false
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
