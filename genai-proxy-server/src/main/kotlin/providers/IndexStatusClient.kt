package com.genflowly.providers

import com.genflowly.messages.AdminMessage
import com.genflowly.messages.RefusedException
import com.genflowly.models.api.CustomerIndexStatus
import io.ktor.http.HttpStatusCode
import java.time.Duration
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import org.slf4j.LoggerFactory
import software.amazon.awssdk.core.SdkBytes
import software.amazon.awssdk.core.exception.SdkException
import software.amazon.awssdk.core.retry.RetryPolicy
import software.amazon.awssdk.http.urlconnection.UrlConnectionHttpClient
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.lambda.LambdaClient
import software.amazon.awssdk.services.lambda.model.InvocationType
import software.amazon.awssdk.services.lambda.model.InvokeRequest

/** The index can't say how a customer's items stand now: it is busy, away or failed. */
class IndexStatusUnavailableException : RefusedException(HttpStatusCode.ServiceUnavailable, AdminMessage.ADMIN_INDEX_STATUS_UNAVAILABLE)

/**
 * Asks the index how a customer's items stand (encoding-server/services/index_status.py). It believes the customer id it is
 * given, so only an admin's request may lead here. It answers two callers at once; a further one is refused, never tried again.
 */
class IndexStatusClient(private val lambda: LambdaClient, private val function: String) {
    private val logger = LoggerFactory.getLogger(IndexStatusClient::class.java)

    /** Counts, times and codes, without an id or a text of any item. Throws [IndexStatusUnavailableException]. */
    suspend fun of(customerId: String): CustomerIndexStatus = withContext(Dispatchers.IO) {
        val request = InvokeRequest.builder()
            .functionName(function)
            .invocationType(InvocationType.REQUEST_RESPONSE)
            .payload(SdkBytes.fromUtf8String(buildJsonObject { put("customerId", customerId) }.toString()))
            .build()
        val response = try {
            lambda.invoke(request)
        } catch (e: SdkException) {
            unavailable(e.javaClass.simpleName)
        }
        val answer = parsed(response.payload())
        when {
            response.functionError() != null -> unavailable(answer.code("errorMessage"))
            else -> answer?.let(::statusOf) ?: unavailable(answer.code("refused"))
        }
    }

    private fun parsed(payload: SdkBytes?): JsonObject? = try {
        payload?.let { Json.parseToJsonElement(it.asUtf8String()) as? JsonObject }
    } catch (e: SerializationException) {
        null
    }

    private fun statusOf(answer: JsonObject): CustomerIndexStatus? = try {
        json.decodeFromJsonElement(CustomerIndexStatus.serializer(), answer).let { status ->
            status.copy(
                holds = status.holds.map { it.copy(code = coded(it.code)) },
                workers = status.workers.mapValues { (_, run) -> run?.copy(code = run.code?.let(::coded)) },
            )
        }
    } catch (e: SerializationException) {
        null
    }

    private fun coded(code: String): String = code.takeIf(CODE::matches) ?: NO_CODE

    /** What the index gives as the reason, when it is a code and not a text. */
    private fun JsonObject?.code(name: String): String =
        (this?.get(name) as? JsonPrimitive)?.contentOrNull?.let(::coded) ?: NO_CODE

    private fun unavailable(code: String): Nothing {
        logger.warn("The index's status isn't available: {}", code)
        throw IndexStatusUnavailableException()
    }

    companion object {
        private const val NO_CODE = "no_code"
        private val json = Json { ignoreUnknownKeys = true }
        private val CODE = Regex("^[A-Za-z0-9_]{1,64}$")
        /** The Lambda has 30 seconds, and takes most of them when the index's database was paused. */
        private val ANSWER_WITHIN: Duration = Duration.ofSeconds(35)

        fun client(region: String): LambdaClient = LambdaClient.builder()
            .region(Region.of(region))
            .httpClientBuilder(UrlConnectionHttpClient.builder().connectionTimeout(Duration.ofSeconds(3)).socketTimeout(ANSWER_WITHIN))
            .overrideConfiguration { it.apiCallTimeout(ANSWER_WITHIN).retryPolicy(RetryPolicy.none()) }
            .build()
    }
}
