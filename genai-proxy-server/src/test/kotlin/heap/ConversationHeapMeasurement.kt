package com.genflowly.heap

import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.repository.queryAll
import com.genflowly.utils.HeapWeight
import kotlin.test.Test
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.QueryRequest

/**
 * What one read of a conversation takes of the heap, by kind of content, beside what
 * [HeapWeight] says it takes: `./gradlew heapTest`. Run it after a change to how a conversation is
 * read or answered; the estimate must stay at or above the measured peak less one page
 * (ConversationReads.PAGE_HEAP_BYTES).
 */
@Tag("heap")
class ConversationHeapMeasurement {

    @Test
    fun `the live peak of one read`() {
        HeapServer.recreateTables()
        for ((content, megabytes) in listOf(1, 5, 10).map { Content.TEXT to it } + listOf(1, 5).flatMap { mb -> (Content.entries - Content.TEXT).map { it to mb } }) {
            val id = "$content-$megabytes"
            content.store(id, megabytes * 1_000_000)
            val rows = DynamoDbLocal.client.queryAll(
                QueryRequest.builder().tableName(MESSAGE_TABLE).keyConditionExpression("conversationId = :c")
                    .expressionAttributeValues(mapOf(":c" to AttributeValue.fromS(id))).build()
            )
            HeapServer("-Xmx3g", "-Dunlimited=true").use { server ->
                server.read("none")
                server.number("/peak")
                Thread.sleep(500)
                val idle = server.number("/peak")
                val status = server.read(id)
                val peak = (server.number("/peak") - idle) / 1024
                println("HEAP $content %d MB: status=%d peak=%d MiB estimate=%d MiB".format(megabytes, status, peak, rows.sumOf { HeapWeight.ofRow(it) } / 1024 / 1024))
            }
        }
    }
}
