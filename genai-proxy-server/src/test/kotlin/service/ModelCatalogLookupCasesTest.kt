package com.genflowly.service

import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import com.genflowly.DynamoDBConstants.MODEL_SORT_KEY
import com.genflowly.models.AIVendor
import com.genflowly.repository.ModelCatalogRepository
import io.mockk.every
import io.mockk.mockk
import java.io.File
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Which AIModelCatalog row prices a model id, from the cases the encoding
 * library's pricing test reads too (encoding-library/tests/fixtures), so the
 * proxy and the Python services can't price the same call differently.
 */
class ModelCatalogLookupCasesTest {

    private data class Case(val vendor: String, val model: String, val catalogModel: String?)

    private val file = File("../encoding-library/tests/fixtures/model_catalog_lookup_cases.json")
    private val root = Json.parseToJsonElement(file.readText()).jsonObject
    private val catalog: Map<String, List<String>> = root.getValue("catalog").jsonObject
        .mapValues { (_, rows) -> rows.jsonArray.map { it.jsonPrimitive.content } }
    private val cases = root.getValue("cases").jsonArray.map { element ->
        val case = element.jsonObject
        Case(
            vendor = case.getValue("vendor").jsonPrimitive.content,
            model = case.getValue("model").jsonPrimitive.content,
            catalogModel = case.getValue("catalogModel").takeUnless { it is JsonNull }?.jsonPrimitive?.content,
        )
    }

    private fun row(vendor: String, model: String) = mapOf(
        AI_VENDOR_KEY to AttributeValue.builder().s(vendor).build(),
        MODEL_SORT_KEY to AttributeValue.builder().s(model).build(),
        "inputCostPerMTok" to AttributeValue.builder().n("1").build(),
    )

    /** DynamoDB over [catalog]: GetItem on the table key, Query on the vendor with begins_with on the model, in sort-key order. */
    private val dynamo = mockk<DynamoDbClient>().also { client ->
        every { client.getItem(any<GetItemRequest>()) } answers {
            val key = firstArg<GetItemRequest>().key()
            val vendor = key.getValue(AI_VENDOR_KEY).s()
            val model = key.getValue(MODEL_SORT_KEY).s()
            GetItemResponse.builder()
                .apply { if (model in catalog[vendor].orEmpty()) item(row(vendor, model)) }
                .build()
        }
        every { client.query(any<QueryRequest>()) } answers {
            val request = firstArg<QueryRequest>()
            val vendor = request.expressionAttributeValues().getValue(":v").s()
            val prefix = request.expressionAttributeValues().getValue(":p").s()
            val rows = catalog[vendor].orEmpty().filter { it.startsWith(prefix) }.sorted()
            val ordered = if (request.scanIndexForward() == false) rows.reversed() else rows
            QueryResponse.builder().items(ordered.map { row(vendor, it) }).build()
        }
    }

    @Test
    fun `the cases cover an exact row, an alias of a dated row and no row`() {
        assertTrue(file.exists(), "missing ${file.absolutePath}")
        assertTrue(cases.any { it.catalogModel == it.model })
        assertTrue(cases.any { it.catalogModel != null && it.catalogModel != it.model })
        assertTrue(cases.any { it.catalogModel == null })
    }

    @Test
    fun `every case lands on its catalog row`() = runTest {
        for (case in cases) {
            val service = ModelCatalogService(mockk(), ModelCatalogRepository(dynamo, KotlinLogging.logger("test")), mockk())
            val entry = service.getCatalogEntry(AIVendor.of(case.vendor), case.model)
            assertEquals(case.catalogModel, entry?.model, "${case.vendor}/${case.model}")
        }
    }
}
